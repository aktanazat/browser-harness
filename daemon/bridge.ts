// Extension bridge: the daemon's link to the Safari extension's background
// worker over a WebSocket, plus request/response plumbing every verb rides on.
//
// Protocol (JSON over ws):
//   extension -> daemon  {op:"hello", role:"extension", ua, started, closed}
//                        when its page started, and its last socket's close code
//   daemon -> extension  {op:"limit", bytes}  in reply, the most one message
//                        may hold (MESSAGE_MAX)
//   daemon -> extension  {id, op, args}   (op handled by background.js)
//   extension -> daemon  {id, value} | {id, error, failure?}  (failures.ts)
//   extension -> daemon  {op:"ticks", on}  start or stop the tick clock
//   daemon -> extension  {op:"tick"}       every TICK_MS while it runs
//   daemon -> extension  {op:"reload"}     have Safari reload the extension,
//                        stuck (see STUCK_AFTER) or asked to (reload)
//   extension -> daemon  {op:"note", kind, ...}  an event for the journal
//   extension -> daemon  {op:"tab", kind:"replaced", from, to}  Safari swapped a tab
//   extension -> daemon  {op:"tab", kind:"popup", tab, opener, url}  an owned
//                        tab's page opened another outside an action
//   extension -> daemon  {op:"tab", kind:"renumbered", tabs}  each old tab id
//                        and its tab's id now, after the extension reloaded
//   extension -> daemon  {op:"load", url, from, to}  an owned tab loaded a page

import { AsyncLocalStorage } from "node:async_hooks";
import type { TabInfo } from "./tools.ts";
import { note } from "./journal.ts";
import { redactUrl, unsecret } from "./redact.ts";
import { noteLoad } from "./loads.ts";
import { answeredError, HarnessError } from "./failures.ts";
import { currentOwner, currentTask } from "./owner.ts";
import { BROWSER, BROWSER_NAME, browserRunning, WEBKIT, WEBKIT_BRIDGE, WEBKIT_RESTART } from "./front.ts";
import { compatibleWebKitBridge } from "./codehash.ts";

export const DEFAULT_PORT = 37333;

// Both socket ends enforce this limit. A 100 MiB file (DOWNLOAD_MAX in
// content.js) takes about 134 MiB in base64. An oversized message dropped
// the whole connection at Bun's default limit (StormRootCause).
export const MESSAGE_MAX = 160 * 1024 * 1024;

// The clock for hidden tabs the extension keeps running (see "keeping owned
// tabs running" in background.js): Safari holds the extension's own timers
// to four a second, and this one is exact.
const TICK_MS = 50;

// How long a request waits for the extension when none is connected. It
// connects again within a second or two of a daemon restart or an extension
// reload (its retries back off to 10 s at most); a Safari that was not
// running starts hidden and connects in about 5 s.
const CONNECT_MS = 10000;
const PLACEMENT_CONNECT_MS = 60_000;

// How long the connected extension has to answer a ping before a socket
// that opened after it takes its place (see attach).
const ALIVE_MS = 1500;

// Consecutive timeouts are counted per operation; even a late answer can
// clear that operation's count (bridge.safari.ts).
const STUCK_AFTER = 2;

// Adoption after a reconnect can outlast the first tab requests, whose
// timeouts do not count toward a stuck operation (bridge.safari.ts).
const CONNECT_GRACE_MS = 20_000;

// While a kind is stuck its requests do not each wait out their own limit:
// on 10-13 map's opens waited 30 s each all through a storm. A model's call
// has the extension reloaded (healed); the harness's own fail at once
// (extension stuck: …). One goes through each TRIAL_MS to learn whether
// the extension answers again, and its answer ends it.
const TRIAL_MS = 10_000;

// Brief load spikes can clear without a reload, which fails requests in
// flight. A kind stuck for a minute may trigger a reload, within the
// shared budget (bridge.safari.ts).
const RELOAD_AFTER_MS = 60_000;
const RELOADS = 2;
const RELOADS_MS = 600_000;

// A model call can use the shared reload budget before sending. Once a
// reload is requested, wait for the replacement connection (CONNECT_MS).
const RELOADED_MS = 30000;

// What clears a reload the browser did not acknowledge.
const IGNORED_FIX = WEBKIT
  ? WEBKIT_RESTART
  : "quit Safari and open it again (History > Reopen All Windows brings its windows back), or in Safari > Settings > Extensions turn Safari Harness Bridge off and on (turning it on asks for the Mac's password or Touch ID)";

// The extension allows 5 s for tabs.query, then 2.5 s for the front window.
// Wait past that bound so a partial list is not mistaken for a stuck link.
const LIST_MS = 8000;

// A request the extension did not answer within its limit, from a slow
// Safari as from a stuck extension: an open goes on without the tab list
// (spaceWindow in spaces.ts).
export class TimedOut extends Error {}

// Why the extension's socket closed (causeOf), as /health counts it:
// too_large, a message on it was over MESSAGE_MAX; restarted, the daemon had
// it reload, its page went away with Safari still running, or a new socket
// took over; quit, Safari is not running; dropped, anything else.
export type DropCause = "too_large" | "restarted" | "quit" | "dropped";

// A request in flight when its socket closed, and why it closed. It is
// unavailable (failures.ts): a read, done nothing, may go again at once;
// an action may have run. On 11-03 an extension restart answered a read
// "try again" beside retryable false (MineSessionA-7).
class Dropped extends Error {
  readonly code = "unavailable";
  constructor(message: string, readonly why: DropCause) {
    super(message);
  }
}

// Each reads as a drop to map.ts (DISCONNECTED), which reads its pages again.
function droppedMessage(why: DropCause, code: number | undefined, reason: string): string {
  switch (why) {
    case "too_large": return `the Safari extension disconnected before it answered: a message from it was over the ${MESSAGE_MAX / 1024 / 1024} MB its link carries; if this call asks for that much (a large file, a full-page screenshot), ask for less`;
    case "restarted": return "the Safari extension restarted before it answered; try again";
    case "quit": return "the Safari extension disconnected before it answered: Safari quit; the next call starts it again in the background";
    case "dropped": return `the Safari extension disconnected before it answered${code === undefined ? "" : ` (close code ${code}${reason ? `: ${reason}` : ""})`}; try again`;
  }
}

