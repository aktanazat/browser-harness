import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

let flock: Promise<(fd: number, operation: number) => number> | undefined;

function platformFlock() {
  return flock ??= import("bun:ffi").then(({ dlopen, FFIType }) => dlopen("/usr/lib/libSystem.B.dylib", {
    flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  }).symbols.flock);
}

export async function tryLock(fd: number): Promise<boolean> {
  return (await platformFlock())(fd, 6) === 0;
}

// Hold the directory inode so aliases and different processes share one lock.
// The transaction makes synchronous filesystem calls only.
export async function withLockedDirectory<T>(dir: string, transaction: () => T): Promise<T> {
  const lock = await platformFlock();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const fd = openSync(dir, "r");
  try {
    if (lock(fd, 2) !== 0) throw new Error(`could not lock ${dir} for an update`);
    return transaction();
  } finally {
    closeSync(fd);
  }
}

// The lock must cover an asynchronous browser acknowledgement. Block in a
// child so neither another request nor the acknowledgement waits on our JS.
export async function withAsyncFileLock<T>(path: string, transaction: () => Promise<T>): Promise<T> {
  const child = Bun.spawn([process.execPath, import.meta.path, path], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  const ready = child.stdout.getReader();
  try {
    const signal = await ready.read();
    if (signal.done || signal.value[0] !== 1) throw new Error("could not lock the browser cookie store");
    return await transaction();
  } finally {
    ready.releaseLock();
    child.stdin.end();
    await child.exited;
  }
}

if (import.meta.main) {
  const path = process.argv[2];
  if (!path) process.exit(2);
  const lock = await platformFlock();
  const fd = openSync(path, "a", 0o600);
  try {
    if (lock(fd, 2) !== 0) process.exitCode = 1;
    else {
      writeFileSync(1, Buffer.of(1));
      await Bun.stdin.text();
    }
  } finally { closeSync(fd); }
}

export function replacePrivateText(path: string, text: string): void {
  const temporary = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(temporary, "wx", 0o600);
  try {
    try { writeFileSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temporary, path);
    const parent = openSync(dirname(path), "r");
    try { fsyncSync(parent); } finally { closeSync(parent); }
  } catch (error) {
    try { unlinkSync(temporary); } catch {}
    throw error;
  }
}
