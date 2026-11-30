import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("search tabs preserve their ownership, results, and pacing in an isolated daemon", async () => {
  const home = await mkdtemp(join(tmpdir(), "search-tabs-"));
  try {
    const child = Bun.spawn([process.execPath, "test", "./search-tabs.fixture.ts"], {
      cwd: import.meta.dir, env: { ...process.env, HOME: home, TMPDIR: home },
      stdout: "pipe", stderr: "pipe", timeout: 4000,
    });
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect({ code, ...(code !== 0 ? { stdout, stderr } : {}) }).toEqual({ code: 0 });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
