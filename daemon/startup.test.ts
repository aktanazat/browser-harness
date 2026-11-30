import { afterAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DAEMONS, isFixturePort } from "./front.ts";
import { BRIDGE_PAIR_FILE, BRIDGE_PAIR_CLOSE, isPairNonce, pairNonce } from "./bridge-pairing.ts";
import { listTools } from "./mcp-tools.ts";

// Every CLI command and every MCP session starts a bun process, and each
// module it imports adds to that start. A tool call needs the tools, not
// the modules of the repl (node:vm and the site kits),
// guides, or launchd and its watch routines: loaded by every command, they
// were 5 of the 26 ms `browser info` took, and 2 MB of each MCP server for its
// whole session. ajv, which only a site action's schema needs, was 11 of
// the 53 ms `browser --help` took (11-08).
const COMMAND_ONLY = /\/daemon\/(repl|repl-host|guides|watch)\.ts$|\/daemon\/sites\/|\/cli\/launchd\.ts$|\/node_modules\/ajv\//;

const REPO = join(import.meta.dir, "..");
const home = await mkdtemp(join(tmpdir().startsWith("/private/var/tmp/") ? tmpdir() : "/private/var/tmp", "browser-startup-"));
// A stand-in daemon that answers every tool call with one page's info.
const daemon = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ ok: true, value: { url: "https://example.com/", title: "Example Domain" } }) });
afterAll(async () => {
  daemon.stop();
  await rm(home, { recursive: true });
});

// Each process writes the modules it loaded as it exits.
const preload = join(home, "modules.ts");
await Bun.write(preload, 'process.on("exit", () => require("node:fs").writeFileSync(process.env.MODULES_OUT, Object.keys(require.cache).join("\\n")));');
let runs = 0;

function spawn(argv: string[]) {
  const out = join(home, `modules-${++runs}.txt`);
  const proc = Bun.spawn(["bun", "--preload", preload, ...argv], {
    cwd: home,
    stdin: "pipe", stdout: "pipe", stderr: "pipe",
    // HOME keeps the repl's files and the host settings in the scratch directory.
    env: { ...process.env, HOME: home, BROWSER_HARNESS_HTTP: `http://127.0.0.1:${daemon.port}`, MODULES_OUT: out },
  });
  const modules = async () => (await Bun.file(out).text()).split("\n");
  return { proc, modules };
}

// An MCP session that makes one tool call: its reply's text, and the
// modules the server had loaded when it exited.
async function mcpCall(name: string, args: Record<string, unknown>) {
  const { proc, modules } = spawn([join(REPO, "daemon/mcp.ts")]);
  proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) + "\n");
  proc.stdin.flush();
  const lines = proc.stdout.pipeThrough(new TextDecoderStream()).getReader();
  let out = "";
  while (!out.includes("\n")) out += (await lines.read()).value ?? "";
  proc.stdin.end();
  await proc.exited;
  const reply = JSON.parse(out.slice(0, out.indexOf("\n"))) as { result: { content: { text: string }[] } };
  return { text: reply.result.content[0].text, modules: await modules() };
}

test("a tool call from the CLI loads none of the repl's, guides', launchd's, or ajv's modules", async () => {
  const { proc, modules } = spawn([join(REPO, "cli/browser.ts"), "info", "--tab", "7"]);
  proc.stdin.end();
  expect(await new Response(proc.stdout).text()).toContain("Example Domain");
  expect(await proc.exited).toBe(0);
  expect((await modules()).filter((m) => COMMAND_ONLY.test(m))).toEqual([]);
});

test("the MCP server loads the repl's modules only when the repl runs", async () => {
  const plain = await mcpCall("info", { tab: 7 });
  expect(plain.text).toContain("Example Domain");
  expect(plain.modules.filter((m) => COMMAND_ONLY.test(m))).toEqual([]);
  expect((await mcpCall("repl", { code: "console.log(6 * 7)" })).text).toBe("42");
});

