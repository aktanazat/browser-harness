// Client for the daemon's HTTP RPC port, for code that runs outside the
// daemon: the MCP server, the REPL, and the tools that run in the calling
// process. The address is read on each call, so a process that opens a
// tunnel to another Mac (browser host) can point here after it starts.
//
// Every call carries this process's pid, from which the daemon finds the
// agent it works for (owner.ts), except one bound for another Mac, whose
// daemon cannot see this Mac's processes. A process that works for itself
// says so (ownCalls), and one whose BROWSER_OWNER names a lease works for
// that lease (lease.ts), on this Mac or another. A call the
// daemon never took, refused while it restarts or answered 503 while it
// finishes its calls in flight first, is made again, once, as soon as a
// daemon answers again.

import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ownerOf } from "./owner.ts";
import { HarnessError, NativeInputRequired, readFailure } from "./failures.ts";
import { affectsPage, withQueued } from "./lanes.ts";
import { sessionTask } from "./session-task.ts";
import { holdLease, ownerKey } from "./lease.ts";
import { BROWSER_NAME, DAEMONS, isFixturePort, MODE, WEBKIT } from "./front.ts";
import { SELF_TEST_HEADER } from "./requests.ts";

// The daemon of the browser this process drives (front.ts MODE), unless the
// call is made inside onDaemon: a turn end looks for print sheets left in
// each daemon it released pages in (omp/index.ts), not only the default's.
const pinned = new AsyncLocalStorage<string>();
export function onDaemon<T>(base: string, fn: () => T): T {
  return pinned.run(base, fn);
}
export function daemonHttp(): string {
  return pinned.getStore() ?? process.env.BROWSER_HARNESS_HTTP ?? `http://127.0.0.1:${DAEMONS[MODE].http}`;
}

const selfTests = new AsyncLocalStorage<true>();
export function asSelfTest<T>(fn: () => T): T {
  return selfTests.run(true, fn);
}

// Every daemon an agent's pages may be in: each browser's this Mac runs
// (its launchd job is installed), or the one BROWSER_HARNESS_HTTP names. A
// turn end releases in all of them, since an agent may have used both.
export function everyDaemon(): string[] {
  if (process.env.BROWSER_HARNESS_HTTP) return [process.env.BROWSER_HARNESS_HTTP];
  return Object.values(DAEMONS).filter((d) => existsSync(join(homedir(), "Library", "LaunchAgents", `${d.label}.plist`))).map((d) => `http://127.0.0.1:${d.http}`);
}

// Whether a fetch failed because nothing listens at its address. Older Bun
// named this ConnectionRefused; 1.4.4 names it ECONNREFUSED, and under it a
// call made while the daemon restarted failed at once instead of waiting.
export function connectionRefused(e: unknown): boolean {
  return e instanceof Error && "code" in e && (e.code === "ECONNREFUSED" || e.code === "ConnectionRefused");
}

// While scripts/dev-install.sh deploys, this file holds the second it
// expects to be done by. A daemon that does not answer then is restarting,
// not missing: on 10-23 a call in a deploy said to install it (HD-13).
const DEPLOYING = join(homedir(), ".local", "share", "browser-harness", "deploying");

// Seconds until the deploy on this Mac expects to be done, or undefined
// when none runs.
export function deployingFor(): number | undefined {
  if (process.env.BROWSER_HARNESS_REMOTE) return undefined;
  let until: number;
  try {
    until = Number(readFileSync(DEPLOYING, "utf8").trim());
  } catch {
    return undefined;
  }
  const left = Math.ceil(until - Date.now() / 1000);
  return left > 0 ? left : undefined;
}

// A named REPL session's process (repl-host.ts) outlives the command that
// started it, which is the agent the daemon would find above it: its tabs
// would close once that command exited, after the session's first call.
// Each run names the process that asked for it instead (callFor), and the
// run's calls work for the agent above that process, as the asker's own
// calls would: their tabs join that agent's window and close as its turn
// ends. Before (10-02), the session owned them: every session opened a
// window of its own, and its tabs outlived the turn by 20 minutes. A call
// outside any run, as the session closes its tabs on ending, works for the
// session itself (ownCalls).
let ownsCalls: number | undefined;
const asker = new AsyncLocalStorage<{ pid: number; proof?: string }>();

