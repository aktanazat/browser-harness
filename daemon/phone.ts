// The harness's alerts to the user's phone, on Telegram (telegram.ts):
// handoff's, ask's, and the news of watch routines. Every alert goes out
// through here, and a handoff's goes to Akyl's phone app beside it (akyl). A
// log of them (alerts.jsonl), shared by every process that sends one, holds
// them to LIMIT an hour across all agents and routines. It keeps when each
// went and from which process, and why one failed, never the line.

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { replacePrivateText, withLockedDirectory } from "./flock.ts";
import { AlertNotSent, alertsOff, sendTelegram } from "./telegram.ts";

const execFileAsync = promisify(execFile);

// His phone is his: at most this many alerts an hour, however many agents
// and routines want one.
export const LIMIT = 6;
const HOUR_MS = 3_600_000;

// Away: the screen is locked or asleep, the Mac is on another user, or
// nothing was typed or clicked for IDLE_S. None of it needs a permission.
const IDLE_S = 180;
const AWAY = `ObjC.import("CoreGraphics");
const s = ObjC.castRefToObject($.CGSessionCopyCurrentDictionary());
const locked = s.objectForKey("CGSSessionScreenIsLocked");
JSON.stringify({ idle: $.CGEventSourceSecondsSinceLastEventType(0, 0xffffffff), locked: !locked.isNil() && locked.boolValue, console: ObjC.unwrap(s.objectForKey("kCGSSessionOnConsoleKey")) === true, asleep: $.CGDisplayIsAsleep($.CGMainDisplayID()) !== 0 })`;

// BROWSER_HARNESS_AWAY=1 says away (a test: an alert says it is one), 0 says
// at the Mac.
export async function isAway(): Promise<boolean> {
  const forced = process.env.BROWSER_HARNESS_AWAY;
  if (forced === "1" || forced === "0") return forced === "1";
  const { stdout } = await execFileAsync("osascript", ["-l", "JavaScript", "-e", AWAY], { timeout: 5000 });
  const s: unknown = JSON.parse(stdout);
  if (!s || typeof s !== "object" || !("idle" in s) || !("locked" in s) || !("console" in s) || !("asleep" in s)) throw new Error(`away probe said ${stdout}`);
  return s.locked === true || s.asleep === true || s.console !== true || (typeof s.idle === "number" && s.idle >= IDLE_S);
}

type Sent = { at: number; pid: number; id?: string; failed?: true; uncertain?: true; error?: string };
const reservation = (entry: Sent) => entry.id ?? `${entry.at} ${entry.pid}`;
const ERROR_MAX = 200;

function isSent(v: unknown): v is Sent {
  return !!v && typeof v === "object" && "at" in v && typeof v.at === "number" && "pid" in v && typeof v.pid === "number";
}

// A file of the harness's own state.
export function dataFile(name: string): string {
  return join(homedir(), ".local", "share", "browser-harness", name);
}

// A file's text, or undefined when there is no such file yet.
function readText(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (e) {
    if (e instanceof Error && "code" in e && e.code === "ENOENT") return undefined;
    throw e;
  }
}

// A JSON file's value, or undefined when there is no such file yet.
export function readJson(path: string): unknown {
  const body = readText(path);
  if (body === undefined) return undefined;
  try {
    return JSON.parse(body);
  } catch {
    throw new Error(`${path} is not JSON; delete it to start it over`);
  }
}

// Written whole and renamed over the old one, so another process never
// reads half of it. mode, when given, is the file's before any of it is
// written.
export function writeJson(path: string, value: unknown, mode?: number): void {
  mkdirSync(dirname(path), { recursive: true });
  const part = `${path}.${process.pid}`;
  if (mode !== undefined) {
    writeFileSync(part, "", { mode });
    chmodSync(part, mode);
  }
  writeFileSync(part, `${JSON.stringify(value)}\n`);
  renameSync(part, path);
}

// The log's lines, oldest first. Each is appended whole, so processes
// sending at once never write over each other's; a line cut short (a
// process that died mid-write) is passed over.
function logLines(): Sent[] {
  return (readText(dataFile("alerts.jsonl")) ?? "").split("\n").flatMap((line) => {
    if (!line) return [];
    try {
      const v: unknown = JSON.parse(line);
      return isSent(v) ? [v] : [];
    } catch {
      return [];
    }
  });
}

