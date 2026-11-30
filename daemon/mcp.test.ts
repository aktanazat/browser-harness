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

test("the MCP tool list stays small", async () => {
  const bytes = new TextEncoder().encode(JSON.stringify(await toolList())).length;
  expect(bytes).toBeLessThanOrEqual(TOOL_LIST_MAX_BYTES);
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