// The requests a drop sends once more, on the socket that takes over
// (again): those that only read, so asking twice is asking once. A relay
// counts by its page op. A full-page shot scrolls the page and a file may
// be one to fetch once, so neither goes again, nor does any action. From
// 10-28 to 10-29 each drop failed 4.6 requests on average (StormRootCause).
const REPEATABLE: Record<string, true> = { "tabs.list": true, "tabs.url": true, probe: true, cookies: true, "cookies.count": true, "windows.resolve": true };
const PAGE_READS: Record<string, true> = { snapshot: true, tabInfo: true, element: true, painted: true, lookalikes: true, netBody: true };

function repeatable(op: string, args: unknown[]): boolean {
  if (op !== "relay") return Object.hasOwn(REPEATABLE, op);
  const [, pageOp, pageArgs] = args;
  if (pageOp !== "extract") return typeof pageOp === "string" && Object.hasOwn(PAGE_READS, pageOp);
  const options = Array.isArray(pageArgs) ? pageArgs[0] : undefined;
  return options?.expand !== true && options?.scroll !== true;
}

// How many requests of each kind a drop failed (a relay by its page op).
function byOp(lost: Pending[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const p of lost) {
    const op = p.asked?.latencyKey ?? "ping";
    counts[op] = (counts[op] ?? 0) + 1;
  }
  return counts;
}

// A tabs.list asked within JOIN_MS of another still unanswered shares its
// answer rather than asking again: on 10-13 the sweep, the agent windows'
// pages, and agents asked over each other, 191 of a storm's 235 timeouts.
// Never one asked before the extension's latest answer (epoch): a caller
// that closed a tab lists the tabs after the close.
const JOIN_MS = 1000;

// The bounds (ms) of /health's counts of how long each kind of request took
// to answer: the daemon log had only timeouts, so no one could say how
// slow tabs.list was on a good day.
const LATENCY_MS = [50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000];

// Minimal structural view of Bun's ServerWebSocket so the bridge stays
// testable without a live server.
export type ExtSocket = {
  send(data: string): void | number;
  close(code?: number, reason?: string): void;
};

function sendOn(sock: ExtSocket, data: string): boolean {
  try { return sock.send(data) !== 0; } catch { return false; }
}

// start: whether a request may start a Safari the user quit (socket). Work
// no caller asked for (sweeps, the keeper, the pages' polls) never may.
export type RequestOptions = { start?: boolean };

type WireMessage = {
  id?: string | number;
  op?: string;
  args?: unknown[];
  value?: unknown;
  error?: unknown;
  // the Safari call a page gave up on (bounded in background.js)
  phase?: unknown;
  ua?: string;
  role?: string;
  started?: unknown;
  closed?: unknown;
  code?: unknown;
  on?: boolean;
  windowPlacement?: unknown;
  draftCheckpoint?: unknown;
  kind?: unknown;
  from?: unknown;
  to?: unknown;
  tab?: unknown;
  opener?: unknown;
  url?: unknown;
  tabs?: unknown;
  revision?: unknown;
  presentation?: unknown;
};

function asWire(raw: string): WireMessage | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object") return parsed as WireMessage;
    return null;
  } catch {
    return null;
  }
}

// A change to the agents' tabs the extension saw (see continuity.ts).
export type TabEvent =
  | { kind: "replaced"; from: number; to: number }
  | { kind: "popup"; tab: number; opener: number; url: string }
  | { kind: "renumbered"; tabs: Map<number, number> };

function tabEvent(m: WireMessage): TabEvent | null {
  const isId = (v: unknown): v is number => Number.isSafeInteger(v);
  if (m.kind === "replaced" && isId(m.from) && isId(m.to)) return { kind: "replaced", from: m.from, to: m.to };
  if (m.kind === "popup" && isId(m.tab) && isId(m.opener)) return { kind: "popup", tab: m.tab, opener: m.opener, url: typeof m.url === "string" ? m.url : "" };
  if (m.kind === "renumbered" && m.tabs && typeof m.tabs === "object") {
    const tabs = new Map<number, number>();
    for (const [from, to] of Object.entries(m.tabs)) if (isId(Number(from)) && isId(to)) tabs.set(Number(from), to);
    return { kind: "renumbered", tabs };
  }
  return null;
}

type Pending = {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  // a ping's time limit; a request's are its callers' (Asked)
  timer?: Timer;
  // the socket the request went out on: only that extension can answer it
  sock: ExtSocket;
  asked?: Asked;
};

// A request on the wire and the callers waiting on it, each until its own
// limit: one, or each tabs.list caller that shared it (JOIN_MS). It ends
// unanswered once the last of them gives up; ms is the longest limit, and
// latencyKey what its answer's time counts under (a relay by its page op).
type Opening = { args: unknown[]; owner?: number; task?: string };
type Asked = { id: string; op: string; latencyKey: string; detail: Record<string, unknown>; sock: ExtSocket; sent: number; epoch: number; ms: number; waiters: Set<Waiter>; opens?: Opening };
type Waiter = { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: Timer };

// One kind of request's timeouts in a row on the connected extension: how
// many, since when it was asked through them, when the latest came, the
// ids of those an answer may still come for, and when one may go as the
// trial while it is stuck (Infinity while one waits).
type Run = { misses: number; since: number; last: number; ids: Set<string>; trial: number };

// What a socket last said about itself: its user agent, when its page
// started and the code its last socket closed with, whether it wants
// ticks, and the new ids a reload gave the tabs. A socket waiting to take
// over is heard only once it has.
type Said = { ua?: string; started?: number; closed?: number; code?: string; ticks: boolean; windowPlacement?: boolean; draftCheckpoint?: boolean; renumbered?: Extract<TabEvent, { kind: "renumbered" }> };

