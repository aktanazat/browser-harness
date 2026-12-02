// MCP server over stdio: exposes every harness tool to any MCP client (omp, Claude Code, Cursor, ...).

import { appendFileSync } from "node:fs";
import { closeAll, fresh, listTools } from "./fresh.ts";
import { connectHost } from "./host.ts";
import { redactUrl } from "./redact.ts";
import { failureOf } from "./failures.ts";
import { affectsPage } from "./lanes.ts";

const SERVER_INFO = { name: "browser-harness", version: "0.1.0" };

// The Mac whose Safari this drives: BROWSER_HARNESS_HOST (browser mcp --host), else the saved default (browser host use).
const hostReady = connectHost(process.env.BROWSER_HARNESS_HOST);
hostReady.catch(() => {});

// The daemon owns the extension bridge; MCP mode is a thin client that
// talks to the daemon over its HTTP RPC port instead of holding the socket.

type RpcMsg = { jsonrpc?: string; id?: number | string; method?: string; params?: Record<string, unknown> };

const inFlight = new Map<string | number, AbortController>();

function emit(payload: unknown) {
  process.stdout.write(JSON.stringify(payload) + "\n");
}
function reply(id: number | string | undefined, result: unknown) {
  emit({ jsonrpc: "2.0", id, result });
}
function replyErr(id: number | string | undefined, code: number, message: string) {
  emit({ jsonrpc: "2.0", id, error: { code, message } });
}

// A routine's run (cli/launchd.ts) names its log in BROWSER_ROUTINE_LOG, and each call goes there on a line of its own, before.
const ROUTINE_LOG = process.env.BROWSER_ROUTINE_LOG;
const SHOWN: Record<string, true> = { tab: true, ref: true, do: true, url: true, key: true, selector: true, option: true, root: true, query: true, pick: true, site: true };
const LOG_MAX_LINES = 400;
const LOG_MAX_BYTES = 64 * 1024;
let logRoom = { lines: LOG_MAX_LINES, bytes: LOG_MAX_BYTES };

function shown(key: string, value: unknown): string {
  if (typeof value === "string") return SHOWN[key] === true ? JSON.stringify(redactUrl(value).slice(0, 80)) : `(${value.length} chars)`;
  if (Array.isArray(value)) return `[${value.length}]`;
  return value !== null && typeof value === "object" ? "{…}" : String(value);
}

function logCall(name: string, args: Record<string, unknown>, status: "ok" | "error", ms: number) {
  if (!ROUTINE_LOG || logRoom.lines < 0) return;
  const said = Object.entries(args).map(([k, v]) => `${k.slice(0, 20)}=${shown(k, v)}`).join(" ");
  const line = `${new Date().toISOString().slice(11, 23)} ${name.slice(0, 40)} ${said.slice(0, 300)} ${status} ${Math.round(ms)} ms\n`;
  logRoom = { lines: logRoom.lines - 1, bytes: logRoom.bytes - Buffer.byteLength(line) };
  const fits = logRoom.lines >= 0 && logRoom.bytes >= 0;
  if (!fits) logRoom.lines = -1;
  appendFileSync(ROUTINE_LOG, fits ? line : `later calls not logged: the log keeps ${LOG_MAX_LINES} lines or ${LOG_MAX_BYTES / 1024} KB of them\n`);
}

async function handle(msg: RpcMsg) {
  switch (msg.method) {
    case "initialize":
      return reply(msg.id, {
        protocolVersion: "2024-11-05",
        // A deploy since this server started is announced (fresh.ts).
        capabilities: { tools: { listChanged: true } },
        serverInfo: SERVER_INFO,
      });
    case "notifications/initialized":
      return; // no response for notifications
    case "notifications/cancelled": {
      const reqId = (msg.params as { requestId?: string | number; reason?: string } | undefined)?.requestId;
      if (reqId !== undefined) {
        const ac = inFlight.get(reqId);
        inFlight.delete(reqId);
        ac?.abort((msg.params as { reason?: string } | undefined)?.reason);
      }
      return;
    }
    case "ping":
      return reply(msg.id, {});
    case "tools/list":
      return reply(msg.id, { tools: await listTools() });
    case "tools/call": {
      const params = (msg.params ?? {}) as { name?: string; arguments?: Record<string, unknown>; _meta?: { progressToken?: string | number } };
      const name = String(params.name ?? "");
      const args = params.arguments ?? {};
      const progressToken = params._meta?.progressToken;
      const ac = new AbortController();
      if (msg.id !== undefined) inFlight.set(msg.id, ac);
      let step = 0;
      const emitProgress = (progress: number, total?: number, message?: string) => {
        if (progressToken === undefined || ac.signal.aborted) return;
        step = Math.max(step, progress);
        emit({
          jsonrpc: "2.0",
          method: "notifications/progress",
          params: { progressToken, progress, ...(total === undefined ? {} : { total }), ...(message ? { message } : {}) },
        });
      };
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      if (progressToken !== undefined) {
        emitProgress(0, undefined, `running ${name}`);
        heartbeat = setInterval(() => emitProgress(step + 1, undefined, `running ${name}`), 2500);
        (heartbeat as unknown as { unref?: () => void }).unref?.();
      }
      const began = performance.now();
      try {
        await hostReady;
        const release = await fresh(() => emit({ jsonrpc: "2.0", method: "notifications/tools/list_changed" }));
        if (ac.signal.aborted) return;
        const text = await release.callTool(name, args, { signal: ac.signal, onProgress: progressToken !== undefined ? emitProgress : undefined });
        if (ac.signal.aborted) return;
        if (progressToken !== undefined) emitProgress(Math.max(step + 1, 1), undefined, `done ${name}`);
        logCall(name, args, "ok", performance.now() - began);
        return reply(msg.id, { content: [{ type: "text", text }] });
      } catch (e) {
        if (ac.signal.aborted) return;
        logCall(name, args, "error", performance.now() - began);
        const failure = failureOf(e, { effectful: affectsPage(name, args) });
        return reply(msg.id, {
          content: [{ type: "text", text: JSON.stringify(failure, null, 2) }],
          structuredContent: failure,
          isError: true,
        });
      } finally {
        if (heartbeat !== undefined) clearInterval(heartbeat);
        if (msg.id !== undefined) inFlight.delete(msg.id);
      }
    }
    default:
      if (msg.id !== undefined) replyErr(msg.id, -32601, `method not found: ${msg.method}`);
  }
}

// The client ends the session by closing stdin, or by a signal.
for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
  process.on(sig, () => { void closeAll().finally(() => process.exit(0)); });
}

let buf = "";
const decoder = new TextDecoder();
for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk, { stream: true });
  let nl: number;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    let parsed: RpcMsg | null = null;
    try { parsed = JSON.parse(line) as RpcMsg; } catch { continue; }
    handle(parsed).catch((e) => replyErr(parsed?.id, -32603, String(e)));
  }
}
await closeAll();
