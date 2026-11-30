import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("an unknown research load scenario fails without starting background work", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "bh-research-load-"));
  try {
    writeFileSync(join(scratch, "sleep"), "#!/bin/sh\nprintf '%s\\n' 'unexpected placeholder started' >&2\n", { mode: 0o700 });
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "research-load.ts"), "unrecognized"], {
      env: { ...process.env, HOME: scratch, TMPDIR: scratch, PATH: `${scratch}:${process.env.PATH}` }, stdout: "pipe", stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    expect({ code, stdout, stderr }).toEqual({ code: 1, stdout: "", stderr: "Unknown research load scenario: unrecognized. Choose overload, slow, stall, longstall, or all.\n" });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