function counted(lines: Sent[]): Sent[] {
  const released = new Map<string, number>();
  for (const entry of lines) {
    if (!entry.failed || entry.uncertain) continue;
    const key = reservation(entry);
    released.set(key, (released.get(key) ?? 0) + 1);
  }
  return lines.filter((entry) => {
    if (entry.failed) return false;
    const key = reservation(entry);
    const removed = released.get(key) ?? 0;
    if (!removed) return true;
    released.set(key, removed - 1);
    return false;
  });
}

// Whether an alert can go now, and when the last one was tried and why it
// failed if it did: for browser status and browser doctor.
export type AlertHealth = { on: false; why: string } | { on: true; lastAt?: number; lastFailed?: string; lastUnconfirmed?: true };

export function alertHealth(): AlertHealth {
  const off = alertsOff();
  if (off !== undefined) return { on: false, why: off };
  const lines = logLines();
  const tried = lines.filter((s) => !s.failed).at(-1);
  if (tried === undefined) return { on: true };
  const failed = lines.find((entry) => entry.failed && reservation(entry) === reservation(tried));
  return { on: true, lastAt: tried.at, ...(failed ? { lastFailed: failed.error ?? "no reason was kept", ...(failed.uncertain ? { lastUnconfirmed: true as const } : {}) } : {}) };
}

export function alertFailure(error: unknown): { sent: false | null; why: string } {
  return { sent: error instanceof AlertNotSent ? false : null, why: error instanceof Error ? error.message : String(error) };
}

export function alertFailureText(error: unknown): string {
  const { sent, why } = alertFailure(error);
  return `${sent === false ? "not sent" : "delivery unconfirmed"}: ${why}`;
}

// Sends line to his phone, with a picture's path when there is one, unless
// LIMIT went in the last hour: then the error says so, and when the next
// may go. beside starts with the send and never changes how it goes.
export async function alert(line: string, picture?: string, beside?: () => Promise<void>): Promise<void> {
  const log = dataFile("alerts.jsonl");
  const folder = dirname(log);
  const sent = await withLockedDirectory(folder, () => {
    const now = Date.now();
    const lines = logLines();
    const recent = lines.filter((entry) => now - entry.at < HOUR_MS);
    const hour = counted(recent);
    if (hour.length >= LIMIT) {
      const next = Math.ceil((Math.min(...hour.map((entry) => entry.at)) + HOUR_MS - now) / 60_000);
      throw new Error(`the harness has used all ${LIMIT} alert places in the last hour, the most it may; the next alert can go in ${next} min`);
    }
    const entry = { id: randomUUID(), at: now, pid: process.pid };
    if (lines.length - recent.length >= 100) {
      recent.push(entry);
      replacePrivateText(log, recent.map((line) => `${JSON.stringify(line)}\n`).join(""));
    } else {
      appendFileSync(log, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    }
    return entry;
  }).catch((error: unknown) => { throw new AlertNotSent(alertFailure(error).why, { cause: error }); });
  beside?.().catch(() => undefined);
  try {
    await sendTelegram(line, picture);
  } catch (e) {
    const failed: Sent = { ...sent, failed: true, ...(e instanceof AlertNotSent ? {} : { uncertain: true }), error: (e instanceof Error ? e.message : String(e)).slice(0, ERROR_MAX) };
    await withLockedDirectory(folder, () => appendFileSync(log, `${JSON.stringify(failed)}\n`, { mode: 0o600 })).catch((error: unknown) => {
      console.error("[browser-harness] phone alert outcome not recorded:", alertFailure(error).why);
    });
    throw e;
  }
}

// Akyl, the user's agent on this Mac, shows a handoff in its phone app: a
// card with the window live, which the user can clear from the phone, and
// which says when it ended. It is told beside the Telegram alert, never
// instead of it: Akyl not running, or not answering in AKYL_MS, costs the
// alert nothing. BROWSER_HARNESS_AKYL points at another Akyl, such as a test
// one.
const AKYL_MS = 1500;

export async function akyl(path: "/handoff" | "/handoff/end", body: Record<string, unknown>): Promise<void> {
  const base = process.env.BROWSER_HARNESS_AKYL ?? "http://127.0.0.1:7745";
  const r = await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(AKYL_MS) });
  if (!r.ok) throw new Error(`Akyl answered ${r.status} to ${path}`);
}
