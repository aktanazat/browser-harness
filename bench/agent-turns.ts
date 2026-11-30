import { strict as assert } from "node:assert";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const [model, docs = resolve(root, "docs")] = process.argv.slice(2);
if (!model) throw new Error("usage: bun bench/agent-turns.ts <omp-model> [browser-docs-directory]");
const card = (await Promise.all(["skill-head.md", "GUIDE.md"].map(file => Bun.file(resolve(docs, file)).text()))).join("");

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
};

const requested = new Set<string>();
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    const path = new URL(request.url).pathname;
    const agent = request.headers.get("user-agent") ?? "";
    if (/\bVersion\/[\d.]+ Safari\//.test(agent)) requested.add(path);
    if (path.startsWith("/matches/")) return new Response(path === "/matches/Juniper" ? "KT-593" : "no match");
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
];

const env = { ...process.env, BROWSER_HARNESS_MODE: "safari", BROWSER_HARNESS_HTTP: "http://127.0.0.1:37334" };
for (const key of ["BROWSER_OWNER", "BROWSER_HARNESS_REMOTE"]) delete env[key];
const system = `You are running a browser benchmark. Use the browser CLI through bash, your only tool. Use only background tabs and only the fixture origin ${server.url.origin}. Do not use other HTTP clients or filesystem inspection to answer. Do not change the browser mode, call a site outside this fixture, or touch user tabs. Follow the browser guide and the user's requested reply format. Your browser tabs will be cleaned up when your process exits.\n\n${card}`;

try {
  const listener = Bun.spawnSync(["/usr/sbin/lsof", "-a", "-p", String(process.pid), `-iTCP:${server.port}`, "-sTCP:LISTEN", "-t"]);
  assert.equal(listener.stdout.toString().trim(), String(process.pid));
  for (const task of tasks) {
    requested.clear();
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
    const usedBrowser = task.name === "interact"
      ? commands.includes("run") || (commands.includes("type") && commands.includes("click"))
      : commands.includes("map") || commands.includes("open") || commands.includes("run");
    const correct = usedBrowser && answer?.replace(/\s*,\s*/g, ",") === task.answer && task.paths.every(path => requested.has(path));
    console.log(JSON.stringify({ task: task.name, correct, seconds: +((performance.now() - start) / 1000).toFixed(3), turns: replies.length, commands, input, output, total: input + output }));
    if (!correct || !(input > 0 && output > 0)) {
      process.exitCode = 1;
      console.error(JSON.stringify({ task: task.name, answer, calls, safariPaths: [...requested] }));
    }
  }
} finally {
  server.stop(true);
}