// Each agent session runs an MCP server for its whole length, whether it
// calls a tool or not: loaded to list them, the tools took 6 of each
// server's 16 MB (fresh.ts).
test("an MCP server answers initialize and lists every tool without loading the tools' code", async () => {
  const { proc, modules } = spawn([join(REPO, "daemon/mcp.ts")]);
  for (const [id, method] of [[1, "initialize"], [2, "tools/list"]]) proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method })}\n`);
  proc.stdin.flush();
  const lines = proc.stdout.pipeThrough(new TextDecoderStream()).getReader();
  let out = "";
  while (out.split("\n").length < 3) out += (await lines.read()).value ?? "";
  proc.stdin.end();
  await proc.exited;
  const replies: { id: number; result: { tools?: unknown[] } }[] = out.split("\n").slice(0, 2).map((line) => JSON.parse(line));
  expect(replies.find((r) => r.id === 2)?.result.tools).toEqual(listTools());
  expect((await modules()).filter((m) => m.endsWith("/daemon/tools.ts"))).toEqual([]);
});

// node:crypto and node:net held 1 MB of each MCP server that made no call
// (10-21); Bun hashes and listens without them. A builtin is not in
// require.cache, so the import lines of the server's files tell what it
// loads as it starts.
test("an MCP server starts without node:crypto or node:net", () => {
  const transpiler = new Bun.Transpiler({ loader: "ts" });
  const files = new Set<string>();
  const modules = new Set<string>();
  const walk = (file: string) => {
    if (files.has(file)) return;
    files.add(file);
    for (const { kind, path } of transpiler.scanImports(readFileSync(file, "utf8"))) {
      if (kind === "dynamic-import") continue;
      if (path.startsWith(".")) walk(join(dirname(file), path));
      else modules.add(path);
    }
  };
  walk(join(REPO, "daemon/mcp.ts"));
  expect([...modules].filter((m) => m === "node:crypto" || m === "node:net")).toEqual([]);
});

async function waitForLine(stream: ReadableStream<Uint8Array>, text: string): Promise<void> {
  const lines = stream.getReader();
  const decoder = new TextDecoder();
  try {
    let output = "";
    for (;;) {
      const line = await lines.read();
      if (line.done) throw new Error(`process ended before ${text}: ${output}`);
      output += decoder.decode(line.value, { stream: true });
      if (output.includes(text)) return;
    }
  } finally {
    lines.releaseLock();
  }
}

test.each([false, true])("an offline extension needs the scratch daemon to authorize it (fixture daemon: %s)", async (authorizes) => {
  const ws = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const rpc = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const env = {
    PATH: process.env.PATH, NODE_PATH: process.env.NODE_PATH, HOME: home, TMPDIR: home,
    BROWSER_HARNESS_MODE: "safari",
    BROWSER_HARNESS_WS: String(ws.port), BROWSER_HARNESS_HTTP_PORT: String(rpc.port),
    BROWSER_HARNESS_HTTP: `http://127.0.0.1:${rpc.port}`,
    BROWSER_HARNESS_FIXTURE_TOKEN: "offline-fixture",
  };
  ws.stop(true);
  rpc.stop(true);
  if (authorizes) {
    for (const { ws, http } of Object.values(DAEMONS)) {
      expect([isFixturePort(ws), isFixturePort(http)]).toEqual([false, false]);
    }
    const invalid = Bun.spawn([process.execPath, join(REPO, "daemon/main.ts")], {
      cwd: REPO, env: { ...env, BROWSER_HARNESS_HTTP_PORT: env.BROWSER_HARNESS_WS }, stdout: "pipe", stderr: "pipe",
    });
    expect(await invalid.exited).toBe(1);
    expect(await new Response(invalid.stderr).text()).toContain("two separate non-installed ports");
  }
  const own = Bun.spawn([process.execPath, join(REPO, "daemon/main.ts")], {
    cwd: REPO, env: { ...env, BROWSER_HARNESS_FIXTURE_TOKEN: authorizes ? env.BROWSER_HARNESS_FIXTURE_TOKEN : undefined }, stdout: "pipe", stderr: "pipe",
  });
  let fake: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined;
  try {
    try {
      await waitForLine(own.stdout, "extension ws");
    } catch (error) {
      throw new Error(await new Response(own.stderr).text(), { cause: error });
    }
    const health = async () => (await fetch(`${env.BROWSER_HARNESS_HTTP}/health`)).json() as Promise<{ pid: number; extension: { connected: boolean } }>;
    expect(await health()).toMatchObject({ pid: own.pid, extension: { connected: false } });
    if (authorizes) {
      const ordinary = await fetch(`http://127.0.0.1:${env.BROWSER_HARNESS_WS}/`, { headers: { Origin: "safari-web-extension://test-fixture" } });
      expect(ordinary.status).toBe(403);
    }
    const fixture = join(REPO, "scripts/fake-extension.ts");
    for (const attempt of [undefined, "wrong-fixture-token"]) {
      const denied = Bun.spawn([process.execPath, fixture], { cwd: REPO, env: { ...env, BROWSER_HARNESS_FIXTURE_TOKEN: attempt }, stdout: "pipe", stderr: "pipe" });
      expect(await denied.exited).toBe(1);
      expect(await health()).toMatchObject({ extension: { connected: false } });
    }
    fake = Bun.spawn([process.execPath, fixture], { cwd: REPO, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    if (!authorizes) {
      expect(await fake.exited).toBe(1);
      expect(await health()).toMatchObject({ extension: { connected: false } });
      return;
    }
    await waitForLine(fake.stdout, "fake extension connected");
    const cli = Bun.spawn([process.execPath, join(REPO, "cli/browser.ts"), "snapshot", "--tab", "101"], { cwd: REPO, env, stdout: "pipe", stderr: "pipe" });
    expect(await new Response(cli.stdout).text()).toContain("Example Domain");
    expect(await cli.exited).toBe(0);
  } finally {
    fake?.kill();
    own.kill();
    await Promise.all([fake?.exited, own.exited]);
  }
});

