// Browser Harness daemon: one per browser, the one BROWSER_HARNESS_MODE
// names (front.ts DAEMONS).
//
//   bun daemon/main.ts
//
// Endpoints:
//   ws   :BROWSER_HARNESS_WS (default: its browser's, 37333 Safari, 37335 Ladybird)
//     /              extension background worker connects here
//   http :BROWSER_HARNESS_HTTP_PORT (default: 37334 Safari, 37336 Ladybird)
//     /rpc           {tool,args,caller} -> {ok,value|error}   (CLI + MCP client)
//     /health        bridge status, calls in flight, the code and directory
//                    it runs, recent events
//     /calls         the last 24 h of calls and the extension's drops (calls.ts)
//     /turn-end/prepare {owner,task?} drain and identify exact owned resources
//     /turn-end      {owner,task?,prepared} release after runtime authorization
//     /shutdown      {reason} stop once the calls in flight finish
//     /space         the live page an agent window opens on, with its state
//                    and controls; /agents, every agent at work (mission.ts)

import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { bridge, MESSAGE_MAX } from "./bridge.ts";
import { BRIDGE_PAIR_CLOSE, BRIDGE_PAIR_REPAIR, BRIDGE_PAIR_TIMEOUT, BRIDGE_PAIR_WAIT_MS, isPairNonce, pairMatches, pairNonce, pairingProof, readBridgeKey } from "./bridge-pairing.ts";
import { TOOLS, callTool, endTurn, prepareTurnEnd, loadTabs, routeModelInput, type TabInfo, type TurnPreparation } from "./tools.ts";
import { MAP_SIGNAL } from "./map.ts";
import { note, openJournal, recent, trimLog } from "./journal.ts";
import { flushCalls, lastDay, logCall, logDrop, openCalls } from "./calls.ts";
import { bridgeHash, codeHash } from "./codehash.ts";
import { isCurrentUser, isTerminalLogin, ownerOf, runAs, watchOwner } from "./owner.ts";
import { missionRoute, tracksOwner, watched } from "./mission.ts";
import { DAEMONS, drivenExtension, httpPort, isFixturePort, MODE, wsPort } from "./front.ts";
import { loadSpaces } from "./spaces.ts";
import { loadsFile, openLoads } from "./loads.ts";
import { fromAutomation, ownsLocalListener, ownsLocalSocket } from "./automation.ts";
import { leasePath } from "./lease.ts";
import { failureOf, HarnessError, NativeInputRequired, type Failure } from "./failures.ts";
import { affectsPage } from "./lanes.ts";
import { nameIn } from "./guard.ts";
import { flushMissionHistory, openMissionHistory } from "./mission.ts";
import { localRequest, phoneRequest, SELF_TEST_HEADER } from "./requests.ts";
import { browserMemoryRoute, startBrowserMemory, stopBrowserMemory } from "./browser-memory-runtime.ts";
import { startSavedCleanup } from "./save.ts";
import { sweepPlaybookLearning } from "./playbooks.ts";
import { sweepDrafts } from "./drafts.ts";
import { apiRoute, isApiPath, READER_HEADER } from "./web-api.ts";
import { searchPageRoute } from "./search-page.ts";
import { forgetCookieStore } from "./safari-cookies.ts";
import { startPageCacheMaintenance } from "./page-store.ts";

const WS_PORT = wsPort();
const HTTP_PORT = httpPort();
const fixtureToken = process.env.BROWSER_HARNESS_FIXTURE_TOKEN;
if (fixtureToken !== undefined &&
    (!fixtureToken || !isFixturePort(WS_PORT) || !isFixturePort(HTTP_PORT) || WS_PORT === HTTP_PORT ||
      !realpathSync(homedir()).startsWith("/private/var/tmp/"))) {
  throw new Error("fixture daemon requires a scratch HOME under /private/var/tmp and two separate non-installed ports");
}
let pairKeyAvailable = fixtureToken === undefined && readBridgeKey() !== undefined;
let pairRejected = false;
const pairingWarnings = new Set<number>();

