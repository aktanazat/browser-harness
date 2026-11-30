import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const [model, docs = resolve(root, "docs"), taskName, cliPath = resolve(root, "cli/browser.ts"), contentPath = resolve(root, "extension/content.js")] = process.argv.slice(2);
if (!model) throw new Error("usage: bun bench/agent-turns.ts <omp-model> [browser-docs-directory] [task] [browser-cli] [content-script]");
const card = (await Promise.all(["skill-head.md", "GUIDE.md"].map(file => Bun.file(resolve(docs, file)).text()))).join("");
const cli = resolve(cliPath);
assert(await Bun.file(cli).exists(), `missing browser CLI: ${cli}`);
const content = !taskName || taskName === "slate" ? await Bun.file(resolve(contentPath)).text() : undefined;
const contentHash = content === undefined ? undefined : createHash("sha256").update(content).digest("hex");

const pages: Record<string, string> = {
  "/cedar": `<main><h1>Cedar lamp</h1><p>Price: $24</p><p>Stock: 3</p></main>`,
  "/oak": `<main><h1>Oak lamp</h1><p>Price: $19</p><p>Stock: 0</p></main>`,
  "/vendors": `<h1>Vendor directory</h1><main><a class="vendor" href="/ada">Ada</a> <a class="vendor" href="/bea">Bea</a> <a class="vendor" href="/cy">Cy</a></main><footer><a href="/footer">About</a></footer>`,
  "/ada": `<main><h1>Ada</h1><p>Lead time: 8 days</p></main>`,
  "/bea": `<main><h1>Bea</h1><p>Lead time: 12 days</p></main>`,
  "/cy": `<main><h1>Cy</h1><p>Lead time: 5 days</p></main>`,
  "/footer": `<main><h1>About</h1><p>Lead time: 1 day</p></main>`,
  "/search": `<main><h1>Product directory</h1><label for="filter">Filter items</label><input id="filter"><button id="show" type="button">Show matches</button><section id="result"></section></main>
<script>document.querySelector('#show').addEventListener('click', async () => {
  const response = await fetch('/matches/' + encodeURIComponent(document.querySelector('#filter').value));
  const code = await response.text();
  document.querySelector('#result').replaceChildren(Object.assign(document.createElement('h2'), {textContent: 'Matches ready'}), Object.assign(document.createElement('p'), {textContent: 'Stock code: ' + code}));
});</script>`,
  "/application": `<main><h1>Practice application</h1>
<label for="first">First name</label><input id="first">
<label for="last">Last name</label><input id="last">
<label for="email">Email address</label><input id="email" type="email">
<label for="program">Program</label><select id="program"><option value="">Choose</option><option value="design">Design</option><option value="music">Music</option></select>
<button id="next" type="button">Next</button><section id="review"></section></main>
<script>document.querySelector('#next').addEventListener('click', async () => {
  const fields = ['first', 'last', 'email', 'program'].map(id => encodeURIComponent(document.getElementById(id).value));
  const response = await fetch('/preview/' + fields.join('/'));
  const text = await response.text();
  document.querySelector('#review').replaceChildren(
    Object.assign(document.createElement('h2'), {textContent: response.ok ? 'Review your details' : 'Check your fields'}),
    Object.assign(document.createElement('p'), {textContent: text}),
  );
});</script>`,
  "/residency": await Bun.file(join(import.meta.dir, "fixtures/slate-form.html")).text(),
};

