// Away detection, shared harness data-file helpers, and Akyl handoff
// notifications (handoff.ts).

import { execFile } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

// Away: the screen is locked or asleep, the Mac is on another user, or
// nothing was typed or clicked for IDLE_S. None of it needs a permission.
const IDLE_S = 180;
const AWAY = `ObjC.import("CoreGraphics");
const s = ObjC.castRefToObject($.CGSessionCopyCurrentDictionary());
const locked = s.objectForKey("CGSSessionScreenIsLocked");
JSON.stringify({ idle: $.CGEventSourceSecondsSinceLastEventType(0, 0xffffffff), locked: !locked.isNil() && locked.boolValue, console: ObjC.unwrap(s.objectForKey("kCGSSessionOnConsoleKey")) === true, asleep: $.CGDisplayIsAsleep($.CGMainDisplayID()) !== 0 })`;

// SAFARI_HARNESS_AWAY=1 says away (a test: an alert says it is one), 0 says
// at the Mac.
export async function isAway(): Promise<boolean> {
  const forced = process.env.SAFARI_HARNESS_AWAY;
  if (forced === "1" || forced === "0") return forced === "1";
  const { stdout } = await execFileAsync("osascript", ["-l", "JavaScript", "-e", AWAY], { timeout: 5000 });
  const s: unknown = JSON.parse(stdout);
  if (!s || typeof s !== "object" || !("idle" in s) || !("locked" in s) || !("console" in s) || !("asleep" in s)) throw new Error(`away probe said ${stdout}`);
  return s.locked === true || s.asleep === true || s.console !== true || (typeof s.idle === "number" && s.idle >= IDLE_S);
}

// A file of the harness's own state.
export function dataFile(name: string): string {
  return join(homedir(), ".local", "share", "safari-harness", name);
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

// Akyl, the user's agent on this Mac, shows a handoff in its phone app: a
// card with the window live, which the user can clear from the phone, and
// which says when it ended. SAFARI_HARNESS_AKYL points at another Akyl,
// such as a test one.
const AKYL_MS = 1500;

export async function akyl(path: "/handoff" | "/handoff/end", body: Record<string, unknown>): Promise<void> {
  const base = process.env.SAFARI_HARNESS_AKYL ?? "http://127.0.0.1:7745";
  const r = await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(AKYL_MS) });
  if (!r.ok) throw new Error(`Akyl answered ${r.status} to ${path}`);
}