// The requests a tab's page answers, the tab first among their arguments:
// its content script (relay), its own world's script (evalPage),
// its dialogs, and its frames (probe). Each answer has what the harness
// typed there as a secret cut (redact.ts): a request log, a console, and
// the page's own script answer here without passing content.js's cut.
const FROM_TAB: Record<string, true> = { relay: true, evalPage: true, dialogs: true, probe: true };

// The requests whose time is a page's or a site's, not the extension's: a
// tab's requests (including screenshots, resize, and storage and cookie
// writes) wait on a page a dialog can hold, and fetchFile on a server.
// Their timeouts make no kind stuck.
const ELSEWHERE: Record<string, true> = { ...FROM_TAB, shot: true, "window.resizeOwned": true, "storage.clear": true, "cookies.writeVerified": true, fetchFile: true };
// An answer that took this long from the extension itself is noted: the
// log held only timeouts, so no one could say which kinds were slow
// (DaemonLogs).
const SLOW_ANSWER_MS = 5000;
// Opens and navigations answer once their page has loaded, waiting on it
// up to this long (extension/background.js, tabs.open and tabs.navigate):
// that wait is the page's, so only time past it counts as slow. From 11-21
// to 11-23, 142 of 146 slow notes were opens and navigations of 5.0-20.1 s,
// while a local page opened in 60-80 ms and navigated in 11-57 ms.
const PAGE_WAIT_MS: Record<string, number> = { "tabs.open": 15000, "tabs.navigate": 20000 };
function canLeaveOwnedTab(op: string, args: unknown[]): boolean {
  return op === "windows.open" || (op === "tabs.open" && args[3] === true);
}

function needsWindowPlacement(op: string, args: unknown[]): boolean {
  return Boolean(op === "windows.open" ? args[2] : op === "window.resizeOwned" && args[3]);
}

function placementUnavailable(): HarnessError {
  return new HarnessError("unavailable", "The browser extension is not ready to place a hidden window; no window was opened.", {
    effect: "none",
    next: "run browser doctor to check the extension before trying again",
  });
}

export type Presentation = {
  tab: number;
  ended: AbortSignal;
  inspect(): Promise<TabInfo | undefined>;
  close(): Promise<void>;
};

export class Bridge {
  private sock: ExtSocket | null = null;
  private seq = 0;
  private presentations = new Map<string, { tab: number; end: AbortController }>();

  async present(tab: number, takeOver = false): Promise<Presentation> {
    const id = crypto.randomUUID();
    const end = new AbortController();
    this.presentations.set(id, { tab, end });
    const ask = (show: boolean | null) => this.request("native.show", [tab, show, id, takeOver], 5_000) as Promise<{ shown: boolean; tab?: TabInfo }>;
    let hiding: Promise<void> | undefined;
    const close = async () => {
      if (!this.presentations.has(id)) return;
      hiding ??= ask(false).then(({ shown }) => {
        if (shown) throw new Error("the tab is still shown");
        this.presentations.delete(id);
        end.abort("returned");
      }).finally(() => { hiding = undefined; });
      await hiding;
    };
    try {
      const opened = await ask(true);
      if (!opened.tab) throw new Error("that tab is gone");
      if (!opened.shown && !end.signal.aborted) throw new Error("the tab is already shown for another handoff");
      return { tab, ended: end.signal, inspect: async () => {
        const now = await ask(null);
        if (now.shown && !end.signal.aborted) return now.tab;
        this.presentations.delete(id);
        end.abort(now.tab ? "dismissed" : "closed");
      }, close };
    } catch (error) {
      await close().catch(() => this.presentations.delete(id));
      throw error;
    }
  }
  private pending = new Map<string, Pending>();
  // An unanswered owned open stays eligible for cleanup until its socket ends.
  private abandoned = new Map<string, Opening & { op: string; sock: ExtSocket }>();
  private ticker: Timer | undefined;
  private waiting = new Set<() => void>(); // requests waiting for a socket, and a reload for the next one
  private waitingForHello = new Set<() => void>();
  // Sockets that opened while another was connected, each waiting to learn
  // whether that one still answers.
  private candidates = new Set<ExtSocket>();
  private said = new WeakMap<ExtSocket, Said>();
  // A copy that keeps retrying is refused twice a second: noted once.
  private refusing = false;
  private refusedOther = false;
  // The connected extension's answers, for telling when a kind of request
  // is stuck on it: when it last answered anything, each kind's timeouts in
  // a row, and when the daemon asked it to reload itself, the latest last.
  // An answer can change what tabs.list says, so a list asked after one
  // shares none asked before (epoch, listing).
  private answeredAt = 0;
  // when the extension last answered a request Safari's own tab and window
  // calls carry (not ELSEWHERE): it is not stuck then, Safari is slow
  private safariAnsweredAt = 0;
  private runs = new Map<string, Run>();
  private reloads: number[] = [];
  private epoch = 0;
  private listing: Asked | undefined;
  // how long the extension took over each kind of request (LATENCY_MS)
  private answeredIn = new Map<string, number[]>();
  // A model's call (healing) and how long it waited on a reload; the reload
  // the calls that meet a stuck kind wait on together.
  private healer = new AsyncLocalStorage<{ reloadedMs?: number }>();
  private reloading: Promise<ExtSocket> | null = null;
  // When the daemon had each socket reload (askReload), whose close is then
  // a restart; how many times the link dropped since the daemon started, by
  // why; and when the connected extension's page started, to tell a new one by.
  private reloaded = new WeakMap<ExtSocket, number>();
  private drops: Partial<Record<DropCause, number>> = {};
  private pageStarted: number | undefined;
  public extensionInfo: { ua?: string; connectedAt?: number; started?: number; closed?: number; code?: string; windowPlacement?: boolean; draftCheckpoint?: boolean } | null = null;
  public requireWebKitProtocol = false;
  public onTab: (event: TabEvent) => void = () => {};
  public onMemory: (tab: number, url: string, revision: number) => void = () => {};
  public onConnect: () => void = () => {};
  public onDrop: (drop: { cause: DropCause; code?: number; lost: number }) => void = () => {};
  public onLateOpen: (op: string, args: unknown[], value: unknown, context: Pick<Opening, "owner" | "task">) => void = () => {};

