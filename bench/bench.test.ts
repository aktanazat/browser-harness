import { expect, test } from "bun:test";
import { join } from "node:path";
import { runner } from "./bench.ts";

test.skipIf(!runner)("the benchmark reuses its process without sharing browser storage between rows", async () => {
  const fixture = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    return new Response("<title>Row isolation</title>", { headers: { "content-type": "text/html" } });
  } });
  try {
    const load = { load: fixture.url.href };
    const read = { pageEval: "localStorage.getItem('fixture')" };
    const first = [load, { pageEval: "localStorage.setItem('fixture', 'only in this row')" }, read,
      { pageEval: "new Promise(() => {})", timeout: 100 }];
    const second = [load, read];
    const input = [first, second].map((row) => JSON.stringify(row.map((item) => JSON.stringify(item)))).join("\n") + "\n";
    const proc = Bun.spawn([runner, join(import.meta.dir, "../extension"), "--rows"], { stdin: new Blob([input]), stdout: "pipe", stderr: "pipe" });
    const [code, output, error] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    expect(code, error).toBe(0);
    expect(output.trim().split("\n").map((line) => JSON.parse(line))).toMatchObject([
      { url: fixture.url.href }, { value: null }, { value: "only in this row" },
      { error: "bench: the page's script did not answer within 100 ms" },
      { url: fixture.url.href }, { value: null },
    ]);
  } finally {
    fixture.stop(true);
  }
});
