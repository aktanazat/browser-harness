// Named REPL sessions. Each runs in a process of its own, started by the
// first call that names it, so its bindings last from one call to the
// next, whichever terminal or agent makes it. `browser repl` without a
// name runs in the calling agent's own session, agent-<pid> (owner.ts
// finds the agent), which also ends when that agent exits. Each call
// names the process that made it (callFor in rpc.ts), so the tabs its
// code opens are the agent's above that process: they open in that
// agent's window and close as its turn ends, or once unused (IDLE_MS).
// It answers on a unix socket only its user can open, and ends after half
// an hour unused, closing the tabs it still has but one kept for the
// user. It is started from the caller, so it has the caller's permissions
// (Full Disk Access for imessage), which the daemon under launchd lacks.
//
//   bun daemon/repl-host.ts <id> [pid]   serve session <id> (callers start
//                                        this); with pid, it ends when
//                                        that process does

import { spawn } from "node:child_process";
import { closeSync, fstatSync, openSync, realpathSync, writeSync } from "node:fs";
import { chmod, lstat, mkdir, readdir, rmdir, stat, unlink, utimes } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { REPL_TIMEOUT_MS, ReplSession, type ReplResult } from "./repl.ts";
import { connectHost } from "./host.ts";
import { pageHost } from "./notes.ts";
import { alive, ownerOf, watchOwner } from "./owner.ts";
import { callFor, currentTask, ownCalls, withReplDelegation, withTask } from "./rpc.ts";
import type { Mode } from "./browser-modes.ts";
import { MODE } from "./front.ts";

export const REPL_DIR = join(homedir(), ".local/share/browser-harness/repl");
const IDLE_MS = 30 * 60_000;
// A gone session's log that says something is kept a week.
const LOG_KEPT_MS = 7 * 24 * 60 * 60_000;
// Longer than a session takes to answer once started (start).
const STARTING_MS = 60_000;
const START_MS = 30_000;
// The release this code runs from. A host runs its starter's release for
// as long as it is used, and each /run resets its idle end, so after a
// deploy it kept the old site kits (SH-16, 11-06: a host from 25d2832
// lacked the owner-only Slack delete). Calls refuse a host of another.
const ROOT = realpathSync(join(import.meta.dir, ".."));

// owner: the agent that last ran code in the session (owner.ts). root:
// the host's release (absent from hosts started before 11-06). browser:
// the browser its calls drive (absent from hosts started before 11-29).
export type SessionInfo = { id: string; pid: number; host: string; started: string; lastUsed: string; pwd: string; tabs: { id: number; url: string }[]; owner?: number; root?: string; browser?: Mode };

// A unix socket path must fit in 104 bytes; ids stay short and plain.
export function checkSessionId(id: string): string {
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(id)) throw new Error(`session names use letters, digits, - and _ (at most 40): ${JSON.stringify(id)}`);
  return id;
}

const socketOf = (id: string) => join(REPL_DIR, `${id}.sock`);
const lockOf = (id: string) => join(REPL_DIR, `.${id}.lock`);

