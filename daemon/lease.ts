// Owner leases.
//
//   bun daemon/lease.ts <key>   serve the lease (callers start this)

import { spawn } from "node:child_process";
import { closeSync, openSync, statSync, unlinkSync } from "node:fs";
import { chmod, mkdir, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { HarnessError } from "./failures.ts";
import { remoteLease } from "./host.ts";
import { alive } from "./owner.ts";

const LEASE_DIR = join(homedir(), ".local/share/browser-harness/owners");
// As long as a named REPL session lasts unused (repl-host.ts).
const IDLE_MS = 30 * 60_000;
// A caller asks again after this long, which keeps a lease a long-lived
// caller (an MCP server) still uses from ending.
const ASK_AGAIN_MS = 60_000;

const leaseKey = /^[A-Za-z0-9_-]{1,40}$/;
// The key this process's calls name, if any. A unix socket path must fit
// in 104 bytes, so keys stay short and plain, as REPL session names do.
export function ownerKey(): string | undefined {
  const key = process.env.BROWSER_OWNER;
  if (!key) return undefined;
  if (!leaseKey.test(key)) throw new HarnessError("invalid_argument", `BROWSER_OWNER (--owner) uses letters, digits, - and _ (at most 40): ${JSON.stringify(key)}`);
  return key;
}

const socketOf = (key: string) => join(LEASE_DIR, `${key}.sock`);
export const leasePath = (key: unknown): string | undefined => typeof key === "string" && leaseKey.test(key) ? socketOf(key) : undefined;

// The running lease's pid, which this call renews, or undefined.
async function ask(key: string, route: "/hold" | "/end"): Promise<number | undefined> {
  try {
    const said: unknown = await (await fetch(`http://lease${route}`, { method: "POST", unix: socketOf(key) })).json();
    return said && typeof said === "object" && "pid" in said && typeof said.pid === "number" ? said.pid : undefined;
  } catch {
    return undefined;
  }
}

async function start(key: string): Promise<number> {
  await mkdir(LEASE_DIR, { recursive: true });
  await chmod(LEASE_DIR, 0o700);
  const child = spawn(process.execPath, [import.meta.path, key], { detached: true, stdio: "ignore" });
  child.unref();
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const pid = await ask(key, "/hold");
    if (pid !== undefined) return pid;
    if (child.exitCode !== null && child.exitCode !== 0) break;
    await Bun.sleep(50);
  }
  throw new HarnessError("unavailable", `the lease for BROWSER_OWNER=${key} did not start`, { effect: "none", retryable: true });
}

const held = new Map<string, { pid: number; at: number }>();

// The lease key names, started if none runs, and renewed.
export async function holdLease(key: string): Promise<number> {
  const known = held.get(key);
  const remote = process.env.BROWSER_HARNESS_REMOTE;
  if (known && Date.now() - known.at < ASK_AGAIN_MS && (remote || alive(known.pid))) return known.pid;
  const pid = remote ? await remoteLease(remote, key) : ((await ask(key, "/hold")) ?? (await start(key)));
  if (pid === undefined) throw new HarnessError("unavailable", `the lease for BROWSER_OWNER=${key} did not start on ${remote}`, { effect: "none", retryable: true });
  held.set(key, { pid, at: Date.now() });
  return pid;
}

// Ends the lease key names; its tabs close as an exited agent's do. The
// pid it had, or undefined when none ran.
export async function endLease(key: string): Promise<number | undefined> {
  held.delete(key);
  const remote = process.env.BROWSER_HARNESS_REMOTE;
  return remote ? remoteLease(remote, key, true) : ask(key, "/end");
}

// Whether the file at path is still the socket this process made (ino):
// another lease may have made a new one there since.
function ours(path: string, ino: number): boolean {
  try {
    return statSync(path).ino === ino;
  } catch {
    return false;
  }
}

// One start at a time per key holds key.lock.
const LOCK_STALE_MS = 10_000;

async function locked<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const lock = join(LEASE_DIR, `${key}.lock`);
  const deadline = Date.now() + LOCK_STALE_MS;
  for (;;) {
    try {
      closeSync(openSync(lock, "wx"));
      break;
    } catch (e) {
      if (!(e instanceof Error && "code" in e && e.code === "EEXIST")) throw e;
      let age = 0;
      try { age = Date.now() - statSync(lock).mtimeMs; } catch { continue; }
      if (age <= LOCK_STALE_MS && Date.now() <= deadline) await Bun.sleep(20);
      else try { unlinkSync(lock); } catch { /* another start took it */ }
    }
  }
  try {
    return await fn();
  } finally {
    try { unlinkSync(lock); } catch { /* a stale-lock sweep took it */ }
  }
}

async function serve(key: string): Promise<void> {
  const sock = socketOf(key);
  let idle: Timer | undefined;
  let ino = -1;
  const end = async () => {
    if (ours(sock, ino)) await unlink(sock).catch(() => {});
    process.exit(0);
  };
  const renew = () => {
    clearTimeout(idle);
    idle = setTimeout(() => void end(), IDLE_MS);
  };
  const started = await locked(key, async () => {
    // a socket that answers is another lease's; one that does not is left
    // by a lease that died
    if ((await ask(key, "/hold")) !== undefined) return false;
    await unlink(sock).catch(() => {});
    Bun.serve({
      unix: sock,
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/end") {
          setTimeout(() => void end(), 0);
          return Response.json({ pid: process.pid });
        }
        if (path === "/hold") {
          renew();
          return Response.json({ pid: process.pid });
        }
        return new Response("not found", { status: 404 });
      },
    });
    ino = statSync(sock).ino;
    return true;
  });
  if (!started) process.exit(0);
  renew();
}

if (import.meta.main) {
  const key = process.argv[2];
  if (!key || !/^[A-Za-z0-9_-]{1,40}$/.test(key)) process.exit(2);
  await serve(key);
}