  constructor(private readonly aliveMs = ALIVE_MS) {}

  get connected(): boolean {
    return this.sock !== null;
  }

  // A socket that opens while another is connected is the same extension
  // again, its old socket dead without the daemon noticing (it reloaded),
  // or a second copy of it: Safari runs one inside each WebDriver session,
  // as Apple's safaridriver opens, and that copy sees none of the user's
  // windows. The newest socket used to win, so the two copies took it from
  // each other twice a second for as long as the session lasted. The
  // connected one keeps it while it answers a ping. A ping under load says
  // nothing about which copy is the user's, so a copy from a Safari
  // launched for automation (automation.ts) is refused outright (10-17);
  // 4002 tells it to stop trying (background.js). So is the extension of
  // the browser the harness does not drive now (front.ts drivenExtension),
  // with 4003: it tries again seldom, for a `browser mode` that switches.
  attach(sock: ExtSocket, refused?: "automation" | "other browser") {
    if (refused === "automation") {
      note("connect", { refused: "a copy of the extension in a Safari launched for automation, which sees none of the user's windows" });
      sock.close(4002, "this Safari was launched for automation");
      return;
    }
    if (refused === "other browser") {
      if (!this.refusedOther) note("connect", { refused: "the extension of the browser the harness does not drive" });
      this.refusedOther = true;
      sock.close(4003, "the harness drives the other browser");
      return;
    }
    const old = this.sock;
    if (old === sock) return;
    if (old === null) return this.take(sock);
    this.candidates.add(sock);
    void this.answers(old).then((alive) => {
      if (!this.candidates.delete(sock)) return; // it closed meanwhile
      if (this.sock !== old) return this.attach(sock); // judged against the one connected now
      if (!alive) return this.take(sock);
      if (!this.refusing) note("connect", { refused: "another copy of the extension is connected and answering" });
      this.refusing = true;
      this.said.delete(sock);
      sock.close(4001, "another Safari Harness extension is connected");
    });
  }

  // What the old socket was asked it will never answer, so those requests
  // fail now, not at their limit, and those that only read go again on the
  // new one (again).
  private take(sock: ExtSocket) {
    const old = this.sock;
    const said = this.said.get(sock);
    this.sock = sock;
    this.refusing = false;
    this.answeredAt = Date.now();
    this.runs.clear();
    this.extensionInfo = { connectedAt: Date.now() };
    this.ticks(said?.ticks ?? false);
    if (said?.renumbered) this.onTab(said.renumbered);
    this.onConnect();
    if (old) {
      const lost = this.lose(old);
      this.fail(lost, "restarted", undefined, "");
      this.dropped("restarted", undefined, lost);
      try { old.close(1001, "browser bridge replaced"); } catch {}
      note("connect", { replaced: true, ...(lost.length > 0 ? { unanswered: byOp(lost) } : {}) });
    } else note("connect");
    if (said) this.hello(said);
    for (const wake of this.waiting) wake();
  }

  // What the connected extension said in its hello, for /health. A page
  // that started since the last one's is noted: Safari loaded the extension
  // again, where a socket that dropped keeps its page.
  private hello(said: Said) {
    this.extensionInfo = { ...this.extensionInfo, ua: said.ua, started: said.started, closed: said.closed, code: said.code, windowPlacement: said.windowPlacement, draftCheckpoint: said.draftCheckpoint };
    if (said.windowPlacement !== undefined) for (const wake of this.waitingForHello) wake();
    if (said.started === undefined) return;
    if (this.pageStarted !== undefined && said.started !== this.pageStarted) note("restarted", { started: new Date(said.started).toISOString() });
    this.pageStarted = said.started;
  }

  // Whether sock answers a ping within aliveMs. An error is an answer too:
  // a build without ping is still connected.
  private answers(sock: ExtSocket): Promise<boolean> {
    const id = `d${++this.seq}`;
    const { promise, resolve } = Promise.withResolvers<boolean>();
    const timer = setTimeout(() => {
      this.pending.delete(id);
      resolve(false);
    }, this.aliveMs);
    this.pending.set(id, { resolve: () => resolve(true), reject: () => resolve(true), timer, sock });
    if (!sendOn(sock, JSON.stringify({ id, op: "ping", args: [] }))) {
      clearTimeout(timer);
      this.pending.delete(id);
      resolve(false);
    }
    return promise;
  }

  // A socket closed, with Bun's code and reason (main.ts). Only the current
  // one takes the connection with it; an old one closing after its
  // replacement leaves the new one alone. What it was asked fails saying
  // why it closed (causeOf), and the journal notes how long it lived.
  detach(sock: ExtSocket, code?: number, reason = "") {
    this.candidates.delete(sock);
    this.said.delete(sock);
    const lost = this.lose(sock);
    const current = this.sock === sock;
    if (!current && lost.length === 0) return;
    const lived = Date.now() - (this.extensionInfo?.connectedAt ?? Date.now());
    if (current) {
      this.sock = null;
      this.runs.clear();
      this.extensionInfo = null;
      this.ticks(false);
    }
    void this.causeOf(sock, code, reason).then((why) => {
      this.fail(lost, why, code, reason);
      if (!current) return;
      this.dropped(why, code, lost);
      note("disconnect", { ...(code === undefined ? {} : { code }), ...(reason ? { reason } : {}), cause: why, livedMs: lived, ...(lost.length > 0 ? { unanswered: byOp(lost) } : {}) });
    });
  }