async function ask(id: string, route: string, body?: unknown): Promise<Response> {
  return fetch(`http://session${route}`, {
    method: body === undefined ? "GET" : "POST",
    unix: socketOf(id),
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function runningHost(id: string): Promise<SessionInfo | null> {
  try {
    const answer = await ask(id, "/info");
    if (!answer.ok) throw new Error(`HTTP ${answer.status}`);
    const value = await answer.json() as SessionInfo;
    if (value?.id !== id || typeof value.pid !== "number" || !Array.isArray(value.tabs)) throw new Error("invalid session info");
    return value;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ECONNREFUSED") return null;
    throw new Error(`session ${id} did not answer /info; its socket was left unchanged. Use another name, or check the process listening on ${socketOf(id)}`, { cause: error });
  }
}

function info(id: string): Promise<SessionInfo | null> {
  return runningHost(id).catch(() => null);
}

async function startLock(id: string): Promise<number> {
  await mkdir(REPL_DIR, { recursive: true, mode: 0o700 });
  await chmod(REPL_DIR, 0o700);
  const path = lockOf(id);
  const end = Date.now() + START_MS;
  while (Date.now() < end) {
    const fd = openSync(path, "a", 0o600);
    try {
      const locking = Bun.spawn(["/usr/bin/lockf", "-s", "3"], { stdio: ["ignore", "ignore", "ignore", fd], timeout: Math.max(1, end - Date.now()) });
      if (await locking.exited !== 0) throw new Error(`could not acquire the startup lock for session ${id}`);
      const held = fstatSync(fd);
      const named = await lstat(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return null;
      });
      if (named?.dev === held.dev && named.ino === held.ino) return fd;
    } catch (error) {
      closeSync(fd);
      throw error;
    }
    closeSync(fd);
  }
  throw new Error(`the startup lock for session ${id} kept changing; no session was started`);
}

// The session connects to its Mac itself: a tunnel this process opened
// ends with this process, so the child gets the host's name, not its port.
// With endsWith, it also ends when that process does.
async function start(id: string, host: string | undefined, endsWith: number | undefined, lock: number): Promise<void> {
  const dir = join(REPL_DIR, id);
  await mkdir(dir, { recursive: true });
  // just made or reused, its time says it is starting (sweep)
  const now = new Date();
  await utimes(dir, now, now);
  const sock = socketOf(id);
  const stale = await lstat(sock).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (stale) {
    if (!stale.isSocket()) throw new Error(`session ${id} has an invalid socket path; it was left unchanged`);
    await unlink(sock).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
  }
  const env = { ...process.env };
  delete env.PI_SESSION_ID;
  const remote = env.BROWSER_HARNESS_REMOTE;
  if (remote) {
    delete env.BROWSER_HARNESS_HTTP;
    delete env.BROWSER_HARNESS_REMOTE;
  }
  const target = host ?? remote;
  if (target) env.BROWSER_HARNESS_HOST = target;
  const log = openSync(join(REPL_DIR, `${id}.log`), "a");
  const child = spawn(process.execPath, [import.meta.path, id, endsWith === undefined ? "-" : String(endsWith), "--ready"], {
    cwd: dir,
    detached: true,
    stdio: ["ignore", log, log, "pipe", lock],
    env,
  });
  closeSync(log);
  const ready = child.stdio[3] as Readable;
  const closed = Promise.withResolvers<void>();
  child.once("close", () => closed.resolve());
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const fail = () => reject(new Error(`session ${id} did not start; see ${join(REPL_DIR, `${id}.log`)}`));
  child.once("error", fail);
  void closed.promise.then(fail);
  ready.once("data", resolve);
  const timer = setTimeout(fail, START_MS);
  try {
    await promise;
    child.unref();
  } catch (error) {
    child.kill("SIGKILL");
    await closed.promise;
    throw error;
  } finally {
    clearTimeout(timer);
    ready.destroy();
  }
}

// Runs code in session id, starting the session if it is not running. A
// session it starts says which others the calling agent runs, and ends
// when the process endsWith names does, if one is named.
export async function runInSession(id: string, code: string, opts: { host?: string; timeoutMs?: number; endsWith?: number } = {}): Promise<ReplResult & { started: boolean; hint?: string }> {
  checkSessionId(id);
  const task = currentTask();
  let started = false;
  let running = await runningHost(id);
  if (!running) {
    const lock = await startLock(id);
    try {
      running = await runningHost(id);
      if (!running) {
        await start(id, opts.host, opts.endsWith, lock);
        started = true;
        running = await runningHost(id);
      }
    } finally {
      // Another starter may already be waiting on this inode.
      closeSync(lock);
    }
  }
  if (running && opts.host && opts.host !== running.host) {
    throw new Error(`session ${id} runs on ${running.host}; end it first (browser repl --close ${id}) or use another name`);
  } else if (running && running.root !== ROOT) {
    throw new Error(`session ${id} runs another release of the harness (${running.root ?? "one from before 11-06"}) than this call (${ROOT}), so it may lack fixes deployed since; its bindings and tabs stay until it ends: end it (browser repl --close ${id}) and run again, or use another name`);
  } else if (running?.browser !== undefined && running.browser !== MODE) {
    throw new Error(`session ${id} drives ${running.browser} and this call ${MODE}: give the call --browser ${running.browser}, or use another name`);
  }
  const run = (proof?: string) => ask(id, "/run", { code, timeoutMs: opts.timeoutMs ?? REPL_TIMEOUT_MS, caller: process.pid, proof, ...(task === undefined ? {} : { task }) });
  const res = running?.host === "local" ? await withReplDelegation(running.pid, run) : await run();
  const result = { ...((await res.json()) as ReplResult), started };
  const hint = started ? await alsoRunning(id) : undefined;
  return hint === undefined ? result : { ...result, hint };
}

// The calling agent's other sessions, as a hint to go on in one. From 09-26
// to 10-05, 40 of 191 session names were one agent's numbered retries (rh,
// rh2 … rh16; tt-agent … tt-agent4), each starting over with new tabs, and
// on 10-05 one agent ran its tire research in five sessions at once.
async function alsoRunning(id: string): Promise<string | undefined> {
  const me = await ownerOf(process.pid);
  if (me === undefined) return undefined;
  const mine = (await listSessions()).filter((s) => s.id !== id && s.owner === me);
  if (mine.length === 0) return undefined;
  const named = mine.map((s) => {
    const sites = [...new Set(s.tabs.map((t) => pageHost(t.url)).filter((h) => h !== undefined))];
    return sites.length === 0 ? s.id : `${s.id} (${sites.join(", ")})`;
  });
  return `you already run ${mine.length === 1 ? "session" : "sessions"} ${named.join(", ")}: go on in one, where its tabs and bindings are, rather than start another`;
}

export async function listSessions(): Promise<SessionInfo[]> {
  let names: string[] = [];
  try { names = await readdir(REPL_DIR); } catch { return []; }
  const found = await Promise.all(names.filter((n) => n.endsWith(".sock")).map((n) => info(n.slice(0, -5))));
  return found.filter((i): i is SessionInfo => i !== null);
}

// What session id leaves: its folder if nothing was saved in it, and its
// log if empty or a week old.
async function tidy(id: string): Promise<void> {
  await rmdir(join(REPL_DIR, id)).catch(() => {});
  const log = join(REPL_DIR, `${id}.log`);
  const s = await stat(log).catch(() => undefined);
  if (s && (s.size === 0 || Date.now() - s.mtimeMs > LOG_KEPT_MS)) await unlink(log).catch(() => {});
}

// What sessions that are gone left, as a session starts: one killed, or
// one ended before its folder was tidied (10-21: 11 folders and 15 logs,
// all empty). One whose folder changed in the last minute may be starting.
// An MCP server's own session (mcp-tools.ts) runs in that server, with no
// socket, and is gone only once the server is.
async function sweep(self: string): Promise<void> {
  const names = await readdir(REPL_DIR).catch(() => []);
  const ids = new Set(names.map((n) => /^(?:[A-Za-z0-9_-]{1,40})(?:\.log)?$/.test(n) ? n.replace(/\.log$/, "") : "").filter(Boolean));
  ids.delete(self);
  for (const id of ids) {
    const server = /^mcp-(\d+)$/.exec(id)?.[1];
    if (server !== undefined && alive(Number(server))) continue;
    const s = await stat(join(REPL_DIR, id)).catch(() => stat(join(REPL_DIR, `${id}.log`)).catch(() => undefined));
    if (!s || Date.now() - s.mtimeMs < STARTING_MS) continue;
    const mayBeRunning = await runningHost(id).then((host) => host !== null, () => true);
    if (mayBeRunning) continue;
    await tidy(id);
  }
}

// Ends session id: its tabs close, the pages its scripts changed among
// them; one kept for the user, or handed to him, stays. Its files stay in
// its folder.
export async function closeSession(id: string): Promise<string> {
  checkSessionId(id);
  if (!(await runningHost(id))) return `no session ${id} is running`;
  const { closed = 0 } = (await (await ask(id, "/close", {})).json()) as { closed?: number };
  return `session ${id} ended: ${closed} tab${closed === 1 ? "" : "s"} closed; its files stay in ${join(REPL_DIR, id)}`;
}

async function serve(id: string, endsWith: number | undefined, reportReady: boolean): Promise<void> {
  ownCalls();
  const host = await connectHost(process.env.BROWSER_HARNESS_HOST);
  const session = new ReplSession(id, { cwd: process.cwd() });
  const started = new Date().toISOString();
  let lastUsed = started;
  let owner: number | undefined;
  let busy = 0;
  let idle: Timer | undefined;
  const sock = socketOf(id);

  let ending = false;
  let ended: Promise<{ closed: number }> | undefined;
  const drained = new Set<() => void>();
  const end = (asked = false): Promise<{ closed: number }> => {
    if (ended) return ended;
    ending = true;
    clearTimeout(idle);
    ended = (async () => {
      if (busy > 0) {
        const idle = Promise.withResolvers<void>();
        drained.add(idle.resolve);
        await idle.promise;
      }
      const shut = await session.close(asked).catch(() => ({ closed: 0 }));
      await tidy(id);
      const current = await lstat(sock).catch(() => null);
      if (current?.dev === bound.dev && current.ino === bound.ino) {
        void server.stop().then(() => process.exit(0));
      } else {
        process.exit(0);
      }
      return shut;
    })();
    return ended;
  };
  const rest = () => {
    clearTimeout(idle);
    if (busy === 0 && !ending) idle = setTimeout(() => void end(), IDLE_MS);
  };

  const server = Bun.serve({
    unix: sock,
    idleTimeout: 0,
    async fetch(req) {
      const route = new URL(req.url).pathname;
      if (route === "/info") {
        const pages = session.tabs.map((p) => ({ id: p.id, url: p.url() }));
        const tabs = [...pages, ...session.kit.held().filter((t) => !pages.some((p) => p.id === t.id))];
        const sessionInfo: SessionInfo = { id, pid: process.pid, host, started, lastUsed, pwd: session.cwd, tabs, root: ROOT, browser: MODE, ...(owner === undefined ? {} : { owner }) };
        return Response.json(sessionInfo);
      }
      if (route === "/close") {
        const shut = await end(true);
        return Response.json({ ok: true, ...shut });
      }
      if (route === "/run") {
        if (ending) return Response.json({ output: "", error: "this session is ending; this code did not run", failure: { code: "unavailable", effect: "none", retryable: false } }, { status: 503 });
        busy += 1;
        clearTimeout(idle);
        try {
          const { code, timeoutMs, caller, task, proof } = (await req.json()) as { code: string; timeoutMs?: number; caller?: number; task?: string; proof?: string };
          return await withTask(typeof task === "string" && task.trim() ? task : undefined, async () => {
            const run = () => session.run(String(code), timeoutMs);
            if (!(Number.isInteger(caller) && Number(caller) > 1)) return Response.json(await run());
            owner = (await ownerOf(Number(caller))) ?? owner;
            return Response.json(await callFor(Number(caller), run, proof));
          });
        } finally {
          busy -= 1;
          if (busy === 0) {
            for (const resolve of drained) resolve();
            drained.clear();
          }
          lastUsed = new Date().toISOString();
          rest();
        }
      }
      return new Response("not found", { status: 404 });
    },
  });
  await chmod(sock, 0o600);
  const bound = await lstat(sock);
  if (reportReady) {
    closeSync(4);
    try { writeSync(3, "ready"); } catch {}
    finally { closeSync(3); }
  }
  rest();
  void sweep(id);
  if (endsWith !== undefined) watchOwner(endsWith, () => void end());
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(sig, () => void end());
}

if (import.meta.main) {
  const id = checkSessionId(process.argv[2] ?? "");
  const endsWith = Number(process.argv[3]);
  await serve(id, Number.isInteger(endsWith) && endsWith > 0 ? endsWith : undefined, process.argv[4] === "--ready");
}