export function ownCalls(): void {
  ownsCalls = process.pid;
}

// The agent a call made now works for, as the daemon finds it (main.ts).
export async function agentOf(): Promise<number | undefined> {
  const asked = asker.getStore()?.pid;
  if (asked === undefined && ownsCalls !== undefined) return ownsCalls;
  return (asked === undefined ? await leaseOf() : undefined) ?? ownerOf(asked ?? process.pid);
}

// The lease this process's calls work for, if BROWSER_OWNER names one.
function leaseOf(): Promise<number | undefined> {
  const key = ownerKey();
  return key === undefined ? Promise.resolve(undefined) : holdLease(key);
}

export function callFor<T>(pid: number, fn: () => T, proof?: string): T {
  return asker.run({ pid, proof }, fn);
}

export async function withReplDelegation<T>(transport: number, run: (proof?: string) => Promise<T>): Promise<T> {
  const target = new URL("/delegate-repl", daemonHttp());
  if (process.env.BROWSER_HARNESS_REMOTE || target.protocol !== "http:" || target.hostname !== "127.0.0.1") return run();
  const caller = process.pid;
  const ask = (method: "POST" | "DELETE", proof?: string) => fetch(target, {
    method, redirect: "error", body: JSON.stringify({ caller, transport, proof }),
  }).catch(() => undefined);
  const answer = await ask("POST");
  const grant = answer?.ok ? await answer.json().catch(() => undefined) as { proof?: unknown } | undefined : undefined;
  const proof = typeof grant?.proof === "string" ? grant.proof : undefined;
  try { return await run(proof); }
  finally { if (proof !== undefined) await ask("DELETE", proof); }
}

// A task is scoped to one invocation, not to a shared MCP process or REPL.
// The object also represents an explicit unnamed invocation: it must not
// fall back to the environment inherited when a named session started.
const tasks = new AsyncLocalStorage<{ task: string | undefined }>();

export function withTask<T>(task: string | undefined, fn: () => T): T {
  return tasks.run({ task }, fn);
}

export function currentTask(): string | undefined {
  const context = tasks.getStore();
  return context === undefined ? sessionTask() : context.task;
}

export type Missed = "refused" | "restarting";

// How long a call waits for the daemon to answer again: launchd starts a
// stopped daemon again within a second or two, and one that answered 503
// first finishes its calls in flight, for up to a minute.
const BACK_MS: Record<Missed, number> = { refused: 15000, restarting: 75000 };

async function attempt(url: string, base: string, body: string, effectful: boolean, signal?: AbortSignal): Promise<Response | Missed> {
  try {
    const headers = { "content-type": "application/json", ...(selfTests.getStore() ? { [SELF_TEST_HEADER]: "1" } : {}) };
    const res = await fetch(url, { method: "POST", headers, body, signal });
    return res.status === 503 ? "restarting" : res;
  } catch (e) {
    if (connectionRefused(e)) return "refused";
    const code = e instanceof Error && "code" in e ? e.code : undefined;
    // The daemon took the call and ended before it answered: the call may
    // have acted (a click, a submit), so it is not made again.
    const effect = effectful ? "possibly_effected" : "none";
    if (signal?.aborted) throw new HarnessError("aborted", "the caller stopped waiting for the browser", { effect });
    if (code === "ECONNRESET") throw new HarnessError(effectful ? "effect_unknown" : "unavailable", "the browser daemon stopped before it answered (it crashed or was killed), so the call may have run; check the page before trying it again", { effect, next: "read the page before repeating the call" });
    throw new HarnessError("unavailable", `browser daemon not reachable at ${base} (${e instanceof Error ? e.message : String(e)}); check it with: browser status`, { effect, next: effectful ? "check browser status, then read the page before repeating the action" : "check browser status" });
  }
}

