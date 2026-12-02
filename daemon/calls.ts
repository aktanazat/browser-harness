// The call log: a line for each call the daemon ran (/rpc in main.ts) and for each drop of the extension's link (bridge.ts)

import { mkdirSync } from "node:fs";
import { appendFile, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { failedValue, failureOf, type Failure } from "./failures.ts";
import { affectsPage } from "./lanes.ts";
import { mapCounts, type MapAnswer } from "./map.ts";
import { pageHost } from "./notes.ts";
import { taskParts } from "./owner.ts";

const DAY_MS = 24 * 60 * 60_000;
const KEPT_MS = 7 * DAY_MS;
// The file loses its lines older than KEPT_MS when a daemon opens it and
// after every TRIM_EVERY lines it appends.
const TRIM_EVERY = 1000;

type Line = { t: string } & Record<string, unknown>;

type Log = { path: string; appended: number; queued: string[]; writing?: Promise<void>; trimming?: Promise<void> };
let current: Log | undefined;

// Appends to path from now on; anywhere else (tests) nothing is written.
export function openCalls(path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  current = { path, appended: 0, queued: [] };
  trim(current);
}

function lines(text: string): Line[] {
  const read: Line[] = [];
  for (const raw of text.split("\n")) {
    let v: unknown;
    try {
      v = JSON.parse(raw);
    } catch {
      continue;
    }
    if (v && typeof v === "object" && "t" in v && typeof v.t === "string") read.push(v as Line);
  }
  return read;
}

async function readLog(path: string): Promise<string> {
  try { return await readFile(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

const notWritten = (err: unknown) => console.error("[browser-harness] call log not written:", err instanceof Error ? err.message : err);

function trim(log: Log): void {
  const pending = `${log.path}.${process.pid}.new`;
  const since = new Date(Date.now() - KEPT_MS).toISOString();
  log.appended = 0;
  log.trimming = (async () => {
    try {
      const kept = lines(await readLog(log.path)).filter((line) => line.t >= since);
      await writeFile(pending, kept.map((line) => `${JSON.stringify(line)}\n`).join(""), { mode: 0o600 });
      await rename(pending, log.path);
    } catch (error) {
      notWritten(error);
      await rm(pending, { force: true }).catch(notWritten);
    }
    while (log.queued.length) {
      const batch = log.queued;
      log.queued = [];
      try { await appendFile(log.path, batch.join(""), { mode: 0o600 }); }
      catch (error) { notWritten(error); }
    }
    log.trimming = undefined;
    if (log.queued.length) startWrite(log);
  })();
}

function startWrite(log: Log): void {
  if (log.writing || log.trimming || log.queued.length === 0) return;
  log.writing = (async () => {
    try {
      while (!log.trimming && log.queued.length > 0) {
        const batch = log.queued;
        log.queued = [];
        try {
          await appendFile(log.path, batch.join(""), { mode: 0o600 });
          log.appended += batch.length;
        } catch (error) {
          notWritten(error);
        }
        if (log.appended >= TRIM_EVERY) {
          trim(log);
          return;
        }
      }
    } finally {
      log.writing = undefined;
    }
  })();
}

export async function flushCalls(): Promise<void> {
  const log = current;
  if (!log) return;
  while (log.writing || log.trimming || log.queued.length > 0) {
    if (log.trimming) await log.trimming;
    else if (log.writing) await log.writing;
    else startWrite(log);
  }
}

// The log is written as calls answer and the link drops: a file it cannot
// write (its folder deleted, the disk full) must stop neither.
function append(line: Line) {
  const log = current;
  if (!log) return;
  log.queued.push(`${JSON.stringify(line)}\n`);
  if (!log.trimming && !log.writing) startWrite(log);
}

// A call /rpc answered: when it came and how long it took, whose it was.
export function logCall(call: { t: number; ms: number; owner: number | undefined; task: string | undefined; selfTest?: boolean; tool: string; args: Record<string, unknown>; reply: { ok: true; value: unknown } | { ok: false; failure: Failure }; bytes: number }): void {
  if (call.tool === "space") return;
  const value = call.reply.ok && call.reply.value !== null && typeof call.reply.value === "object" ? call.reply.value as Record<string, unknown> : undefined;
  const outcome = !call.reply.ok ? call.reply.failure.code : failedValue(value) ? failureOf(value, { effectful: affectsPage(call.tool, call.args) }).code : "ok";
  const host = pageHost(call.args.url) ?? pageHost(value?.url);
  const task = taskParts(call.task);
  append({
    t: new Date(call.t).toISOString(),
    tool: call.tool,
    ms: call.ms,
    outcome,
    bytes: call.bytes,
    ...(call.selfTest ? { selfTest: true } : {}),
    ...(call.tool === "map" && Array.isArray(value?.pages) ? { pages: mapCounts(value as MapAnswer) } : {}),
    ...(value && (value.truncated === true || !!value.cut || value.incomplete !== undefined) ? { truncated: true } : {}),
    ...(host ? { host } : {}),
    ...(call.owner === undefined ? {} : { owner: call.owner }),
    ...(task ? { agent: task[1], lead: task[2] ?? task[0] } : {}),
  });
}

// The extension's link dropped (bridge.ts): why, its close code, and how
// many requests in flight it failed.
export function logDrop(drop: { cause: string; code?: number; lost: number }): void {
  append({ t: new Date().toISOString(), drop: drop.cause, ...(drop.code === undefined ? {} : { code: drop.code }), lost: drop.lost });
}

// The last day (GET /calls, browser status): how many calls, those that
// failed by code, and the link's drops by why.
type CallCounts = { calls: number; failures: Record<string, number> };
export async function lastDay(): Promise<{ since: string; drops: Record<string, number>; selfTests: CallCounts } & CallCounts> {
  const since = new Date(Date.now() - DAY_MS).toISOString();
  const log = current;
  await flushCalls();
  const live: CallCounts = { calls: 0, failures: {} };
  const selfTests: CallCounts = { calls: 0, failures: {} };
  const drops: Record<string, number> = {};
  const entries = log ? lines(await readLog(log.path).catch((error) => { notWritten(error); return ""; })) : [];
  for (const line of entries) {
    if (line.t < since) continue;
    if (typeof line.drop === "string") drops[line.drop] = (drops[line.drop] ?? 0) + 1;
    else if (typeof line.outcome === "string") {
      const bucket = line.selfTest === true ? selfTests : live;
      bucket.calls++;
      if (line.outcome !== "ok") bucket.failures[line.outcome] = (bucket.failures[line.outcome] ?? 0) + 1;
    }
  }
  return { since, ...live, drops, selfTests };
}
