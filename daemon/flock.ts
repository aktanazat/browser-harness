import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, renameSync, unlinkSync, writeFileSync } from "node:fs";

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

export function replacePrivateText(path: string, text: string): void {
  const temporary = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(temporary, "wx", 0o600);
  try {
    try { writeFileSync(fd, text); } finally { closeSync(fd); }
    renameSync(temporary, path);
  } catch (error) {
    try { unlinkSync(temporary); } catch {}
    throw error;
  }
}