// Whether a daemon that is not stopping answers /health within ms.
async function back(base: string, ms: number, signal?: AbortSignal): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (!signal?.aborted && Date.now() < deadline) {
    try {
      const limit = AbortSignal.timeout(2000);
      const health = (await (await fetch(`${base}/health`, { signal: signal ? AbortSignal.any([limit, signal]) : limit })).json()) as { stopping?: string };
      if (!health.stopping) return true;
    } catch {
      // not listening yet
    }
    await Bun.sleep(250);
  }
  return false;
}

// Whether the daemon answers again, not stopping, after it missed a request:
// a deploy's restart may outlast launchd's, up to the 503 wait.
export function daemonBack(base: string, missed: Missed, signal?: AbortSignal): Promise<boolean> {
  return back(base, Math.max(BACK_MS[missed], Math.min((deployingFor() ?? 0) * 1000, BACK_MS.restarting)), signal);
}

// A call that runs in this process (call.ts) makes daemon calls of its own
// along the way. Their answers leave the agent's news of its tabs
// (continuity.ts) to the one the agent gets, which takes it once at the end.
const quiet = new AsyncLocalStorage<true>();

export function quietly<T>(fn: () => Promise<T>): Promise<T> {
  return quiet.run(true, fn);
}

// Whether a call made now takes the agent's news.
export function takesNews(): boolean {
  return quiet.getStore() === undefined;
}

// The answer to an agent's own MCP tool call reaches its model as the daemon
// gives it (mcp-tools.ts); a CLI's or an eval cell's goes through code that
// may keep a few lines. Only the first may answer a repeat read with what
// changed (snapshot, tools.ts).
const verbatimCalls = new AsyncLocalStorage<true>();
const replWaits = new AsyncLocalStorage<string>();

export function withReplWait<T>(run: () => T): T {
  return replWaits.run(crypto.randomUUID(), run);
}

export function verbatim<T>(fn: () => T): T {
  return verbatimCalls.run(true, fn);
}

// Harness Browser's pages are signed in as the user's Safari is: a call
// from this Mac first hands it the cookies Safari changed since the last
// call (safari-cookies.ts), which only a caller may read. A sync that fails
// leaves the call to go on, and says so once.
const cookieSync = new Map<string, Promise<void>>();
const COOKIE_SYNC_CALLS: Record<string, true> = {
  open: true, goto: true, history: true, map: true, repl: true, run: true, search_page: true,
  web_search: true, web_fetch: true, web_research: true, fetch: true, download: true,
};
let cookieSyncFailed = false;
function syncCookies(base: string): Promise<void> {
  const pending = cookieSync.get(base);
  if (pending) return pending;
  const sync = import("./safari-cookies.ts")
    .then(async (cookies) => {
      if (!cookies.canSyncSafariCookies()) return;
      const result = await cookies.syncSafariCookies(base);
      if (result.unresolved) throw new Error(`${result.unresolved} Safari cookies could not be synchronized`);
    })
    .catch((e: unknown) => {
      if (!cookieSyncFailed) console.error(`[browser-harness] Safari's cookies did not reach Harness Browser: ${e instanceof Error ? e.message : String(e)}`);
      cookieSyncFailed = true;
    })
    .finally(() => { cookieSync.delete(base); });
  cookieSync.set(base, sync);
  return sync;
}

export class InputRoutingUnsupported extends Error {}

function shouldSyncCookies(base: string, tool: string): boolean {
  if (!WEBKIT || pinned.getStore() !== undefined || !Object.hasOwn(COOKIE_SYNC_CALLS, tool) || process.env.BROWSER_HARNESS_REMOTE) return false;
  const port = Number(URL.parse(base)?.port);
  return Number.isInteger(port) && !isFixturePort(port);
}