test.each(["safari", "webkit"] as const)("%s requires its installed bridge proof before forwarding browser work", async (mode) => {
  const scratch = await mkdtemp(join(home, "paired-"));
  const state = join(scratch, ".local/share/browser-harness");
  await mkdir(state, { recursive: true });
  const file = join(state, BRIDGE_PAIR_FILE);
  const provision = async () => {
    const child = Bun.spawn([process.execPath, join(REPO, "daemon", "bridge-pairing.ts"), "provision", file], { stdout: "pipe", stderr: "pipe" });
    expect(await child.exited).toBe(0);
    expect(await new Response(child.stdout).text()).toBe("");
    expect((await stat(file)).mode & 0o777).toBe(0o600);
  };
  await provision();
  const copy = join(scratch, BRIDGE_PAIR_FILE);
  const origin = `safari-web-extension://${mode === "safari" ? "offline-safari" : "harness-browser"}`;
  const BunSocket = WebSocket as typeof WebSocket & {
    new (url: string, options: { headers: Record<string, string> }): WebSocket;
  };
  const ports = [0, 0].map(() => Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() }));
  const [ws, rpc] = ports.map((server) => server.port);
  ports.forEach((server) => server.stop(true));
  const base = `http://127.0.0.1:${rpc}`;
  const env = {
    PATH: process.env.PATH, HOME: scratch, TMPDIR: scratch, BROWSER_HARNESS_MODE: mode,
    BROWSER_HARNESS_WS: String(ws), BROWSER_HARNESS_HTTP_PORT: String(rpc), BROWSER_HARNESS_HTTP: base,
  };
  const own = Bun.spawn([process.execPath, join(REPO, "daemon/main.ts")], { cwd: REPO, env, stdout: "pipe", stderr: "pipe" });
  let browser: WebSocket | undefined;
  try {
    await waitForLine(own.stdout, "extension ws");
    const health = async () => (await fetch(`${base}/health`)).json();
    const verifyRefused = async (suffix: string) => {
      const socket = new BunSocket(`ws://127.0.0.1:${ws}/${suffix}`, { headers: { Origin: origin } });
      const closed = Promise.withResolvers<CloseEvent>();
      const offered: string[] = [];
      socket.onclose = (event) => closed.resolve(event);
      socket.onmessage = ({ data }) => {
        const message = JSON.parse(String(data)) as { op: string; nonce?: string };
        offered.push(message.op);
        if (message.op === "pair") {
          expect(isPairNonce(message.nonce)).toBe(true);
          socket.send(JSON.stringify({ op: "pair", proof: pairNonce() }));
        }
      };
      try {
        expect(await closed.promise).toMatchObject({ code: BRIDGE_PAIR_CLOSE, reason: expect.stringContaining("redeploy Browser Harness") });
        expect(offered).toEqual(suffix ? ["pair"] : []);
        expect(await health()).toMatchObject({ bridgePairing: "mismatch", extension: { connected: false } });
      } finally { socket.close(); }
    };
    await verifyRefused("");
    await verifyRefused(`?pair=${pairNonce()}`);
    await rm(file);
    await provision();
    await copyFile(file, copy);
    const bundleProof = await Bun.file(copy).arrayBuffer();
    const connected = Promise.withResolvers<void>();
    const off = { addListener() {} };
    const api = {
      runtime: { onMessage: off, onConnect: off, onStartup: off, onInstalled: off, getURL: (name: string) => `safari-web-extension://offline-safari/${name}` },
      tabs: { onUpdated: off, onRemoved: off, onAttached: off, onCreated: off, onActivated: off, query: async () => [] },
      windows: { onFocusChanged: off, onRemoved: off, onCreated: off, getLastFocused: async () => ({}), getAll: async () => [] },
      storage: { local: { get: async () => ({ daemonPort: ws }), set: async () => {} } },
      alarms: { onAlarm: off, create() {} },
    };
    class Socket extends BunSocket {
      constructor(url: string) {
        super(url, { headers: { Origin: origin } });
        browser = this;
        this.addEventListener("close", (event) => connected.reject(new Error(event.reason || String(event.code))), { once: true });
      }
      override send(data: string) {
        super.send(data);
        if ((JSON.parse(data) as { op?: string }).op === "hello") connected.resolve();
      }
    }
    const source = await Bun.file(join(REPO, "extension", "background.js")).text();
    const load = new Function("browser", "WebSocket", "getBridgeKey", "fetch", "setTimeout", "setInterval", source);
    load(api, Socket, mode === "webkit" ? () => bundleProof : undefined, (url: string) => {
      expect(url).toBe(`safari-web-extension://offline-safari/${BRIDGE_PAIR_FILE}`);
      return Promise.resolve(new Response(bundleProof));
    }, () => 0, () => 0);
    await connected.promise;
    expect(await health()).toMatchObject({ bridgePairing: "paired", extension: { connected: true } });
    const tabs = await fetch(`${base}/rpc`, { method: "POST", body: JSON.stringify({ tool: "tabs", args: {} }) });
    expect(await tabs.json()).toMatchObject({ ok: true });
  } finally {
    browser?.close();
    own.kill();
    await own.exited;
    await rm(scratch, { recursive: true, force: true });
  }
});

