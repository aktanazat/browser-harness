import { expect, test } from "bun:test";
import { CALLER_TOOLS } from "./caller.ts";
import { checkCall } from "./guard.ts";
import { TOOLS } from "./tools.ts";

// Clients give the model the full tool list on every turn.
const TOOL_LIST_MAX_BYTES = 29_564;

async function toolList(): Promise<unknown> {
  const server = Bun.spawn(["bun", `${import.meta.dir}/mcp.ts`], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  server.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) + "\n");
  server.stdin.end();
  const out = await new Response(server.stdout).text();
  const reply: unknown = JSON.parse(out.split("\n")[0]);
  if (reply && typeof reply === "object" && "result" in reply && reply.result && typeof reply.result === "object" && "tools" in reply.result) return reply.result.tools;
  throw new Error(`no tool list in: ${out.slice(0, 200)}`);
}

test("the MCP tool list stays small and every parameter defines type or oneOf", async () => {
  const tools = (await toolList()) as { name: string; inputSchema: { properties: Record<string, { type?: string; oneOf?: unknown[] }> } }[];
  const bytes = new TextEncoder().encode(JSON.stringify(tools)).length;
  expect(bytes).toBeLessThanOrEqual(TOOL_LIST_MAX_BYTES);
  const missing = tools.flatMap((t) => Object.entries(t.inputSchema.properties).filter(([, p]) => !p.type && !p.oneOf).map(([k]) => `${t.name}.${k}`));
  expect(missing).toEqual([]);
});

// On 09-30 (01a0f145) omp refused real_input {action: "click"} for want of
// do, checking the listed required parameters before the call left it; the
// daemon, which takes action as do, never saw it.
test("a call that names do as action passes the listed required parameters, and the daemon takes it as do", async () => {
  const listed = (await toolList()) as { name: string; inputSchema: { required?: string[] } }[];
  const missing = (name: string, args: Record<string, unknown>) => (listed.find((t) => t.name === name)?.inputSchema.required ?? []).filter((k) => !(k in args));
  const real = { tab: 451444, action: "click", ref: "17" };
  const back = { tab: 7, action: "back" };
  expect([missing("real_input", real), missing("history", back)]).toEqual([[], []]);
  expect(checkCall(CALLER_TOOLS, "real_input", real, true).args).toEqual({ tab: 451444, do: "click", ref: "17" });
  expect(checkCall(TOOLS, "history", back, true).args).toEqual({ tab: 7, do: "back" });
});

test("an MCP run that stops on a failed step signals failure", async () => {
  const server = Bun.spawn(["bun", `${import.meta.dir}/mcp.ts`], {
    env: { ...process.env, BROWSER_HARNESS_REMOTE: "1" },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  server.stdin.write(JSON.stringify({
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "run", arguments: { steps: [{ tool: "not-a-safari-tool" }] } },
  }) + "\n");
  server.stdin.end();
  const [out, err, exit] = await Promise.all([new Response(server.stdout).text(), new Response(server.stderr).text(), server.exited]);
  expect(exit).toBe(0);
  expect(err).toBe("");
  const reply = JSON.parse(out.trim()) as { result: { isError?: boolean; content: { text: string }[] } };
  expect(reply.result.isError).toBe(true);
  expect(reply.result.content[0]?.text).toContain("[1 not-a-safari-tool] error:");
});

test("a nested run is rejected before any outer step acts", async () => {
  const server = Bun.spawn(["bun", `${import.meta.dir}/mcp.ts`], {
    env: { ...process.env, BROWSER_HARNESS_REMOTE: "1" },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  server.stdin.write(JSON.stringify({
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "run", arguments: { steps: [
      { tool: "run", args: { steps: [{ tool: "not-a-safari-tool" }] } },
      { tool: "tabs" },
    ] } },
  }) + "\n");
  server.stdin.end();
  const [out, err, exit] = await Promise.all([new Response(server.stdout).text(), new Response(server.stderr).text(), server.exited]);
  expect(exit).toBe(0);
  expect(err).toBe("");
  const reply = JSON.parse(out.trim()) as { result: { isError?: boolean; content: { text: string }[] } };
  expect(reply.result.isError).toBe(true);
  expect(reply.result.content[0]?.text).toContain("a run cannot contain another run");
  expect(reply.result.content[0]?.text).toContain("stopped: the 1 other step did not run");
});

// Until 12-09 a routine's log stopped after 400 lines or 64 KB, and cut each address at 80 characters.
test("a routine's log keeps every call, past 400, with its address whole", async () => {
  const log = `${Bun.env.TMPDIR ?? "/tmp"}/routine-log-${crypto.randomUUID()}.log`;
  const url = `https://example.com/${"a".repeat(200)}`;
  const server = Bun.spawn(["bun", `${import.meta.dir}/mcp.ts`], {
    env: { ...process.env, BROWSER_HARNESS_REMOTE: "1", BROWSER_ROUTINE_LOG: log },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  for (let id = 1; id <= 405; id++) {
    server.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "run", arguments: { url, steps: [{ tool: "not-a-safari-tool" }] } } }) + "\n");
  }
  server.stdin.end();
  await Promise.all([new Response(server.stdout).text(), server.exited]);
  try {
    const lines = (await Bun.file(log).text()).trimEnd().split("\n");
    expect(lines).toHaveLength(405);
    expect(lines.every((line) => line.includes(JSON.stringify(url)))).toBe(true);
  } finally {
    await Bun.file(log).delete();
  }
});