// model: the call is one a model wrote, which the daemon checks and
// watches (guard.ts).
export async function rpc(tool: string, args: Record<string, unknown> = {}, model = false, routeInput = false, options: { own?: boolean; signal?: AbortSignal; retry?: boolean } = {}): Promise<unknown> {
  const { signal } = options;
  signal?.throwIfAborted();
  const base = daemonHttp();
  if (shouldSyncCookies(base, tool)) await syncCookies(base);
  const url = `${base}${routeInput ? "/rpc/input" : "/rpc"}`;
  const asked = asker.getStore();
  const task = currentTask();
  const importing = tool === "cookies_import";
  const self = !importing && options.own === true;
  const key = !self && !importing && asked === undefined && ownsCalls === undefined ? ownerKey() : undefined;
  const lease = key === undefined ? undefined : await holdLease(key);
  const own = !importing && (self || lease !== undefined || (ownsCalls !== undefined && asked === undefined));
  const remote = process.env.BROWSER_HARNESS_REMOTE;
  const caller = importing ? process.pid : remote ? undefined : self ? process.pid : lease ?? asked?.pid ?? ownsCalls ?? process.pid;
  const delegated = !remote && caller !== undefined && caller !== process.pid;
  const replWait = tool === "info" || tool === "eval" ? replWaits.getStore() : undefined;
  const body = JSON.stringify({ tool, args, caller, replWait, ...(delegated ? { transport: process.pid, lease: key, proof: asked?.proof } : {}), ...(task === undefined ? {} : { task }), ...(own ? { own: true } : {}), ...(model ? { model } : {}), ...(takesNews() ? {} : { news: false }), ...(verbatimCalls.getStore() ? { verbatim: true } : {}) });
  const effectful = affectsPage(tool, args);
  const sent = Date.now();
  signal?.throwIfAborted();
  let res = await attempt(url, base, body, effectful, signal);
  const missed = typeof res === "string" ? res : undefined;
  let waited = 0;
  if (missed !== undefined && options.retry !== false) {
    if (await daemonBack(base, missed, signal) && !signal?.aborted) {
      waited = Date.now() - sent;
      res = await attempt(url, base, body, effectful, signal);
    }
  }
  signal?.throwIfAborted();
  if (typeof res === "string") {
    const left = deployingFor();
    if (left !== undefined) throw new HarnessError("unavailable", `${BROWSER_NAME} is restarting for a deploy; try again in ${left} s`, { effect: "none", retryable: true, next: `wait ${left} s, then make the call again` });
  }
  if (res === "refused") throw new HarnessError("unavailable", `browser daemon not reachable at ${base}; check it with: browser status (install it with: browser daemon install)`, { effect: "none", retryable: true, next: "check browser status and start the daemon if needed" });
  if (res === "restarting") throw new HarnessError("unavailable", options.retry === false ? `the browser daemon at ${base} is restarting` : `the browser daemon at ${base} is restarting and did not answer again within ${BACK_MS.restarting / 1000} s; check it with: browser status`, { effect: "none", retryable: true, next: "wait for the daemon to finish restarting" });
  if (routeInput && res.status === 404 && await res.clone().text() === "not found") throw new InputRoutingUnsupported();
  const out = (await res.json()) as { ok: boolean; value?: unknown; error?: string; failure?: unknown; native?: { tab?: unknown; site?: unknown; origin?: unknown; effect?: unknown } };
  if (routeInput && out.ok && out.value === null && out.native?.effect === "none") {
    const { tab, site, origin } = out.native;
    if (typeof tab === "number" && Number.isSafeInteger(tab) && tab > 0 && typeof site === "string"
      && typeof origin === "string" && URL.parse(origin)?.origin === origin) {
      throw new NativeInputRequired(tab, site, origin);
    }
    throw new HarnessError("command_failed", "the daemon sent an invalid native input referral", { effect: "none" });
  }
  if (!out.ok) {
    const failure = readFailure(out.failure);
    if (failure) throw new HarnessError(failure.code, failure.message, failure);
    throw new HarnessError("command_failed", out.error ?? "rpc failed", { effect: effectful ? "possibly_effected" : "none", next: effectful ? "read the page before repeating the action" : "check the error before trying again" });
  }
  return missed === undefined ? out.value : withQueued(out.value, waited, missed === "restarting" ? "the daemon restarting, as a deploy does" : "the daemon starting", sent);
}
