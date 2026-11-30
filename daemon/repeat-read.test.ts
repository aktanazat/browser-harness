import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The daemon runs in a process of its own with a stand-in extension on its
// socket (turn-end.test.ts). The CLI and the MCP server call it from
// processes of their own, under one omp session's task, as an agent's do.

const MCP = join(import.meta.dir, "mcp-tools.ts");
const AGENT = join(import.meta.dir, "agent.ts");
const CLI = join(import.meta.dir, "../cli/browser.ts");
const TASK = JSON.stringify(["session", "agent"]);
const tab = 7001;
const url = "https://shop.example/";
const page = Array.from({ length: 40 }, (_, i) => `[${i + 1}] button "Product ${i}"`);
let navigated = false;

function answer(op: string, args: unknown[]): unknown {
  if (op === "relay" && args[1] === "snapshot") {
    return { url: navigated ? `https://shop.example/other` : url, documentId: "document", title: "Shop", nodes: page.length, truncated: false, snapshot: navigated ? "other page private fixture" : page.join("\n") };
  }
  if (op === "relay" && args[1] === "tabInfo") return { url, title: "Shop", ready: "complete" };
  if (op === "tabs.list") return [{ id: tab, url, title: "Shop", windowId: 1, active: true }];
  return [];
}

const probes = [Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() }), Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() })];
const [wsPort, httpPort] = probes.map((s) => s.port);
await Promise.all(probes.map((s) => s.stop(true)));
const home = mkdtempSync(join(tmpdir().startsWith("/private/var/tmp/") ? tmpdir() : "/private/var/tmp", "repeat-read-"));
const fixtureToken = crypto.randomUUID();
const state = join(home, ".local/share/browser-harness");
mkdirSync(join(state, "tasks"), { recursive: true });
writeFileSync(join(state, "tasks", "session"), TASK);
const daemon = Bun.spawn([process.execPath, join(import.meta.dir, "main.ts")], {
  env: { ...process.env, HOME: home, BROWSER_HARNESS_WS: String(wsPort), BROWSER_HARNESS_HTTP_PORT: String(httpPort), BROWSER_HARNESS_FIXTURE_TOKEN: fixtureToken },
  stdout: "pipe",
  stderr: "inherit",
});
const env = { ...process.env, HOME: home, BROWSER_HARNESS_HTTP: `http://127.0.0.1:${httpPort}`, PI_SESSION_ID: "session" };

const logged: string[] = [];
let ended = false;
let heard = () => {};
void (async () => {
  let rest = "";
  for await (const text of daemon.stdout.pipeThrough(new TextDecoderStream())) {
    const lines = (rest + text).split("\n");
    rest = lines.pop() ?? "";
    logged.push(...lines);
    heard();
  }
  ended = true;
  heard();
})();

function logs(what: string): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  heard = () => {
    if (logged.some((l) => l.split("[browser-harness] ")[1]?.startsWith(what))) resolve();
    else if (ended) reject(new Error(`the daemon exited before it logged ${what}`));
  };
  heard();
  return promise;
}

await logs("extension+cdp ws");
const extension = new WebSocket(`ws://127.0.0.1:${wsPort}/fixture`, { headers: { "x-browser-harness-fixture": fixtureToken } });
extension.onmessage = (e) => {
  const { id, op, args } = JSON.parse(String(e.data)) as { id?: string; op: string; args?: unknown[] };
  if (id !== undefined) extension.send(JSON.stringify({ id, value: answer(op, args ?? []) }));
};
await logs("connect");

afterAll(async () => {
  extension.close();
  daemon.kill();
  await daemon.exited;
  rmSync(home, { recursive: true, force: true });
});

