// omp loads the daemon's modules into its own compiled Bun binary, so process.execPath is not bun there.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "flock-test-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

// The host holds the lock on another descriptor, so withAsyncFileLock must wait through its child process.
const host = `
import { closeSync, openSync } from "node:fs";
if (process.argv.length === 2) {
  // Loaded from disk at run time, as omp loads it, so import.meta.path is the real file.
  const { tryLock, withAsyncFileLock } = await import(process.env.FLOCK!);
  const held = openSync(process.env.LOCK!, "a", 0o600);
  if (!(await tryLock(held))) throw new Error("test lock already held");
  const waiting = withAsyncFileLock(process.env.LOCK!, async () => "locked");
  const turn = Promise.withResolvers<void>();
  setImmediate(turn.resolve);
  await turn.promise;
  closeSync(held);
  try { console.log(await waiting); } catch (e) { console.log(\`failed: \${(e as Error).message}\`); }
}
`;

test("withAsyncFileLock in a compiled Bun app waits for a held lock and takes it", () => {
  writeFileSync(join(dir, "host.ts"), host);
  const build = Bun.spawnSync([process.execPath, "build", "--compile", join(dir, "host.ts"), "--outfile", join(dir, "host")], { cwd: dir, stdout: "pipe", stderr: "pipe" });
  expect(build.exitCode).toBe(0);
  const env = { ...process.env, FLOCK: join(import.meta.dir, "flock.ts"), LOCK: join(dir, "test.lock") };
  delete env.BUN_BE_BUN;
  const run = Bun.spawnSync([join(dir, "host")], { env, stdout: "pipe", stderr: "pipe", timeout: 20_000 });
  expect(run.stdout.toString().trim()).toBe("locked");
});
