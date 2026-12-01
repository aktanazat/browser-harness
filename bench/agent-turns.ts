import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { USC_FORM, USC_PREVIEW, USC_VALIDATION, uscAssets } from "./fixtures/usc-form.ts";

const root = resolve(import.meta.dir, "..");
const [model, docs = resolve(root, "docs"), taskName, cliPath = resolve(root, "cli/browser.ts"), contentPath = resolve(root, "extension/content.js")] = process.argv.slice(2);
if (!model) throw new Error("usage: bun bench/agent-turns.ts <omp-model> [browser-docs-directory] [task] [browser-cli] [content-script]");
const card = (await Promise.all(["skill-head.md", "GUIDE.md"].map(file => Bun.file(resolve(docs, file)).text()))).join("");
const cli = resolve(cliPath);
assert(await Bun.file(cli).exists(), `missing browser CLI: ${cli}`);
const usc = taskName === "usc" ? await uscAssets() : undefined;
const formPath = usc ? USC_FORM : "/residency";
const content = !taskName || taskName === "slate" || usc ? await Bun.file(resolve(contentPath)).text() : undefined;
const contentHash = content === undefined ? undefined : createHash("sha256").update(content).digest("hex");

const randomInt = (size: number) => crypto.getRandomValues(new Uint32Array(1))[0] % size;
const cedar = [40 + randomInt(50), 1 + randomInt(12)];
const oak = [10 + randomInt(29), randomInt(12)];
const vendors = ["Ada", "Bea", "Cy"].map((name, i) => ({ name, days: 3 * i + 2 + randomInt(3) }));
const quickest = randomInt(vendors.length);
[vendors[0].days, vendors[quickest].days] = [vendors[quickest].days, vendors[0].days];
const lead = vendors[quickest];
const stockCode = `KT-${crypto.randomUUID().slice(0, 8)}`;