test("a replacement WebKit daemon reports open tabs before accepting browser work", async () => {
  const scratch = await mkdtemp(join(home, "deploy-"));
  const state = join(scratch, ".local/share/browser-harness");
  await mkdir(state, { recursive: true });
  const barrier = join(state, "webkit-deploying");
  await writeFile(barrier, `${process.pid}\n`);
  const reservations = [0, 0].map(() => Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() }));
  const [ws, rpc] = reservations.map((server) => server.port);
  await Promise.all(reservations.map((server) => server.stop(true)));
  const base = `http://127.0.0.1:${rpc}`;
  const env = {
    PATH: process.env.PATH, HOME: scratch, TMPDIR: scratch, BROWSER_HARNESS_MODE: "webkit",
    BROWSER_HARNESS_WS: String(ws), BROWSER_HARNESS_HTTP_PORT: String(rpc), BROWSER_HARNESS_FIXTURE_TOKEN: "offline-deploy",
  };
  const options = { cwd: REPO, env, stdout: "pipe", stderr: "pipe" } as const;
  const daemon = Bun.spawn([process.execPath, join(REPO, "daemon/main.ts")], options);
  let extension: typeof daemon | undefined;
  try {
    await waitForLine(daemon.stdout, "extension ws");
    extension = Bun.spawn([process.execPath, join(REPO, "scripts/fake-extension.ts")], options);
    await waitForLine(extension.stdout, "fake extension connected");
    const snapshot = () => fetch(`${base}/rpc`, { method: "POST", body: JSON.stringify({ tool: "snapshot", args: { tab: 101 } }) });
    expect((await snapshot()).status).toBe(503);
    expect((await fetch(`${base}/v1/search?q=fixture`)).status).toBe(503);
    expect(await (await fetch(`${base}/health?bridge-tabs`)).json()).toEqual({ ok: true, browserTabs: 1 });
    await rm(barrier);
    expect(await (await snapshot()).json()).toMatchObject({ ok: true, value: { snapshot: expect.stringContaining("Example Domain") } });
  } finally {
    extension?.kill();
    daemon.kill();
    await Promise.all([extension?.exited, daemon.exited]);
  }
});
