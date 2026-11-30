import { expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";

// Safari's own paths (scripts/test-mode.ts): each *.safari.ts file runs in
// a Bun process of its own, in Safari mode, as the rest of the suite runs
// in Harness Browser's.
const ROOT = join(import.meta.dir, "..");
const SPECS = ["daemon", "cli"].flatMap((dir) => readdirSync(join(ROOT, dir)).filter((f) => f.endsWith(".safari.ts")).map((f) => `./${dir}/${f}`));

test.each(SPECS)("%s passes in Safari's mode", async (spec) => {
  const run = Bun.spawn([process.execPath, "test", spec], { cwd: ROOT, env: { ...process.env, BROWSER_HARNESS_MODE: "safari" }, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
  const report = `${out}\n${err}`;
  expect({ code, failed: report.split("\n").filter((line) => line.startsWith("(fail)")), ran: /\bRan [1-9]\d* tests?\b/.test(report) }).toEqual({ code: 0, failed: [], ran: true });
}, 600_000);