// Every line of the log (launchd's StandardOutPath) says when.
for (const level of ["log", "warn", "error"] as const) {
  const write = console[level].bind(console);
  console[level] = (...a: unknown[]) => write(new Date().toISOString(), ...a);
}

// The release it runs (scripts/dev-install.sh keeps that one while it runs)
const ROOT = join(import.meta.dir, "..");
const CODE = codeHash(ROOT);
const BRIDGE_CODE = MODE === "webkit" ? bridgeHash(ROOT) : undefined;
const BRIDGE_DEPLOY = join(homedir(), ".local", "share", "browser-harness", "webkit-deploying");
function browserDeploying(): boolean {
  try {
    const pid = Number(readFileSync(BRIDGE_DEPLOY, "utf8"));
    if (!Number.isSafeInteger(pid) || pid <= 1) return false;
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
let bridgeDeploy = MODE === "webkit" && browserDeploying();
const LOGS = join(homedir(), "Library", "Logs", "browser-harness");
// launchd's log of the daemon (cli/launchd.ts), about 600 lines a day on
// 10-21: a week or so of it stays.
trimLog(join(LOGS, DAEMONS[MODE].log), 5000);
const earlier = openJournal(join(LOGS, `journal-${HTTP_PORT}.jsonl`));
openCalls(join(LOGS, `calls-${HTTP_PORT}.jsonl`));
bridge.onDrop = logDrop;
if (MODE === "webkit") {
  bridge.requireWebKitProtocol = true;
  const connected = bridge.onConnect;
  const forgetCookies = () => {
    try { forgetCookieStore(HTTP_PORT); }
    catch { console.error("[browser-harness] could not clear the cookie store watermark"); }
  };
  forgetCookies();
  bridge.onConnect = () => { forgetCookies(); connected(); };
}
const last = earlier.at(-1);
note("start", {
  pid: process.pid,
  code: CODE,
  reason: !last ? "first start" : last.kind === "stop" ? `after a stop: ${String(last.reason)}` : "the previous daemon ended without stopping (it crashed or was killed)",
});
loadTabs(join(homedir(), ".local/share/browser-harness", `tabs-${HTTP_PORT}.json`));
loadSpaces(join(homedir(), ".local/share/browser-harness", `spaces-${HTTP_PORT}.json`), tracksOwner);
openMissionHistory(join(homedir(), ".local/share/browser-harness", `history-${HTTP_PORT}.json`));
// Safari history excludes page loads made by old agent tabs.
if (MODE === "safari") openLoads(loadsFile(HTTP_PORT));
const savedCleanup = startSavedCleanup();
sweepPlaybookLearning();
// Form drafts past their day, which a stopped daemon's timer never deleted;
// a folder it cannot read leaves them to the next save or refill.
try {
  await sweepDrafts();
} catch (e) {
  console.error("[browser-harness] form drafts not swept:", e instanceof Error ? e.message : String(e));
}

type SocketState =
  | { state: "ready" | "unpaired" }
  | { state: "refused"; reason: "automation" | "other browser" }
  | { state: "challenge"; client: string; server: string; key: Buffer; timer?: ReturnType<typeof setTimeout> };

function safeParse(s: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(s);
    return v && typeof v === "object" ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

// Web pages can reach localhost too: a plain http page's own script POSTed to
// /rpc and opened a tab. Browsers put the page's Origin on every POST and every
// WebSocket handshake. The CLI and MCP server send none.
// An extension origin admits it to pairing, never to browser work by itself.
type Caller = "extension" | "local";
function allowed(req: Request, url: URL, caller: Caller): boolean {
  const origin = req.headers.get("origin");
  if (caller === "extension") return origin?.startsWith("safari-web-extension://") ?? false;
  return origin === null && localRequest(req, url);
}

function refuse(req: Request, url: URL): Response {
  console.log(`[browser-harness] refused ${req.method} ${url.pathname} from origin ${req.headers.get("origin") ?? "(none)"}`);
  return new Response("forbidden", { status: 403 });
}

function notePairingFailure(code: number) {
  if (!pairingWarnings.has(code)) {
    pairingWarnings.add(code);
    console.warn(`[browser-harness] ${MODE} extension: ${code === BRIDGE_PAIR_CLOSE ? BRIDGE_PAIR_REPAIR : "bridge pairing timed out"}`);
  }
  if (code === BRIDGE_PAIR_CLOSE && !bridge.connected) pairRejected = true;
}

function refusePairing(ws: Bun.ServerWebSocket<SocketState>, timedOut = false) {
  ws.data = { state: "unpaired" };
  const code = timedOut ? BRIDGE_PAIR_TIMEOUT : BRIDGE_PAIR_CLOSE;
  notePairingFailure(code);
  ws.close(code, timedOut ? "bridge pairing timed out" : BRIDGE_PAIR_REPAIR);
}

// Both servers bind 127.0.0.1: Bun's default is every interface, which let
// anyone on the same network drive Safari. Remote use goes over ssh (host.ts).
const server = Bun.serve<SocketState>({
  hostname: "127.0.0.1",
  port: WS_PORT,
  async fetch(req, srv) {
    const url = new URL(req.url);
    if (url.pathname === "/fixture") {
      if (fixtureToken === undefined || !allowed(req, url, "local") ||
          req.headers.get("x-browser-harness-fixture") !== fixtureToken) return refuse(req, url);
      return srv.upgrade(req, { data: { state: "ready" } }) ? undefined : new Response("upgrade failed", { status: 400 });
    }
    if (url.pathname === "/") {
      if (!allowed(req, url, "extension")) return refuse(req, url);
      if (fixtureToken !== undefined) return refuse(req, url);
      const refused = !drivenExtension(req.headers.get("origin") ?? "") ? "other browser" as const
        : MODE === "safari" && await fromAutomation(srv.requestIP(req)?.port ?? 0) ? "automation" as const : undefined;
      const client = url.searchParams.get("pair");
      const eligible = !refused && isPairNonce(client);
      const key = eligible ? readBridgeKey() : undefined;
      if (eligible) pairKeyAvailable = key !== undefined;
      const data: SocketState = refused ? { state: "refused", reason: refused }
        : key && client !== null ? { state: "challenge", client, server: pairNonce(), key }
        : { state: "unpaired" };
      return srv.upgrade(req, { data }) ? undefined : new Response("upgrade failed", { status: 400 });
    }
    return new Response("not found", { status: 404 });
  },
  // Bun's 16 MB defaults failed what the extension's link carries
  // (MESSAGE_MAX in bridge.ts): past maxPayloadLength it closed the socket,
  // and with more than backpressureLimit waiting to go out it dropped a send
  // (10-29, Bun 1.4.2: two of three 20 MB sends in a row).
  websocket: {
    idleTimeout: 0,
    maxPayloadLength: MESSAGE_MAX,
    backpressureLimit: MESSAGE_MAX,
    open(ws) {
      const scope = ws.data;
      if (scope.state === "ready") return bridge.attach(ws);
      if (scope.state === "refused") return bridge.attach(ws, scope.reason);
      if (scope.state !== "challenge") return refusePairing(ws);
      scope.timer = setTimeout(() => refusePairing(ws, true), BRIDGE_PAIR_WAIT_MS);
      ws.send(JSON.stringify({
        op: "pair", nonce: scope.server,
        proof: pairingProof(scope.key, "daemon", MODE, scope.client, scope.server),
      }));
    },
    message(ws, raw) {
      const text = String(raw);
      const scope = ws.data;
      if (scope.state === "ready") return bridge.handleMessage(text, ws);
      if (scope.state !== "challenge") return;
      clearTimeout(scope.timer);
      const message = safeParse(text);
      if (message?.op !== "pair" || !pairMatches(message.proof, pairingProof(scope.key, "browser", MODE, scope.client, scope.server))) {
        return refusePairing(ws);
      }
      pairRejected = false;
      pairingWarnings.clear();
      ws.data = { state: "ready" };
      ws.send(JSON.stringify({ op: "paired" }));
      bridge.attach(ws);
    },
    close(ws, code, reason) {
      const scope = ws.data;
      if (scope.state === "ready") bridge.detach(ws, code, reason);
      else if (scope.state === "challenge") {
        clearTimeout(scope.timer);
        if (code === BRIDGE_PAIR_CLOSE || code === BRIDGE_PAIR_TIMEOUT) notePairingFailure(code);
      }
    },
  },
});

// Calls in flight, and why the daemon is stopping once it is: it then
// refuses new calls with 503 (rpc.ts waits for the next daemon and calls
// again) and exits when the calls in flight have finished.
let inFlight = 0;
let stopping: string | null = null;
const idle = new Set<() => void>();

const processId = (value: unknown): number | undefined => typeof value === "number" && Number.isSafeInteger(value) && value > 1 && value <= 0x7fffffff ? value : undefined;
const replDelegations = new Map<string, { caller: number; transport: number; owner: number; unwatch: () => void }>();
// How long a stop waits for the calls in flight. launchd kills the daemon
// 20 s after its SIGTERM (its default ExitTimeOut); a deploy asks by
// /shutdown and can wait longer, for a call that waits on the user's
// Touch ID.
const SIGNAL_DRAIN_MS = 15000;
const SHUTDOWN_DRAIN_MS = 60000;

// idleTimeout 0: Bun's default cut a request its handler had not answered
// within 10 s, so browser extension reload, which waits up to 30 s for the
// extension to connect again, failed as "daemon not reachable" (10-16,
// 10-17). Every route bounds its own wait.
const rpcServer = Bun.serve({
  hostname: "127.0.0.1",
  port: HTTP_PORT,
  idleTimeout: 0,
  async fetch(req, srv) {
    const peerPort = srv.requestIP(req)?.port ?? 0;
    const url = new URL(req.url);
    // A page the reader followed here, by redirect or a rebound name, is
    // never answered (web-api.ts).
    if (req.headers.has(READER_HEADER)) return refuse(req, url);
    if (bridgeDeploy && !browserDeploying()) bridgeDeploy = false;
    if (bridgeDeploy && req.method === "POST" && url.pathname !== "/shutdown") {
      const error = "Harness Browser is being updated; try again once the deployment finishes";
      return Response.json({ ok: false, restarting: true, error, failure: failureOf(new HarnessError("unavailable", error, { effect: "none" })) }, { status: 503 });
    }
    // The agent windows' pages call back from their own origin, which the
    // check below refuses: mission.ts checks its routes itself.
    const page = await missionRoute(req, url);
    if (page) return page;
    const memory = await browserMemoryRoute(req, url);
    if (memory) return memory;
    if (url.pathname === "/search/results" && (stopping || bridgeDeploy)) {
      return Response.json({ error: "The browser daemon is restarting. Try again shortly." }, { status: 503, headers: { "retry-after": "5" } });
    }
    const search = await searchPageRoute(req, url, undefined, (work) => {
      inFlight++;
      void work.then(() => { if (--inFlight === 0) for (const wake of idle) wake(); });
    });
    if (search) return search;
    if (!phoneRequest(req, url) && !allowed(req, url, "local")) return refuse(req, url);
    if (isApiPath(url.pathname)) {
      if (bridgeDeploy || stopping) return Response.json({ error: bridgeDeploy ? "Harness Browser is being updated; try again once the deployment finishes" : `the browser daemon is restarting (${stopping}); try again in a moment` }, { status: 503, headers: { "retry-after": "5" } });
      inFlight++;
      try {
        return await apiRoute(req, url);
      } finally {
        if (--inFlight === 0) for (const wake of idle) wake();
      }
    }
    if (url.pathname === "/health") {
      if (url.searchParams.has("bridge-tabs")) {
        if (!bridgeDeploy || !bridge.connected) return Response.json({ ok: false }, { status: 503 });
        const tabs = await bridge.request("tabs.list", [], undefined, { start: false }).catch(() => null) as TabInfo[] | null;
        if (!Array.isArray(tabs) || tabs.some((tab) => typeof tab?.id !== "number" || tab.partial)) return Response.json({ ok: false }, { status: 503 });
        return Response.json({ ok: true, browserTabs: tabs.length });
      }
      return Response.json({
        ok: true,
        pid: process.pid,
        code: CODE,
        root: ROOT,
        inFlight,
        ...(stopping ? { stopping } : {}),
        // connected, stuck, how long since it answered, each kind's timeouts
        // in a row, its drops by why (bridge.ts); an older daemon sends null
        // while not connected
        extension: bridge.health(),
        ...(BRIDGE_CODE === undefined ? {} : { bridgeCode: BRIDGE_CODE }),
        bridgePairing: fixtureToken !== undefined ? "fixture" : bridge.connected ? "paired" : !pairKeyAvailable || pairRejected ? "mismatch" : "waiting",
        latency: bridge.latency(),
        tools: Object.keys(TOOLS),
        journal: recent(),
      });
    }
    if (url.pathname === "/calls") return Response.json(await lastDay());
    if (url.pathname === "/delegate-repl" && (req.method === "POST" || req.method === "DELETE")) {
      const claimed = await req.json().catch(() => null) as { caller?: unknown; transport?: unknown; proof?: unknown } | null;
      const caller = processId(claimed?.caller), transport = processId(claimed?.transport);
      if (caller === undefined || transport === undefined || !await isCurrentUser(caller) ||
          !ownsLocalSocket(caller, peerPort, srv.port ?? 0)) return refuse(req, url);
      if (req.method === "DELETE") {
        const proof = typeof claimed?.proof === "string" ? claimed.proof : "";
        const grant = replDelegations.get(proof);
        if (grant?.caller === caller && grant.transport === transport) {
          replDelegations.delete(proof);
          grant.unwatch();
        }
        return new Response(null, { status: 204 });
      }
      if (!await isCurrentUser(transport)) return refuse(req, url);
      const owner = await ownerOf(caller);
      if (owner === undefined) return refuse(req, url);
      const proof = randomUUID();
      const unwatch = watchOwner(caller, () => replDelegations.delete(proof));
      replDelegations.set(proof, { caller, transport, owner, unwatch });
      return Response.json({ proof }, { headers: { "cache-control": "no-store" } });
    }
    const routeInput = url.pathname === "/rpc/input";
    if ((url.pathname === "/rpc" || routeInput) && req.method === "POST") {
      if (stopping) {
        const error = `the browser daemon is restarting (${stopping}); try again in a moment`;
        return Response.json({ ok: false, restarting: true, error, failure: failureOf(new HarnessError("unavailable", error, { retryable: true, effect: "none", next: "wait for the daemon to finish restarting" })) }, { status: 503 });
      }
      let body: unknown;
      try { body = await req.json(); } catch {
        const failure = failureOf(new HarnessError("invalid_argument", "bad json"));
        return Response.json({ ok: false, error: failure.message, failure }, { status: 400 });
      }
      const { tool, args, caller, transport, lease, proof, own, model, news, task, verbatim, replWait } = (body ?? {}) as {
        tool?: string; args?: Record<string, unknown>; caller?: unknown; transport?: unknown; lease?: unknown; proof?: unknown;
        own?: unknown; model?: unknown; news?: unknown; task?: unknown; verbatim?: unknown; replWait?: unknown;
      };
      if (!tool) {
        const failure = failureOf(new HarnessError("invalid_argument", "missing tool"));
        return Response.json({ ok: false, error: failure.message, failure }, { status: 400 });
      }
      if (routeInput && (model !== true || (tool !== "click" && tool !== "type"))) {
        const failure = failureOf(new HarnessError("invalid_argument", "input routing takes a model click or type"));
        return Response.json({ ok: false, error: failure.message, failure }, { status: 400 });
      }
      if (task !== undefined && (typeof task !== "string" || task.length === 0)) {
        const failure = failureOf(new HarnessError("invalid_argument", "task must be a nonempty string"));
        return Response.json({ ok: false, error: failure.message, failure }, { status: 400 });
      }
      inFlight++;
      const t = Date.now();
      let owner: number | undefined;
      const referral: { native?: { tab: number; site: string; origin: string; effect: "none" } } = {};
      let reply: ({ ok: true; value: unknown } & typeof referral) | { ok: false; error: string; failure: Failure };
      try {
        // A call works for the agent above its caller, or for the caller
        // itself when it owns its calls: a named REPL session (rpc.ts).
        // news: false leaves the agent's news to a later call (rpc.ts).
        const pid = processId(caller);
        if (tool === "cookies_import" && (pid === undefined || !await isCurrentUser(pid) || !ownsLocalSocket(pid, peerPort, srv.port ?? 0))) {
          throw new HarnessError("blocked", "Safari cookie import needs a verified local caller", { effect: "none" });
        }
        owner = pid === undefined ? undefined : own === true ? pid : await ownerOf(pid);
        const listing = typeof tool === "string" && nameIn(["tabs", "tab_metadata"], tool) !== undefined;
        const connected = transport === undefined ? pid : processId(transport);
        let trustedOwner: number | undefined;
        let leaseUnverified = false;
        if (listing && pid !== undefined && connected !== undefined && await isCurrentUser(connected) && ownsLocalSocket(connected, peerPort, srv.port ?? 0)) {
          if (pid === connected) trustedOwner = owner;
          else if (own === true) {
            const path = leasePath(lease);
            if (path && await isCurrentUser(pid) && ownsLocalListener(pid, path)) trustedOwner = owner;
            else if (path) leaseUnverified = true;
          } else {
            const grant = typeof proof === "string" ? replDelegations.get(proof) : undefined;
            if (grant?.caller === pid && grant.transport === connected && grant.owner === owner) trustedOwner = owner;
          }
        }
        const terminal = trustedOwner !== undefined && connected === pid && own !== true && task === undefined && await isTerminalLogin(trustedOwner);
        const call = () => callTool(tool, tool === "map" ? { ...args, [MAP_SIGNAL]: req.signal } : args ?? {}, model === true, news !== false);
        const dispatch = async () => {
          if (!routeInput) return call();
          try {
            return await routeModelInput(call);
          } catch (e) {
            if (!(e instanceof NativeInputRequired)) throw e;
            referral.native = { tab: e.tab, site: e.site, origin: e.origin, effect: "none" };
            return null;
          }
        };
        const value = await watched(owner, tool, args ?? {}, () => runAs(owner, dispatch, task, verbatim === true, { owner: trustedOwner, terminal }), replWait);
        if (leaseUnverified && tool === "tabs" && value && typeof value === "object") {
          const note = "The lease’s socket could not be verified. Tab addresses omit queries and fragments.";
          reply = { ok: true, value: { ...value, note: "note" in value && typeof value.note === "string" ? `${value.note}; ${note}` : note } };
        } else {
          reply = { ok: true, value, ...referral };
        }
      } catch (e) {
        const failure = failureOf(e, { effectful: affectsPage(tool, args ?? {}) });
        reply = { ok: false, error: failure.message, failure };
      } finally {
        if (--inFlight === 0) for (const wake of idle) wake();
      }
      const text = JSON.stringify(reply);
      logCall({ t, ms: Date.now() - t, owner, task, selfTest: req.headers.get(SELF_TEST_HEADER) === "1", tool: referral.native === undefined ? tool : "input_referral", args: args ?? {}, reply, bytes: Buffer.byteLength(text) });
      return new Response(text, { headers: { "content-type": "application/json;charset=utf-8" } });
    }
    // The caller drains first, then releases the exact resources it was
    // given; a newer call in between invalidates the preparation. A stopping
    // daemon refuses both, as it does /rpc, and the extension asks the next
    // one (omp/index.ts): before 11-06 one could start here and be cut as
    // the daemon stopped (AuditSafariHarness-10).
    if ((url.pathname === "/turn-end/prepare" || url.pathname === "/turn-end") && req.method === "POST") {
      if (stopping) return Response.json({ ok: false, restarting: true, error: `the browser daemon is restarting (${stopping})` }, { status: 503 });
      const body = safeParse(await req.text());
      const owner = body?.owner;
      if (!Number.isInteger(owner) || Number(owner) <= 1) return Response.json({ ok: false, error: "owner must be a process id" }, { status: 400 });
      const task = body?.task;
      if (task !== undefined && (typeof task !== "string" || task.length === 0)) return Response.json({ ok: false, error: "task must be a nonempty string" }, { status: 400 });
      inFlight++;
      try {
        // A release that names no task reaches the tabs no task names
        // (inTurn in owner.ts), not every task's.
        if (url.pathname === "/turn-end/prepare") return Response.json(await prepareTurnEnd(Number(owner), task ?? null, req.signal));
        const prepared = body?.prepared;
        if (!prepared || typeof prepared !== "object" || !("owner" in prepared) || prepared.owner !== owner || !("epoch" in prepared) || typeof prepared.epoch !== "string" || !("tabs" in prepared) || !Array.isArray(prepared.tabs) || !prepared.tabs.every(tab => Number.isInteger(tab) && tab > 0)) {
          return Response.json({ ok: false, error: "a current owned-resource preparation is required" }, { status: 409 });
        }
        return Response.json(await endTurn(Number(owner), prepared as TurnPreparation, task ?? null, req.signal));
      } catch (e) {
        if (req.signal.aborted) return Response.json({ ok: false, error: "turn completion was cancelled" }, { status: 409 });
        // Its tabs are marked done by then, and a later sweep closes them
        // (tools.ts): from 10-30 01:05Z to 01:50Z, while Safari left
        // tabs.list unanswered, every turn end escaped here as Bun's 500.
        const error = e instanceof Error ? e.message : String(e);
        console.error(`[browser-harness] turn end for ${owner} failed: ${error}`);
        return Response.json({ ok: false, error }, { status: 503 });
      } finally {
        if (--inFlight === 0) for (const wake of idle) wake();
      }
    }
    if (url.pathname === "/shutdown" && req.method === "POST") {
      const reason = safeParse(await req.text())?.reason;
      void stop(typeof reason === "string" && reason ? reason : "shutdown requested", SHUTDOWN_DRAIN_MS);
      return Response.json({ ok: true, inFlight });
    }
    // browser extension reload (browser.ts): the reload the bridge gives a
    // stuck extension by itself, asked for now.
    if (url.pathname === "/extension/reload" && req.method === "POST") {
      try {
        return Response.json({ ok: true, value: await bridge.reload() });
      } catch (e) {
        return Response.json({ ok: false, error: e instanceof Error ? e.message : String(e) });
      }
    }
    return new Response("not found", { status: 404 });
  },
});
startBrowserMemory();
const stopPageCacheMaintenance = MODE === "webkit" ? startPageCacheMaintenance() : undefined;

console.log(`[browser-harness] extension ws :${WS_PORT}  rpc http :${HTTP_PORT}`);

async function stop(reason: string, drainMs: number) {
  if (stopping) return;
  stopping = reason;
  const busy = inFlight;
  if (busy > 0) {
    const { promise, resolve } = Promise.withResolvers<void>();
    const timer = setTimeout(resolve, drainMs);
    idle.add(resolve);
    await promise;
    clearTimeout(timer);
  }
  note("stop", { reason, ...(busy ? { finished: busy - inFlight, cut: inFlight } : {}) });
  await stopBrowserMemory();
  await stopPageCacheMaintenance?.();
  await (await savedCleanup)();
  server.stop();
  // A drained call is done before its answer is written: exit once the rpc
  // connections have closed (a call the drain's timeout cut is cut here).
  await rpcServer.stop(inFlight > 0);
  await flushCalls();
  await flushMissionHistory();
  process.exit(0);
}

process.on("SIGINT", () => void stop("SIGINT", SIGNAL_DRAIN_MS));
process.on("SIGTERM", () => void stop("SIGTERM", SIGNAL_DRAIN_MS));