async function output(child: Bun.Subprocess<"ignore", "pipe", "pipe">): Promise<string> {
  const [text, error, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect({ exit, error }).toEqual({ exit: 0, error: "" });
  return text;
}

// What the agent's shell prints for browser snapshot.
const cli = () => output(Bun.spawn([process.execPath, CLI, "snapshot", "--tab", String(tab)], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" }));

// The answers the agent's MCP server gives its reads, one after another; a
// failed call throws (mcp-tools.ts). marks: what the omp extension adds.
async function mcp(reads: number, marks: Record<string, unknown> = {}): Promise<string[]> {
  const code = `import { callTool } from ${JSON.stringify(MCP)};
const answers = [];
for (let i = 0; i < ${reads}; i++) answers.push(await callTool("snapshot", { tab: ${tab}, __safariTask: ${JSON.stringify(TASK)}, ...${JSON.stringify(marks)} }));
process.stdout.write(JSON.stringify(answers));`;
  return JSON.parse(await output(Bun.spawn([process.execPath, "-e", code], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" })));
}

const whole = page.join("\n");
const own = { __safariVerbatim: true };

test("a repeat read answers with only what changed for the model's own MCP tool call, and whole for the CLI, whose read ends that base", async () => {
  expect(await cli()).toContain(whole);
  // The CLI's output may go through a pipe that keeps a few of its lines.
  expect(await cli()).toContain(whole);
  const [first, again] = await mcp(2, own);
  expect(first).toContain(whole);
  expect(again).toContain(url);
  expect(again).not.toContain(page[0]);
  await cli();
  // Changes from the MCP read before the CLI's would say nothing changed.
  const [after] = await mcp(1, own);
  expect(after).toContain(whole);
}, 30_000);

// An eval cell's code reads the answers of the MCP calls it makes, and a
// session that began before a deploy keeps the extension it loaded, which
// marks no call as the model's own.
test("MCP reads the omp extension does not mark as the model's own come back whole", async () => {
  await mcp(1, own);
  for (const read of await mcp(2)) expect(read).toContain(whole);
}, 30_000);

// A session that began on a later release keeps that release's extension
// after a rollback to this one.
test("an MCP call with a __safari argument this release does not read still runs", async () => {
  const [read] = await mcp(1, { ...own, __safariLater: true });
  expect(read).toContain(whole);
}, 30_000);

test("browser do reads its selected tab in full but does not grant reads on resume", async () => {
  const read = { role: "assistant", content: null, tool_calls: [{ id: "snapshot", type: "function", function: { name: "snapshot", arguments: JSON.stringify({ tab }) } }] };
  const replies = [read, read, { role: "assistant", content: "Read complete" }, { role: "assistant", content: "Resume complete" }];
  const requests: { messages: { role: string; content: string }[]; tools?: unknown; tool_choice?: unknown }[] = [];
  const model = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    requests.push(await req.json() as (typeof requests)[number]);
    return Response.json({ choices: [{ message: replies.shift() }] });
  } });
  const run = async (...args: string[]) => {
    const child = Bun.spawn([process.execPath, CLI, ...args], {
      env: { ...env, BROWSER_MODEL_BASE: model.url.href, BROWSER_MODEL: "fixture", BROWSER_MODEL_KEY: "" },
      stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ stdout, stderr, exit }).toMatchObject({ exit: 0 });
    return { stdout, stderr };
  };
  try {
    const started = await run("do", "check the shop", "--tab", String(tab));
    expect(started.stdout.trim()).toBe("Read complete");
    const reads = requests[2].messages.filter((m) => m.role === "tool");
    expect(reads).toHaveLength(2);
    expect(reads[1].content).toContain(whole);
    const id = /session ([a-z0-9]{8}) ·/.exec(started.stderr)?.[1];
    if (!id) throw new Error("browser do did not report a session");
    expect((await run("session", "resume", id, "summarize the result")).stdout.trim()).toBe("Resume complete");
    expect(requests[3]).not.toHaveProperty("tools");
    expect(requests[3]).not.toHaveProperty("tool_choice");
  } finally {
    model.stop(true);
  }
}, 30_000);

test("browser do does not offer or dispatch unrelated private reads or unapproved changes", async () => {
  const code = `import { runAgent } from ${JSON.stringify(AGENT)};
const requests = [];
const call = (name, args) => ({ id: name, type: "function", function: { name, arguments: JSON.stringify(args) } });
const replies = [{ role: "assistant", content: null, tool_calls: [
  call("memory_read", { path: "/outside-task.txt" }), call("memory_search", { query: "unrelated record" }),
  call("browser_memory_read", { id: "unrelated-observation" }), call("browsing_history", { do: "search" }),
  call("type", { tab: ${tab}, ref: "1", text: "unapproved" }),
  call("info", { tab: ${tab + 1} }), call("close", { tab: ${tab} }),
  call("open", { url: "http://127.0.0.1:1/fixture" }), call("snapshot", { tab: ${tab} }),
  call("extract", { tab: ${tab}, expand: true }),
] }, { role: "assistant", content: "done" }];
const model = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
  requests.push(await req.json());
  return Response.json({ choices: [{ message: replies.shift() }] });
} });
try {
  const events = [];
  await runAgent([{ role: "user", content: "read the page" }], { baseUrl: model.url.href, model: "test", maxSteps: 3, tab: ${tab}, onEvent: (ev) => events.push(ev) });
  process.stdout.write(JSON.stringify({ requested: requests[0].tools.map((t) => t.function.name), next: JSON.stringify(requests[1]), events }));
} finally { model.stop(true); }`;
  navigated = true;
  let out: { requested: string[]; next: string; events: { type: string }[] };
  try {
    out = JSON.parse(await output(Bun.spawn([process.execPath, "-e", code], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" })));
  } finally {
    navigated = false;
  }
  const { requested, next, events } = out;
  expect(requested).toContain("extract");
  for (const name of ["memory_read", "memory_search", "browser_memory_read", "browsing_history", "type"]) expect(requested).not.toContain(name);
  expect(requested).not.toContain("open");
  expect(next).not.toContain("other page private fixture");
  expect(events.filter((e: { type: string }) => e.type === "tool")).toMatchObject([
    { name: "memory_read", ok: false, error: "unknown tool" },
    { name: "memory_search", ok: false, error: "unknown tool" },
    { name: "browser_memory_read", ok: false, error: "unknown tool" },
    { name: "browsing_history", ok: false, error: "unknown tool" },
    { name: "type", ok: false, error: "unknown tool" },
    { name: "info", ok: false, error: expect.stringContaining("tab named by the user") },
    { name: "close", ok: false, error: "unknown tool" },
    { name: "open", ok: false, error: "unknown tool" },
    { name: "snapshot", ok: false, error: expect.stringContaining("selected page changed") },
    { name: "extract", ok: false, error: expect.stringContaining("expand") },
  ]);
});
