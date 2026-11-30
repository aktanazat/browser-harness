import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test.each(["reported only", "admitted", "follow"] as const)("the benchmark scores the %s answer path correctly", async (mode) => {
  const scratch = mkdtempSync(join(tmpdir(), "bh-agent-turn-proof-"));
  let origin: string | undefined;
  const daemon = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname === "/fixture" && request.method === "PUT") {
        const base = new URL(await request.text());
        if (base.protocol !== "http:" || base.hostname !== "127.0.0.1" || !base.port) throw Error("Expected the fixture address");
        origin = base.origin;
        return new Response(null, { status: 204 });
      }
      const { tool, args: { urls, what, follow } } = await request.json();
      if (new URL(request.url).pathname !== "/rpc" || tool !== "map" || what !== "extract"
        || !origin || urls.some((url: string) => new URL(url).origin !== origin)) throw Error("Unexpected fixture action");
      const headers = { "user-agent": "Synthetic fixture Version/19.0 Safari/605.1.15" };
      const page = async (url: string) => ({
        ok: true, url, value: { text: await fetch(url, { headers }).then(r => r.text()) },
      });
      const pages = await Promise.all((urls as string[]).map(page));
      if (follow) {
        if (follow.match !== "a.vendor" || urls.length !== 1) throw Error("Unexpected fixture follow");
        const [listing] = pages;
        const links = [...listing.value.text.matchAll(/<a class="vendor" href="([^"]+)"/g)];
        return Response.json({ ok: true, value: { pages: [{
          ...listing, items: await Promise.all(links.map(([, path]) => page(new URL(path, listing.url).href))),
        }] } });
      }
      return Response.json({ ok: true, value: { pages } });
    },
  });
  try {
    const model = join(scratch, "fixture-model.ts");
    const cli = join(scratch, "fixture-cli.ts");
    writeFileSync(cli, `
      if (process.argv.slice(2, 4).join(" ") !== "--browser webkit" || process.env.BROWSER_HARNESS_MODE === "safari")
        throw Error("Benchmark must choose Harness Browser, not Safari");
      const base = new URL(process.env.BROWSER_BENCH_ORIGIN);
      await fetch(${JSON.stringify(new URL("/fixture", daemon.url).href)}, { method: "PUT", body: base.origin });
      process.env.BROWSER_HARNESS_HTTP = ${JSON.stringify(daemon.url.origin)};
      await import(${JSON.stringify(join(import.meta.dir, "..", "cli", "browser.ts"))});
    `);
    writeFileSync(model, `
      import { appendFileSync } from "node:fs";
      const origin = new URL(process.env.BROWSER_BENCH_ORIGIN).origin;
      const mode = ${JSON.stringify(mode)};
      const urls = (mode === "follow" ? ["/vendors"] : ["/cedar", "/oak"]).map(path => origin + path);
      const values = text => [...text.matchAll(/(?:Price: \\$|Stock: )(\\d+)/g)].map(match => match[1]);
      let answer;
      if (mode !== "reported only") {
        const extension = process.argv[process.argv.indexOf("--extension") + 1];
        const { default: register } = await import(extension);
        const schema = new Proxy(() => schema, { get: () => schema });
        let tool;
        let block;
        register({ zod: schema, registerTool: value => { tool = value; }, on: (_event, handler) => { block = handler; } });
        if (!block({ toolName: "bash" })?.block) throw Error("shell was admitted");
        const foreign = await tool.execute("bad", { steps: [{ tool: "map", urls: [origin + "/footer"] }] });
        if (!foreign.isError) throw Error("foreign fixture page was admitted");
        const result = await tool.execute("verified", { steps: [{ tool: "map", urls, ...(mode === "follow" && { follow: { match: "a.vendor" } }) }] });
        if (result.isError) throw Error(result.content[0].text);
        const { done } = JSON.parse(result.content[0].text);
        const pages = done[0].value.pages;
        if (mode === "follow") {
          const [winner] = pages[0].items.map(({ value }) => {
            const [,name,days] = value.text.match(/<h1>([^<]+)<\\/h1>.*Lead time: (\\d+)/);
            return [name, Number(days)];
          }).sort((a, b) => a[1] - b[1]);
          answer = winner.join(",");
        } else answer = pages.flatMap(({ value }) => values(value.text)).join(",");
      } else {
        const headers = {"user-agent": "Synthetic fixture Version/19.0 Safari/605.1.15"};
        answer = (await Promise.all(urls.map(url => fetch(url, {headers}).then(r => r.text())))).flatMap(values).join(",");
        if (process.argv.includes("--tools=bash")) appendFileSync(process.env.BROWSER_BENCH_TRACE, ".\\n");
      }
      console.log(JSON.stringify({type: "message_end", message: {role: "assistant", usage: {input: 10, output: 5, cacheRead: 0, cacheWrite: 0}, content: [
        {type: "toolCall", arguments: {command: "browser map"}}, {type: "text", text: answer},
      ]}}));
    `);
    writeFileSync(join(scratch, "omp"), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(model)} "$@"\n`, { mode: 0o700 });
    const task = mode === "follow" ? "follow" : "compare";
    const run = Bun.spawn([process.execPath, join(import.meta.dir, "agent-turns.ts"), "fixture-model", join(import.meta.dir, "..", "docs"), task, cli], {
      env: { ...process.env, HOME: scratch, TMPDIR: scratch, PATH: `${scratch}:${process.env.PATH}` }, stdout: "pipe", stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([run.exited, new Response(run.stdout).text(), new Response(run.stderr).text()]);
    expect({ code, result: stdout && JSON.parse(stdout), error: stderr }).toMatchObject(mode === "reported only"
      ? { code: 1, result: { task, correct: false, browserCalls: 0 } }
      : { code: 0, result: { task, correct: true, browserCalls: 1, commands: ["map"] } });
  } finally {
    daemon.stop(true);
    rmSync(scratch, { force: true, recursive: true });
  }
});