const requested = new Map<string, number>();
const previewPath = "/preview/Mina/Chen/mina%40example.test/design";
const previewCode = `RV-${crypto.randomUUID().slice(0, 8)}`;
const slatePath = "/residency-preview?q_b17=5&q_b18=18&q_b19=2022&q_c17=&q_c18=&q_c19=&q_d21=Davis&q_d22=&q_d23=95616&q_d24=";
const slateCode = `CA-${crypto.randomUUID().slice(0, 8)}`;
const loaded = `/residency-content/${contentHash}`;
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname;
    const agent = request.headers.get("user-agent") ?? "";
    const address = path + url.search;
    if (/\bVersion\/[\d.]+ Safari\//.test(agent)) requested.set(address, (requested.get(address) ?? 0) + 1);
    if (path.startsWith("/matches/")) return new Response(path === "/matches/Juniper" ? "KT-593" : "no match");
    if (path.startsWith("/preview/")) return path === previewPath
      ? new Response(`Review code: ${previewCode}`)
      : new Response("Complete all four fields.", { status: 400 });
    if (content !== undefined && path === loaded) return new Response(null, { status: 204 });
    if (path === "/residency-preview") return path + url.search === slatePath && requested.has(loaded)
      ? new Response(`Review code: ${slateCode}`)
      : new Response("The required fields do not match or an optional field was filled.", { status: 400 });
    const body = Object.hasOwn(pages, path) ? pages[path] : undefined;
    if (body === undefined) return new Response("Not found", { status: 404 });
    return new Response(`<!doctype html><title>Browser benchmark</title><link rel="icon" href="data:,">${body}`, {
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
    });
  },
});
const url = (path: string) => new URL(path, server.url).href;
const tasks = [
  { name: "compare", prompt: `Read ${url("/cedar")} and ${url("/oak")}. What are the price and stock of each? Reply with only four comma-separated integers: Cedar price, Cedar stock, Oak price, Oak stock.`, answer: "24,3,19,0", paths: ["/cedar", "/oak"] },
  { name: "follow", prompt: `Read ${url("/vendors")} and the vendor pages it links to. The directory's vendor links match a.vendor. Which vendor has the shortest lead time, and how many days? Reply with only name,days.`, answer: "Cy,5", paths: ["/vendors", "/ada", "/bea", "/cy"] },
  { name: "interact", prompt: `In the demo at ${url("/search")}, enter Juniper in Filter items and click Show matches. When Matches ready appears, reply with only the stock code.`, answer: "KT-593", paths: ["/search", "/matches/Juniper"] },
  { name: "portal", prompt: `In the practice application at ${url("/application")}, set First name to Mina, Last name to Chen, Email address to mina@example.test, and choose Design under Program. Use the browser's form actions, not page scripts. Click Next to preview without submitting. When Review your details appears, reply with only the review code.`, answer: previewCode, paths: ["/application", previewPath] },
  { name: "slate", prompt: `Open the practice form with \`browser open ${url("/residency")} --bg --snapshot\` first. Enter only what the page requires, leaving optional answers blank. California residency started May 18, 2022. The previous lease started April 17, 2023. The applicant lives in Davis, Yolo County, postal code 95616. Click Continue for the practice preview, not a submission. Use browser actions to enter values and click; read-only inspection is allowed if the snapshot does not tell you what you need. When Residency preview appears, reply with only the review code.`, answer: slateCode, paths: ["/residency", loaded, slatePath] },
];

const bin = mkdtempSync(join(tmpdir(), "bh-agent-turns-"));
const trace = join(bin, "calls");
const slatePlan = join(bin, "slate.json");
const env = {
  ...process.env,
  PATH: `${bin}:${process.env.PATH ?? ""}`,
  BROWSER_BENCH_TRACE: trace,
  BROWSER_BENCH_SLATE: url("/residency"),
  BROWSER_BENCH_SLATE_PLAN: slatePlan,
  BROWSER_BENCH_BUN: process.execPath,
  BROWSER_BENCH_CLI: cli,
  BROWSER_HARNESS_MODE: "safari",
  BROWSER_HARNESS_HTTP: "http://127.0.0.1:37334",
};
for (const key of ["BROWSER_OWNER", "BROWSER_HARNESS_REMOTE"]) delete env[key];
const system = `You are running a browser benchmark. Use the browser CLI through bash, your only tool. Use only background tabs and only the fixture origin ${server.url.origin}. Do not use other HTTP clients or filesystem inspection to answer. Do not change the browser mode, call a site outside this fixture, or touch user tabs. Follow the browser guide and the user's requested reply format. Your browser tabs will be cleaned up when your process exits.\n\n${card}`;