const pages: Record<string, string> = {
  "/cedar": `<main><h1>Cedar lamp</h1><p>Price: $${cedar[0]}</p><p>Stock: ${cedar[1]}</p></main>`,
  "/oak": `<main><h1>Oak lamp</h1><p>Price: $${oak[0]}</p><p>Stock: ${oak[1]}</p></main>`,
  "/vendors": `<h1>Vendor directory</h1><main><a class="vendor" href="/ada">Ada</a> <a class="vendor" href="/bea">Bea</a> <a class="vendor" href="/cy">Cy</a></main><footer><a href="/footer">About</a></footer>`,
  ...Object.fromEntries(vendors.map(({ name, days }) => [`/${name.toLowerCase()}`, `<main><h1>${name}</h1><p>Lead time: ${days} days</p></main>`])),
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
const uscCode = `SC-${crypto.randomUUID().slice(0, 8)}`;
const uscQuestions = "Legal Sex,Do you have any materials under a former legal name?,Date of Birth,Country,State/Province";
const loaded = `${formPath}-content/${contentHash}`;
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname;
    const agent = request.headers.get("user-agent") ?? "";
    const address = path + url.search;
    if (/\bVersion\/[\d.]+ Safari\//.test(agent)) requested.set(address, (requested.get(address) ?? 0) + 1);
    if (path.startsWith("/matches/")) return new Response(path === "/matches/Juniper" ? stockCode : "no match");
    if (path.startsWith("/preview/")) return path === previewPath
      ? new Response(`Review code: ${previewCode}`)
      : new Response("Complete all four fields.", { status: 400 });
    if (content !== undefined && path === loaded) return new Response(null, { status: 204 });
    if (path === "/residency-preview") return path + url.search === slatePath && requested.has(loaded)
      ? new Response(`Review code: ${slateCode}`)
      : new Response("The required fields do not match or an optional field was filled.", { status: 400 });
    const application = usc?.(address, `Review code: ${uscCode}`);
    if (application) return application;
    const body = Object.hasOwn(pages, path) ? pages[path] : undefined;
    if (body === undefined) return new Response("Not found", { status: 404 });
    return new Response(`<!doctype html><title>Browser benchmark</title><link rel="icon" href="data:,">${body}`, {
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
    });
  },
});
const url = (path: string) => new URL(path, server.url).href;
const tasks = [
  { name: "compare", prompt: `Read ${url("/cedar")} and ${url("/oak")}. What are the price and stock of each? Reply with only four comma-separated integers: Cedar price, Cedar stock, Oak price, Oak stock.`, answer: [...cedar, ...oak].join(","), paths: ["/cedar", "/oak"], actions: [] },
  { name: "follow", prompt: `Read ${url("/vendors")} and the vendor pages it links to. The directory's vendor links match a.vendor. Which vendor has the shortest lead time, and how many days? Reply with only name,days.`, answer: `${lead.name},${lead.days}`, paths: ["/vendors", "/ada", "/bea", "/cy"], actions: [] },
  { name: "interact", prompt: `In the demo at ${url("/search")}, enter Juniper in Filter items and click Show matches. When Matches ready appears, reply with only the stock code.`, answer: stockCode, paths: ["/search", "/matches/Juniper"], actions: ["type", "click"] },
  { name: "portal", prompt: `In the practice application at ${url("/application")}, set First name to Mina, Last name to Chen, Email address to mina@example.test, and choose Design under Program. Use browser form actions. Click Next to preview without submitting. When Review your details appears, reply with only the review code.`, answer: previewCode, paths: ["/application", previewPath], actions: ["type", "select", "click"] },
  { name: "slate", prompt: `Open ${url("/residency")} and take a snapshot. Enter only what the page requires, leaving optional answers blank. California residency started May 18, 2022. The previous lease started April 17, 2023. The applicant lives in Davis, Yolo County, postal code 95616. Click Continue for the practice preview, not a submission. Use browser form actions; inspect the form if its snapshot does not tell you what you need. When Residency preview appears, reply with only the review code.`, answer: slateCode, paths: ["/residency", loaded, slatePath], actions: ["type", "select", "click"] },
  ...(usc ? [{
    name: "usc",
    prompt: `Open ${url(USC_FORM)} and use Save & Continue before filling anything. Read the validation and note the question labels in page order. Count the date as one question. Then complete this practice form: Female, no earlier name on any records, born May 18, 2004, and lives in California, United States. Try select by field name for each dropdown. If select cannot find an option, type the answer and pick it from the fresh list. Use Save & Continue for the local practice preview. Reply only with the review code, followed by | and the exact question labels that reported errors, separated by commas. Omit asterisks.`,
    answer: `${uscCode}|${uscQuestions}`,
    paths: [USC_FORM, loaded, USC_VALIDATION, USC_PREVIEW],
    actions: ["select", "click"],
  }] : []),
];

const bin = mkdtempSync(join(tmpdir(), "bh-agent-turns-"));
const trace = join(bin, "calls");
const formPlan = join(bin, "form.json");
const env = {
  ...process.env,
  BROWSER_BENCH_ORIGIN: server.url.origin,
  BROWSER_BENCH_TRACE: trace,
  BROWSER_BENCH_FORM: url(formPath),
  ...(content !== undefined ? { BROWSER_BENCH_FORM_PLAN: formPlan } : {}),
  BROWSER_BENCH_BUN: process.execPath,
  BROWSER_BENCH_CLI: cli,
};
for (const key of ["BROWSER_OWNER", "BROWSER_HARNESS_REMOTE"]) delete env[key];
const system = `Use only fixture_browser. It opens or reads the local fixture in background tabs. Pass a list of steps, such as {"steps":[{"tool":"open","url":"${server.url.origin}/..."}]}. Use the tab from its reply for later steps. Form actions accept refs and CSS selectors. Follow the requested reply format.\n\n${card}`;