  // called by the server for every inbound frame on an extension socket
  handleMessage(raw: string, from: ExtSocket | null = this.sock) {
    if (!from) return;
    const active = from === this.sock;
    if (!active && !this.candidates.has(from)) return;
    const msg = asWire(raw);
    if (!msg) return;
    if (msg.op === "ping") { sendOn(from, '{"op":"pong"}'); return; }
    if (msg.op === "hello" || msg.op === "ticks") {
      const said = this.said.get(from) ?? { ticks: false };
      if (msg.op === "hello") {
        said.ua = msg.ua;
        said.started = typeof msg.started === "number" ? msg.started : undefined;
        said.closed = typeof msg.closed === "number" ? msg.closed : undefined;
        said.code = typeof msg.code === "string" && /^(?:[1-9]\d*:)?[0-9a-f]{16}$/.test(msg.code) ? msg.code : undefined;
        said.windowPlacement = msg.windowPlacement === true;
        said.draftCheckpoint = msg.draftCheckpoint === true;
        sendOn(from, JSON.stringify({ op: "limit", bytes: MESSAGE_MAX, pong: true }));
      } else said.ticks = msg.on === true;
      this.said.set(from, said);
      if (!active) return;
      if (msg.op === "hello") this.hello(said);
      else this.ticks(said.ticks);
      return;
    }
    if (msg.op === "tab") {
      if (!active && msg.kind !== "renumbered") return;
      const event = tabEvent(msg);
      if (!event) return;
      if (!active && event.kind === "renumbered") {
        const said = this.said.get(from) ?? { ticks: false };
        if (said.renumbered) {
          for (const [old, next] of event.tabs) said.renumbered.tabs.set(old, next);
        } else said.renumbered = event;
        this.said.set(from, said);
        return;
      }
      this.epoch++;
      this.onTab(event);
      return;
    }
    if (!active) return;
    if (msg.op === "presentationEnded") {
      const id = msg.presentation;
      const view = typeof id === "string" ? this.presentations.get(id) : undefined;
      if (typeof id === "string" && view && view.tab === msg.tab) {
        this.presentations.delete(id);
        view.end.abort(msg.kind === "closed" || msg.kind === "takenOver" ? msg.kind : "dismissed");
      }
      return;
    }
    if (msg.op === "memory") {
      if (typeof msg.tab === "number" && Number.isSafeInteger(msg.tab) && typeof msg.url === "string" && msg.url.length <= 4096 && typeof msg.revision === "number" && Number.isSafeInteger(msg.revision) && msg.revision >= 0) this.onMemory(msg.tab, msg.url, msg.revision);
      return;
    }
    if (msg.op === "note" && typeof msg.kind === "string") {
      note(msg.kind, Object.fromEntries(Object.entries(msg).filter(([k]) => k !== "op" && k !== "kind")));
      return;
    }
    if (msg.op === "load") {
      if (typeof msg.url === "string" && typeof msg.from === "number" && Number.isFinite(msg.from) && typeof msg.to === "number" && Number.isFinite(msg.to) && msg.from <= msg.to) {
        this.epoch++;
        noteLoad({ from: msg.from, to: msg.to, urls: [msg.url] });
      }
      return;
    }
    if (msg.id === undefined) return;
    const key = String(msg.id);
    const p = this.pending.get(key);
    if (p && p.sock !== from) return;
    // an answer the daemon gave up on still shows the extension answers; a
    // Safari call the page gave up on shows only that its page runs
    const safariSilent = msg.phase !== undefined;
    if (!safariSilent) this.heard(key, p?.asked, msg.error === undefined);
    if (!p) {
      const gave = this.abandoned.get(key);
      if (!gave || gave.sock !== from) return;
      this.abandoned.delete(key);
      if (msg.error === undefined) this.onLateOpen(gave.op, gave.args, msg.value, gave);
      return;
    }
    this.pending.delete(key);
    clearTimeout(p.timer);
    // a typed refusal may name the address of the link it did not click
    if (msg.error !== undefined) p.reject(answeredError(redactUrl(String(msg.error)), msg.failure));
    else p.resolve(msg.value);
    if (safariSilent && p.asked) this.unanswered(p.asked);
  }

  // Takes sock's requests off the wire: it will answer none of them.
  private lose(sock: ExtSocket): Pending[] {
    const lost: Pending[] = [];
    for (const [key, p] of this.pending) {
      if (p.sock !== sock) continue;
      this.pending.delete(key);
      clearTimeout(p.timer);
      lost.push(p);
    }
    for (const [key, gave] of this.abandoned) if (gave.sock === sock) this.abandoned.delete(key);
    return lost;
  }

  private fail(lost: Pending[], why: DropCause, code: number | undefined, reason: string) {
    const message = droppedMessage(why, code, reason);
    for (const p of lost) p.reject(new Dropped(message, why));
  }

  private dropped(why: DropCause, code: number | undefined, lost: Pending[]) {
    this.drops[why] = (this.drops[why] ?? 0) + 1;
    this.onDrop({ cause: why, ...(code === undefined ? {} : { code }), lost: lost.length });
  }

  // Why sock closed. Bun closes at a message over MESSAGE_MAX with 1006 and
  // its reason (StormRootCause). A page going away (1001) or a socket cut
  // (1006) means Safari quit if it no longer runs; a page going away while
  // it does means Safari loaded the extension again.
  private async causeOf(sock: ExtSocket, code: number | undefined, reason: string): Promise<DropCause> {
    if (code === 1009 || reason === "Received too big message") return "too_large";
    if (this.reloaded.has(sock)) return "restarted";
    if (code !== 1001 && code !== 1005 && code !== 1006) return "dropped";
    if (!await browserRunning().catch(() => true)) return "quit";
    return code === 1001 ? "restarted" : "dropped";
  }

  private ticks(on: boolean) {
    clearInterval(this.ticker);
    this.ticker = on ? setInterval(() => { if (this.sock) sendOn(this.sock, '{"op":"tick"}'); }, TICK_MS) : undefined;
  }