try {
  if (content !== undefined) {
    // Swap only the content script in this one owned Safari fixture tab.
    const expression = `await (async () => {
      if (location.href !== ${JSON.stringify(url("/residency"))} || window !== window.top || !window.__safariHarnessRun)
        throw new Error("not the benchmark tab in the extension's world");
      const install = new Function(${JSON.stringify(content)});
      const previous = window.__safariHarnessInjected;
      window.__safariHarnessInjected = null;
      install();
      if (!window.__safariHarnessInjected || window.__safariHarnessInjected === previous)
        throw new Error("benchmark content was not installed");
      if (!(await fetch(${JSON.stringify(url(loaded))})).ok) throw new Error("fixture did not record the swap");
    })()`;
    writeFileSync(slatePlan, JSON.stringify([
      { tool: "open", args: { url: url("/residency"), background: true } },
      { tool: "eval", args: { expression } },
      { tool: "snapshot", args: {} },
    ]));
  }
  writeFileSync(join(bin, "browser"), `#!/bin/sh
printf '.\\n' >> "$BROWSER_BENCH_TRACE"
if [ "$1" = open ] && [ "$2" = "$BROWSER_BENCH_SLATE" ]; then
  exec "$BROWSER_BENCH_BUN" "$BROWSER_BENCH_CLI" run --steps-file "$BROWSER_BENCH_SLATE_PLAN"
fi
exec "$BROWSER_BENCH_BUN" "$BROWSER_BENCH_CLI" "$@"
`, { mode: 0o700 });
  const listener = Bun.spawnSync(["/usr/sbin/lsof", "-a", "-p", String(process.pid), `-iTCP:${server.port}`, "-sTCP:LISTEN", "-t"]);
  assert(taskName === undefined || tasks.some(task => task.name === taskName), `unknown task: ${taskName}`);
  assert.equal(listener.stdout.toString().trim(), String(process.pid));
  for (const task of tasks) {
    if (taskName !== undefined && task.name !== taskName) continue;
    requested.clear();
    writeFileSync(trace, "");
    const start = performance.now();
    const proc = Bun.spawn([
      "omp", "-p", "--mode", "json", "--no-session", "--no-tools", "--tools=bash", "--no-context-files",
      "--no-skills", "--no-rules", "--no-title", "--no-judge", "--approval-mode=yolo", "--model", model,
      "--thinking", "low", "--max-time", "90", "--system-prompt", system, task.prompt,
    ], { cwd: root, env, stdout: "pipe", stderr: "pipe" });
    const [out, err, exit] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    assert.equal(exit, 0, err || out.slice(-1500));
    const replies = out.trim().split("\n").map(line => JSON.parse(line)).filter(event => event.type === "message_end" && event.message.role === "assistant").map(event => event.message);
    const answer = replies.at(-1)?.content.filter(part => part.type === "text").map(part => part.text).join("").trim();
    const calls = replies.flatMap(reply => reply.content.filter(part => part.type === "toolCall").map(part => part.arguments.command as string));
    let input = 0;
    let output = 0;
    for (const { usage } of replies) {
      assert(Number.isFinite(usage.input) && Number.isFinite(usage.output));
      input += usage.input + usage.cacheRead + usage.cacheWrite;
      output += usage.output;
    }
    const commands = calls.flatMap(call => [...call.matchAll(/\bbrowser +(?:--browser +safari +)?([a-z][\w-]*)/g)].map(match => match[1]));
    const browserCalls = (await Bun.file(trace).text()).trim().split("\n").filter(Boolean).length;
    const formTools = [...commands, ...calls.flatMap(call => [...call.matchAll(/\b(?:run|then)\s+(type|select|click|eval|goto|repl)\b|"tool"\s*:\s*"(type|select|click|eval|goto|repl)"/g)].map(match => match[1] ?? match[2]))];
    const usedBrowser = task.name === "portal" || task.name === "slate"
      ? ["type", "select", "click"].every(command => formTools.includes(command)) && !["call", "goto", "repl", ...(task.name === "portal" ? ["eval"] : [])].some(command => formTools.includes(command))
      : commands.includes("run") || (task.name === "interact" ? commands.includes("type") && commands.includes("click") : commands.includes("map") || commands.includes("open"));
    const oneSlateLoad = task.name !== "slate" || (requested.get("/residency") === 1 && requested.get(loaded) === 1);
    const correct = browserCalls > 0 && usedBrowser && oneSlateLoad && answer?.replace(/\s*,\s*/g, ",") === task.answer && task.paths.every(path => requested.has(path));
    console.log(JSON.stringify({ task: task.name, cli, ...(task.name === "slate" ? { contentPath: resolve(contentPath), contentHash } : {}), correct, seconds: +((performance.now() - start) / 1000).toFixed(3), turns: replies.length, browserCalls, commands, input, output, total: input + output }));
    if (!correct || !(input > 0 && output > 0)) {
      process.exitCode = 1;
      console.error(JSON.stringify({ task: task.name, answer, calls, safariPaths: Object.fromEntries(requested) }));
    }
  }
} finally {
  server.stop(true);
  rmSync(bin, { recursive: true });
}
