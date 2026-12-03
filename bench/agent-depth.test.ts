import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A stand-in for omp that reads the fixture itself: the first results page
// alone, or every page a finding sits on.
const MODEL = `
  const origin = new URL(/https?:\\/\\/\\S+/.exec(process.argv.at(-1))[0]).origin;
  const get = async (path) => (await fetch(origin + path)).text();
  const seen = [];
  if (process.env.DEPTH_READS === "first page") seen.push(await get("/search?q=Halden"));
  else {
    for (const q of ["Halden", "Haldy"]) {
      for (let path = "/search?q=" + q; path;) {
        const listing = await get(path);
        seen.push(listing);
        for (const [, thread] of listing.matchAll(/class="thread" href="([^"]+)"/g)) seen.push(await get(thread), await get(thread + "/replies"));
        path = /rel="next" href="([^"]+)"/.exec(listing)?.[1].replaceAll("&amp;", "&");
      }
    }
    seen.push(await get("/latest"));
    for (let offset = 20; offset < 200; offset += 20) seen.push(await get("/latest/more?offset=" + offset));
  }
  console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 }, content: [
    { type: "toolCall", arguments: { command: "browser map" } }, { type: "text", text: seen.join("\\n") },
  ] } }));
`;

const ALL = ["recall", "firmware", "crack", "counterfeit", "warranty", "lawsuit", "discontinued", "mold"];

test.each([
  ["first page", { reached: ["recall"], reported: ["recall"], threadsRead: 0, repliesOpened: 0, feedRead: 0 }],
  ["every page", { reached: ALL, reported: ALL, threadsRead: 110, repliesOpened: 110, feedRead: 200 }],
] as const)("a read of the %s scores what it reached and reported", async (reads, scored) => {
  const scratch = mkdtempSync(join(tmpdir(), "bh-agent-depth-proof-"));
  try {
    writeFileSync(join(scratch, "model.ts"), MODEL);
    writeFileSync(join(scratch, "omp"), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(scratch, "model.ts"))} "$@"\n`, { mode: 0o700 });
    const run = Bun.spawn([process.execPath, join(import.meta.dir, "agent-depth.ts"), "fixture-model"], {
      env: { ...process.env, DEPTH_READS: reads, PATH: `${scratch}:${process.env.PATH}` }, stdout: "pipe", stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([run.exited, new Response(run.stdout).text(), new Response(run.stderr).text()]);
    expect({ code, result: stdout && JSON.parse(stdout), error: stderr }).toMatchObject({ code: 0, result: { ...scored, of: 8, threads: 110, feed: 200, turns: 1, browserCalls: 1 } });
  } finally {
    rmSync(scratch, { force: true, recursive: true });
  }
});