  // The extension's socket, waiting for one when there is none. With the
  // extension gone, it is reconnecting, Safari has quit, or the extension is
  // off. A quit Safari starts again hidden, without taking the screen; an
  // agent that got only "not connected" once spent 2 min before anyone
  // opened it. Without start (timer, keeper, and page work), no socket
  // fails at once: the user may have quit Safari since that work looked
  // (connected), and only a caller's own call may start it again.
  private async socket(start: boolean, placement: boolean, hello: boolean): Promise<ExtSocket> {
    let running = true;
    if (!this.sock) {
      if (!start) throw new Error(`${BROWSER_NAME} extension not connected`);
      const taken = this.taken(CONNECT_MS);
      running = await browserRunning();
      // Harness Browser runs as its bridge's child, so its launchd job
      // starts both; Safari opens hidden.
      if (!running && !this.sock) {
        Bun.spawn(WEBKIT ? ["launchctl", "kickstart", `gui/${process.getuid?.() ?? 501}/${WEBKIT_BRIDGE}`] : ["open", "-g", "-j", "-b", BROWSER], { stdout: "ignore", stderr: "ignore" });
      }
      await taken;
    }
    if (this.sock && start && (placement && this.extensionInfo?.windowPlacement === undefined || hello && this.said.get(this.sock)?.windowPlacement === undefined)) {
      await this.taken(PLACEMENT_CONNECT_MS, this.waitingForHello);
    }
    if (this.sock) {
      if (placement && this.extensionInfo?.windowPlacement !== true) throw placementUnavailable();
      return this.sock;
    }
    throw new Error(running
      ? WEBKIT
        ? `Harness Browser's bridge is not connected: ${WEBKIT_RESTART}`
        : "Safari extension not connected — run browser doctor to check Safari Harness Bridge"
      : `${BROWSER_NAME} was not running: it is starting in the background, and its extension did not connect within ${CONNECT_MS / 1000} s; try again`);
  }