test("MCP tools/call emits notifications/progress when _meta.progressToken is set", async () => {
  const server = Bun.spawn(["bun", `${import.meta.dir}/mcp.ts`], {
    env: { ...process.env, BROWSER_HARNESS_REMOTE: "1" },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  server.stdin.write(JSON.stringify({
    jsonrpc: "2.0", id: 9, method: "tools/call",
    params: { name: "run", arguments: { steps: [{ tool: "not-a-safari-tool" }] }, _meta: { progressToken: "tok-9" } },
  }) + "\n");
  server.stdin.end();
  const [out, err, exit] = await Promise.all([new Response(server.stdout).text(), new Response(server.stderr).text(), server.exited]);
  expect(exit).toBe(0);
  expect(err).toBe("");
  const lines = out.trim().split("\n").map((l) => JSON.parse(l) as { method?: string; id?: number; params?: { progressToken?: string } });
  const notes = lines.filter((m) => m.method === "notifications/progress");
  expect(notes.length).toBeGreaterThanOrEqual(1);
  expect(notes.every((n) => n.params?.progressToken === "tok-9")).toBe(true);
  expect(lines.at(-1)?.id).toBe(9);
});

test("MCP notifications/cancelled aborts in-flight HTTP RPC and omits stale response", async () => {
  let reqAborted = false;
  const abortedSignal = Promise.withResolvers<void>();
  const rpcStarted = Promise.withResolvers<void>();
  const dummy = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/health") return Response.json({ ok: true, code: "mismatch-skip" });
      rpcStarted.resolve();
      req.signal.addEventListener("abort", () => {
        reqAborted = true;
        abortedSignal.resolve();
      }, { once: true });
      return new Promise(() => {});
    },
  });
  const server = Bun.spawn(["bun", `${import.meta.dir}/mcp.ts`], {
    env: { ...process.env, BROWSER_HARNESS_HTTP: `http://127.0.0.1:${dummy.port}` },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    server.stdin.write(JSON.stringify({
      jsonrpc: "2.0", id: 42, method: "tools/call",
      params: { name: "tabs", arguments: {} },
    }) + "\n");
    server.stdin.flush();
    await Promise.race([rpcStarted.promise, Bun.sleep(2000)]);
    server.stdin.write(JSON.stringify({
      jsonrpc: "2.0", method: "notifications/cancelled",
      params: { requestId: 42, reason: "user cancelled" },
    }) + "\n");
    server.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 43, method: "ping" }) + "\n");
    server.stdin.end();
    const [out, exit] = await Promise.all([new Response(server.stdout).text(), server.exited]);
    await Promise.race([abortedSignal.promise, Bun.sleep(500)]);
    expect(exit).toBe(0);
    expect(reqAborted).toBe(true);
    const msgs = out.trim().split("\n").map((l) => JSON.parse(l) as { id?: number });
    expect(msgs.some((m) => m.id === 42)).toBe(false);
    expect(msgs.some((m) => m.id === 43)).toBe(true);
  } finally {
    dummy.stop(true);
  }
});