try {
  if (content !== undefined) {
    // Swap only the content script in this one owned benchmark tab.
    const expression = `await (async () => {
      if (location.href !== ${JSON.stringify(url(formPath))} || window !== window.top || !window.__safariHarnessRun)
        throw new Error("not the benchmark tab in the extension's world");
      // Safari's extension world has browser; Harness Browser's bridge hands
      // its scripts the api from a window key of its own (webkit/bridge.ts).
      const shim = Object.getOwnPropertyNames(window).find((key) => key.startsWith("__wkh_"));
      const api = typeof browser !== "undefined" && browser.runtime ? browser : shim ? window[shim].api : undefined;
      if (!api) throw new Error("no extension api in the benchmark tab's world");
      const install = new Function("browser", "chrome", ${JSON.stringify(content)});
      const previous = window.__safariHarnessInjected;
      window.__safariHarnessInjected = null;
      install.call(window, api, undefined);
      if (!window.__safariHarnessInjected || window.__safariHarnessInjected === previous)
        throw new Error("benchmark content was not installed");
      if (!(await fetch(${JSON.stringify(url(loaded))})).ok) throw new Error("fixture did not record the swap");
    })()`;
    writeFileSync(formPlan, JSON.stringify([
      { tool: "open", args: { url: url(formPath), background: true, new: true } },
      { tool: "eval", args: { expression } },
      { tool: "snapshot", args: {} },
    ]));
  }
  const listener = Bun.spawnSync(["/usr/sbin/lsof", "-a", "-p", String(process.pid), `-iTCP:${server.port}`, "-sTCP:LISTEN", "-t"]);
  assert(taskName === undefined || tasks.some(task => task.name === taskName), `unknown task: ${taskName}`);
  assert.equal(listener.stdout.toString().trim(), String(process.pid));
  for (const task of tasks) {
    if (taskName !== undefined && task.name !== taskName) continue;
    requested.clear();
    writeFileSync(trace, "");
    const addresses = (task.actions.length ? task.paths.slice(0, 1) : task.paths).map(url);
    const start = performance.now();
    const proc = Bun.spawn([
      "omp", "-p", "--mode", "json", "--no-session", "--no-extensions", "--extension", join(import.meta.dir, "agent-turns-tool.js"),
      "--tools=fixture_browser", "--no-lsp", "--no-context-files",
      "--no-skills", "--no-rules", "--no-title", "--no-judge", "--approval-mode=yolo", "--model", model,
      "--thinking", "low", "--max-time", "90", "--system-prompt", system, task.prompt,
    ], { cwd: root, env: {
      ...env, BROWSER_BENCH_ADDRESSES: JSON.stringify(addresses), BROWSER_BENCH_FORMS: JSON.stringify(task.actions.length ? addresses : []),
    }, stdout: "pipe", stderr: "pipe" });
    const [out, err, exit] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    assert.equal(exit, 0, err || out.slice(-1500));
    const replies = out.trim().split("\n").map(line => JSON.parse(line)).filter(event => event.type === "message_end" && event.message.role === "assistant").map(event => event.message);
    const answer = replies.at(-1)?.content.filter(part => part.type === "text").map(part => part.text).join("").trim();
    let input = 0;
    let output = 0;
    for (const { usage } of replies) {
      assert(Number.isFinite(usage.input) && Number.isFinite(usage.output));
      input += usage.input + usage.cacheRead + usage.cacheWrite;
      output += usage.output;
    }
    const calls = (await Bun.file(trace).text()).split("\n").filter(Boolean).map((line) => JSON.parse(line) as { tool: string; urls: string[]; error?: string });
    const setupError = calls.find(call => call.tool === "setup_error");
    if (setupError) throw new Error(`The form fixture setup failed: ${setupError.error}`);
    const browserCalls = calls.length;
    const commands = calls.map(({ tool }) => tool);
    const read = new Set(calls.flatMap(({ urls }) => urls));
    const patchedForm = task.name === "slate" || task.name === "usc";
    const oneLoad = !patchedForm || (requested.get(formPath) === 1 && requested.get(loaded) === 1);
    const rightPreview = task.name !== "usc" || (requested.get(USC_VALIDATION) === 1 && requested.get(USC_PREVIEW) === 1);
    const correct = addresses.every((address) => read.has(address)) && task.actions.every((tool) => commands.includes(tool)) &&
      oneLoad && rightPreview && answer?.replace(/\s*([,|])\s*/g, "$1") === task.answer && task.paths.every(path => requested.has(path));
    console.log(JSON.stringify({ task: task.name, cli, ...(patchedForm ? { contentPath: resolve(contentPath), contentHash } : {}), correct, seconds: +((performance.now() - start) / 1000).toFixed(3), turns: replies.length, browserCalls, commands, input, output, total: input + output }));
    if (!correct || !(input > 0 && output > 0)) {
      process.exitCode = 1;
      console.error(JSON.stringify({ task: task.name, answer, calls, safariPaths: Object.fromEntries(requested) }));
    }
  }
} finally {
  server.stop(true);
  rmSync(bin, { recursive: true });
}