  // Waits for a new socket, or for the active socket to advertise placement.
  private async taken(ms: number, waiting = this.waiting): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    const timer = setTimeout(resolve, ms);
    waiting.add(resolve);
    await promise;
    clearTimeout(timer);
    waiting.delete(resolve);
  }

  async request(op: string, args: unknown[] = [], timeoutMs = op === "tabs.list" ? LIST_MS : 30000, { start = true }: RequestOptions = {}): Promise<unknown> {
    const versioned = this.requireWebKitProtocol && (op === "native.show" || op === "native.showKept" || op === "cookies.import");
    const sock = await this.socket(start, needsWindowPlacement(op, args), versioned);
    if (versioned) {
      const hello = this.said.get(sock);
      if (hello?.windowPlacement === undefined) {
        throw new HarnessError("unavailable", "Harness Browser's bridge did not report its version", { effect: "none", retryable: true });
      }
      if (!compatibleWebKitBridge(hello.code)) {
        throw new HarnessError("unavailable", "Harness Browser's bridge is from another release", {
          effect: "none", next: "once its tabs are closed, run scripts/dev-install.sh again",
        });
      }
    }
    const reads = repeatable(op, args);
    const answer = this.ask(sock, op, args, timeoutMs).catch((e: unknown) => {
      if (!reads || !(e instanceof Dropped) || e.why === "quit") throw e;
      return this.again(e, op, args, timeoutMs);
    });
    if (!Object.hasOwn(FROM_TAB, op)) return answer;
    const tab = Number(args[0]);
    return answer.then((v) => unsecret(tab, v), (e: unknown) => {
      if (e instanceof Error) e.message = String(unsecret(tab, e.message));
      throw e;
    });
  }

  // A request that only reads (REPEATABLE), in flight when the link
  // dropped, goes once more on the socket that takes over within
  // CONNECT_MS, never starting Safari: timer work must not (sweepOnce in
  // tools.ts). With none, it fails saying why the link dropped.
  private async again(dropped: Dropped, op: string, args: unknown[], timeoutMs: number): Promise<unknown> {
    if (!this.sock) await this.taken(CONNECT_MS);
    if (!this.sock) throw dropped;
    return this.ask(this.sock, op, args, timeoutMs);
  }

  // Whether a kind of request is stuck on the connected extension.
  get stuck(): boolean {
    return [...this.runs.values()].some((r) => r.misses >= STUCK_AFTER);
  }

  // The extension as /health tells it (main.ts): connected or not, stuck or
  // not, how long since it last answered anything, each kind of request's
  // timeouts in a row, and how many times its link dropped since the daemon
  // started, by why; while connected, its user agent, when it connected,
  // when its page started, and the code its socket before closed with.
  health(): { connected: boolean; stuck: boolean; reloadIgnored: boolean; sinceAnswerMs: number | null; timeouts: Record<string, number>; drops: Partial<Record<DropCause, number>>; ua?: string; connectedAt?: number; started?: number; closed?: number; code?: string } {
    return {
      connected: this.sock !== null,
      stuck: this.stuck,
      reloadIgnored: this.reloadIgnored(Date.now()),
      sinceAnswerMs: this.sock === null ? null : Date.now() - this.answeredAt,
      timeouts: Object.fromEntries([...this.runs].map(([op, r]) => [op, r.misses])),
      drops: { ...this.drops },
      ...this.extensionInfo,
    };
  }

  // Safari ignored the reload: RELOADED_MS after the connected socket was
  // asked to reload it is still open, a kind is stuck, and nothing it sent
  // since the ask was an answer (a Safari call its page gave up on is none).
  // Another reload goes the same unheard way, so none goes until a new
  // socket connects or the extension answers anything again.
  private reloadIgnored(now: number): boolean {
    const asked = this.sock ? this.reloaded.get(this.sock) : undefined;
    return asked !== undefined && now - asked >= RELOADED_MS && this.stuck && this.answeredAt <= asked;
  }

  // How long each kind of request took to answer since the daemon started:
  // for each, how many answers came within each of boundsMs, and last how
  // many took longer. A relay counts by its page op.
  latency(): { boundsMs: number[]; ops: Record<string, number[]> } {
    return { boundsMs: LATENCY_MS, ops: Object.fromEntries(this.answeredIn) };
  }

  // Sends op on sock, or has a tabs.list caller share one asked within
  // JOIN_MS; the caller waits until timeoutMs. A stuck kind's request fails
  // at once, but for one each TRIAL_MS.
  private ask(sock: ExtSocket, op: string, args: unknown[], timeoutMs: number): Promise<unknown> {
    if (needsWindowPlacement(op, args) && (sock !== this.sock || this.extensionInfo?.windowPlacement !== true)) throw placementUnavailable();
    const now = Date.now();
    const list = op === "tabs.list" && args.length === 0;
    const run = this.runs.get(op);
    const shared = this.listing;
    if (run && run.misses >= STUCK_AFTER) {
      if (now < run.trial) return this.healed(sock, op, args, timeoutMs, run, now);
      run.trial = Infinity;
    } else if (list && shared && shared.sock === sock && shared.epoch === this.epoch && now - shared.sent <= JOIN_MS && this.pending.has(shared.id)) {
      return this.wait(shared, timeoutMs);
    }
    const id = `d${++this.seq}`;
    const relay = op === "relay";
    const asked: Asked = { id, op, latencyKey: relay ? `relay ${String(args[1])}` : op, detail: relay ? { tab: args[0], dom: args[1] } : {}, sock, sent: now, epoch: this.epoch, ms: 0, waiters: new Set(), ...(canLeaveOwnedTab(op, args) ? { opens: { args, owner: currentOwner(), task: currentTask() } } : {}) };
    const each = (settle: (w: Waiter) => void) => {
      for (const w of asked.waiters) {
        clearTimeout(w.timer);
        settle(w);
      }
      asked.waiters.clear();
    };
    // The caller waits before the request goes out: an answer may come
    // inside send (a test's extension answers there).
    const answer = this.wait(asked, timeoutMs);
    if (list) this.listing = asked;
    this.pending.set(id, { resolve: (v) => each((w) => w.resolve(v)), reject: (e) => each((w) => w.reject(e)), sock, asked });
    try {
      if (sock.send(JSON.stringify({ id, op, args })) === 0)
        throw new HarnessError("unavailable", "the browser bridge could not take the request", { effect: "none", retryable: true });
    } catch (e) {
      this.pending.delete(id);
      each((w) => w.reject(e instanceof Error ? e : new Error(String(e))));
    }
    return answer;
  }

  private wait(asked: Asked, timeoutMs: number): Promise<unknown> {
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    asked.ms = Math.max(asked.ms, timeoutMs);
    const waiter: Waiter = {
      resolve,
      reject,
      timer: setTimeout(() => {
        asked.waiters.delete(waiter);
        if (!this.pending.has(asked.id)) {
          reject(new Dropped(droppedMessage("dropped", undefined, ""), "dropped"));
          return;
        }
        reject(new TimedOut(`extension request ${asked.op} timed out after ${timeoutMs}ms`));
        if (asked.waiters.size === 0) {
          if (asked.opens) this.abandoned.set(asked.id, { ...asked.opens, op: asked.op, sock: asked.sock });
          this.unanswered(asked);
        }
      }, timeoutMs),
    };
    asked.waiters.add(waiter);
    return promise;
  }

  // The connected extension answered request id (asked, unless the daemon
  // had given up on it): any answer, a late one or an error too, ends its
  // kind's run of timeouts.
  private heard(id: string, asked: Asked | undefined, ok: boolean) {
    const now = Date.now();
    this.answeredAt = now;
    if (asked !== this.listing) this.epoch++;
    const op = asked?.op ?? [...this.runs].find(([, r]) => r.ids.has(id))?.[0];
    if (op !== undefined && !Object.hasOwn(ELSEWHERE, op)) this.safariAnsweredAt = now;
    const run = op === undefined ? undefined : this.runs.get(op);
    if (op !== undefined && run) {
      this.runs.delete(op);
      if (run.misses >= STUCK_AFTER) note("unstuck", { op, ms: now - run.since });
    }
    if (!asked || !ok) return;
    const ms = now - asked.sent;
    const counts = this.answeredIn.get(asked.latencyKey) ?? Array<number>(LATENCY_MS.length + 1).fill(0);
    const within = LATENCY_MS.findIndex((bound) => ms <= bound);
    counts[within === -1 ? LATENCY_MS.length : within]++;
    this.answeredIn.set(asked.latencyKey, counts);
    if (ms > SLOW_ANSWER_MS + (PAGE_WAIT_MS[asked.op] ?? 0) && !Object.hasOwn(ELSEWHERE, asked.op)) note("slow", { op: asked.op, ms });
  }

  // No one waits on request asked any longer, and the extension never
  // answered it. Its kind's run grows: stuck, its requests fail at once
  // (ask), and stuck a while, the extension is asked to reload itself.
  private unanswered(asked: Asked) {
    this.pending.delete(asked.id);
    const now = Date.now();
    note("timeout", { op: asked.op, ...asked.detail, ms: asked.ms });
    if (asked !== this.listing) this.epoch++;
    if (asked.sock !== this.sock || Object.hasOwn(ELSEWHERE, asked.op)) return;
    if (asked.sent - (this.extensionInfo?.connectedAt ?? 0) < CONNECT_GRACE_MS) return;
    const run = this.runs.get(asked.op) ?? { misses: 0, since: asked.sent, last: now, ids: new Set<string>(), trial: 0 };
    // asked again after a quiet spell: time no one asked is not time the
    // extension failed to answer
    if (asked.sent - run.last > RELOAD_AFTER_MS) run.since = asked.sent;
    run.misses++;
    run.last = now;
    run.ids.add(asked.id);
    run.trial = now + TRIAL_MS;
    this.runs.set(asked.op, run);
    if (run.misses === STUCK_AFTER) note("stuck", { op: asked.op, ms: now - run.since });
    const reloaded = this.reloads.at(-1) ?? -Infinity;
    this.reloads = this.reloads.filter((t) => now - t < RELOADS_MS);
    if (run.misses < STUCK_AFTER || now - Math.max(run.since, reloaded) < RELOAD_AFTER_MS || this.reloads.length >= RELOADS || this.reloaded.has(asked.sock)) return;
    if (this.safariSlow(run)) {
      if (run.misses === STUCK_AFTER) note("safari slow", { op: asked.op, answeredMsAgo: now - this.safariAnsweredAt });
      return;
    }
    this.reloads.push(now);
    this.askReload(asked.sock, `${asked.op} went unanswered for ${Math.round((now - run.since) / 1000)} s, ${run.misses} requests in a row`);
  }

  // The extension answered a call of Safari's tabs or windows since run
  // began: it is running, and Safari is what is slow (a page or a sheet
  // holding its main thread, too many tabs), which a reload does not cure.
  // On 11-16 three reloads in such stalls each took the link away for 7 to
  // 10 minutes, until Safari was free (a client certificate sheet
  // cancelled) or quit; reloads on 10-13, when nothing but pages answered,
  // ended the stall in 10 s.
  private safariSlow(run: Run): boolean {
    return this.safariAnsweredAt >= run.since;
  }

  // Safari unloads the extension and loads it again (background.js): its
  // socket closes, failing what it was asked, and a new one connects.
  private askReload(sock: ExtSocket, why: string) {
    if (!sendOn(sock, '{"op":"reload"}')) return;
    note("reload", { why });
    this.reloaded.set(sock, Date.now());
  }

  // Has the extension on sock reload (askReload) and waits for it to
  // connect again: its new socket, or an error after RELOADED_MS.
  private async reconnect(sock: ExtSocket, why: string): Promise<ExtSocket> {
    this.askReload(sock, why);
    await this.taken(RELOADED_MS);
    if (this.sock && this.sock !== sock) return this.sock;
    throw new Error(this.sock === sock
      ? `the extension did not reload within ${RELOADED_MS / 1000} s: Safari ignored it; ${IGNORED_FIX}`
      : `the extension reloaded but did not connect again within ${RELOADED_MS / 1000} s; run browser doctor for the fix`);
  }

  // A request of a kind stuck now (ask). In a model's call (healing) the
  // extension reloads, once for every call that meets a stuck kind
  // meanwhile and at most RELOADS times in RELOADS_MS, its own reloads
  // (unanswered) counted, and the request goes out once it is back; the
  // call learns how long it waited. Otherwise the request fails at once.
  private healed(sock: ExtSocket, op: string, args: unknown[], timeoutMs: number, run: Run, now: number): Promise<unknown> {
    const heal = this.healer.getStore();
    const stuck = `extension stuck: the Safari extension has answered none of the last ${run.misses} ${op} requests (for ${Math.round((now - run.since) / 1000)} s)`;
    if (this.reloadIgnored(now)) throw new Error(`${stuck}, and Safari ignored its reload; ${IGNORED_FIX}`);
    if (!heal) throw new Error(`${stuck}; try again in a minute`);
    if (!this.reloading) {
      if (this.safariSlow(run)) throw new Error(`${stuck}, while it answered Safari's other tab calls: Safari itself is slow (a page or a sheet holds it, or too many tabs are open), and reloading the extension would not help; try again in a minute, and close tabs you no longer need`);
      if (this.reloaded.has(sock)) throw new Error(`${stuck}, and it was asked to reload already; try again in a minute, then tell the user Safari is not answering`);
      this.reloads = this.reloads.filter((t) => now - t < RELOADS_MS);
      if (this.reloads.length >= RELOADS) throw new Error(`${stuck}, and it was reloaded ${RELOADS} times in the last ${RELOADS_MS / 60_000} minutes; try again in a minute, then tell the user Safari is not answering`);
      this.reloads.push(now);
      this.reloading = this.reconnect(sock, `${op} went unanswered for ${Math.round((now - run.since) / 1000)} s, ${run.misses} requests in a row, and a call met it`).finally(() => {
        this.reloading = null;
      });
    }
    return this.reloading.then((fresh) => {
      heal.reloadedMs = Date.now() - now;
      return needsWindowPlacement(op, args) ? this.request(op, args, timeoutMs) : this.ask(fresh, op, args, timeoutMs);
    }, (e: unknown) => {
      throw new Error(`${stuck}, and reloading it did not help: ${e instanceof Error ? e.message : String(e)}`);
    });
  }

  // Runs a model's call (guard.ts), whose requests of a stuck kind have
  // the extension reloaded (healed): its value, and how long it waited on
  // a reload if it did.
  async healing<T>(call: () => Promise<T>): Promise<{ value: T; reloadedMs: number | undefined }> {
    const heal: { reloadedMs?: number } = {};
    const value = await this.healer.run(heal, call);
    return { value, reloadedMs: heal.reloadedMs };
  }

  // browser extension reload (main.ts): the reload a stuck extension gets,
  // asked for whenever. Done once a new socket connects: how long it took.
  async reload(): Promise<{ ms: number }> {
    const sock = this.sock;
    if (!sock) throw new Error(`${BROWSER_NAME} extension not connected, so there is nothing to reload; run browser doctor for the fix`);
    if (this.reloadIgnored(Date.now())) throw new Error(`Safari ignored the extension's last reload and still answers none of its calls, so another reload would go unheard too; ${IGNORED_FIX}`);
    const began = Date.now();
    await this.reconnect(sock, "asked for (browser extension reload)");
    return { ms: Date.now() - began };
  }

  // relay a DOM op into the content script of a specific tab: its top page,
  // or the embedded frame frameId. The extension gets the time limit too,
  // and answers first, so it never re-sends an op the daemon has given up on.
  tab(tabId: number, op: string, args: unknown[] = [], timeoutMs = 30000, frameId = 0, options: RequestOptions = {}): Promise<unknown> {
    return this.request("relay", [tabId, op, args, timeoutMs, frameId], timeoutMs + 2000, options);
  }
}

export const bridge = new Bridge();
