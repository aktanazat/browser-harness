// Safari Harness background page (MV3 non-persistent background script).
// Maintains a WebSocket to the local daemon (ws://127.0.0.1:PORT) and
// relays daemon requests to content scripts in the target tab.
// Tab management (open/close/navigate/list) is handled here directly.

const api = (typeof browser !== "undefined" && browser.runtime) ? browser : chrome;

const DEFAULT_PORT = 37333;
let ws = null;
let pairedSocket = null;
let reconnectTimer = null;
let heartbeat = null;
let backoff = 500;
let port = DEFAULT_PORT;
// When this page started and the code its last socket closed with, which
// each hello tells the daemon (bridge.ts).
const started = Date.now();
let closed = null;
// The most one message to the daemon may hold, which it says in reply to
// each hello: until then, Bun's default, which an older daemon keeps.
const DEFAULT_MESSAGE_MAX = 16 * 1024 * 1024;
let messageMax = DEFAULT_MESSAGE_MAX;

function log(...a) { console.log("[sh-bg]", ...a); }

async function getPort() {
  try {
    const { daemonPort } = await api.storage.local.get("daemonPort");
    return daemonPort || DEFAULT_PORT;
  } catch {
    return DEFAULT_PORT;
  }
}

// The daemon refuses the copy of this extension in a Safari that Apple's
// safaridriver launched for WebDriver, with 4002 (automation.ts): that
// copy sees none of the user's windows, so it stops trying for good. It
// refuses the extension of the browser it does not drive with 4003, which
// tries again every OTHER_BROWSER_MS, for `browser mode` to switch, not
// every 2 s.
let automationCopy = false;
const OTHER_BROWSER_MS = 10_000;
let reloadAsked = false;

const PAIR_CLOSE = 4004;
const PAIR_TIMEOUT = 4005;
const PAIR_WAIT_MS = 10_000;
const CONNECT_WAIT_MS = 10_000;
const HEARTBEAT_MS = 20_000;
const pairingWarnings = new Set();
const PAIR_REASON = "the browser bridge and daemon are not paired; redeploy Browser Harness";
const PAIR_HEX = /^[0-9a-f]{64}$/;
const pairingMode = typeof getBridgeKey === "function" ? "webkit" : "safari";
const pairBytes = (hex) => Uint8Array.from(hex.match(/../g), (byte) => parseInt(byte, 16));
const pairHex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
const pairMessage = (role, client, daemon) => new TextEncoder().encode(`browser-harness/pair-v1:${role}:${pairingMode}:${client}:${daemon}`);

async function answerPair(client, message) {
  if (!PAIR_HEX.test(message.nonce) || !PAIR_HEX.test(message.proof)) return null;
  const raw = pairingMode === "webkit" ? getBridgeKey()
    : await fetch(api.runtime.getURL("bridge-pairing")).then((response) => response.ok ? response.arrayBuffer() : null);
  if (raw?.byteLength !== 32) return null;
  const key = await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
  if (!await crypto.subtle.verify("HMAC", key, pairBytes(message.proof), pairMessage("daemon", client, message.nonce))) return null;
  return pairHex(new Uint8Array(await crypto.subtle.sign("HMAC", key, pairMessage("browser", client, message.nonce))));
}

// Each socket's handlers act on that socket alone. They once used the
// latest one: an old socket closing after its replacement opened dropped
// the new one and opened a third, and a request's answer went out on
// whichever socket was newest. The daemon then saw each socket miss its
// ping and swapped them every 1.5 s, failing every request (09-29).
function connect() {
  if (automationCopy || reconnectTimer) return;
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  getPort().then((p) => {
    // another wake-up may have connected while the port was read
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
    port = p;
    const client = pairHex(crypto.getRandomValues(new Uint8Array(32)));
    let sock;
    try {
      sock = new WebSocket(`ws://127.0.0.1:${port}/?pair=${client}`);
    } catch {
      scheduleReconnect();
      return;
    }
    ws = sock;
    let phase = "challenge";
    let pairTimer;
    let pongs = false;
    let waitingForPong = false;
    const connectTimer = setTimeout(() => rejectPair(PAIR_TIMEOUT, "browser bridge connection timed out"), CONNECT_WAIT_MS);
    const rejectPair = (code = PAIR_CLOSE, reason = PAIR_REASON) => { try { sock.close(code, reason); } catch {} };
    sock.onopen = () => {
      clearTimeout(connectTimer);
      pairTimer = setTimeout(() => rejectPair(PAIR_TIMEOUT, "bridge pairing timed out"), PAIR_WAIT_MS);
    };
    const connected = () => {
      clearTimeout(pairTimer);
      pairingWarnings.clear();
      pairedSocket = sock;
      backoff = 500;
      messageMax = DEFAULT_MESSAGE_MAX;
      heartbeat = () => {
        if (pongs && waitingForPong) return rejectPair(1000, "no heartbeat reply");
        waitingForPong = pongs;
        sendOn(sock, { op: "ping" });
      };
      log("connected to daemon on", port);
      send({ op: "hello", role: "extension", ua: navigator.userAgent, started, closed, windowPlacement: true, draftCheckpoint: true, ...(api.harness && { code: api.harness.code }) });
      if (needsTicks()) send({ op: "ticks", on: true });
      if (adopted) adopted.then(sendIds, () => {});
      else void sendIds({ tabs: {} });
    };
    sock.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(String(ev.data)); } catch { return; }
      if (phase === "challenge") {
        if (msg.op !== "pair") return rejectPair();
        phase = "proving";
        return void answerPair(client, msg).then((proof) => {
          if (ws !== sock || sock.readyState !== WebSocket.OPEN) return;
          if (proof === null) return rejectPair();
          phase = "ack";
          sock.send(JSON.stringify({ op: "pair", proof }));
        }).catch(() => rejectPair());
      }
      if (phase === "ack") {
        if (msg.op !== "paired") return rejectPair();
        phase = "ready";
        connected();
        return;
      }
      if (phase !== "ready") return;
      if (msg.op === "pong") { waitingForPong = false; return; }
      if (msg.op === "tick") return tick();
      if (msg.op === "limit") {
        messageMax = msg.bytes;
        pongs = msg.pong === true;
        return;
      }
      // The daemon asks for this once the extension has answered nothing
      // for a minute, or when browser extension reload asks (bridge.ts):
      // Safari unloads it and loads it again, as turning it off and on in
      // Safari Settings does, but asks for no password (10-13). Nothing
      // answers it: this page goes with the reload. Once asked, a stalled
      // Safari runs it when it is free; a second ask would unload the page
      // that first reload brings up, mid-adopt (11-16: three asks in two
      // minutes to one page).
      if (msg.op === "reload") {
        if (reloadAsked) return;
        reloadAsked = true;
        return api.runtime.reload();
      }
      const answer = (obj) => sendOn(sock, obj, msg);
      const asked = Date.now();
      handle(msg).then((value) => {
        if (msg.id !== undefined) answer({ id: msg.id, value });
      }, async (err) => {
        if (msg.id === undefined) return;
        const text = String(err && err.message || err);
        // An id Safari no longer knows that no reload maps (adopt): the
        // answer says what closed its tab, as far as this page saw (goneText).
        // A tab gone before the request came reached no page, so nothing
        // ran (goneBefore): on 11-02 a click, a select and a goto on a tab
        // closed long before were each answered as maybe done, and a
        // snapshot there as not (MineSessionC-6).
        const lost = /Tab not found|Tab '(\d+)' was not found|No tab with id: (\d+)/.exec(text);
        const id = lost ? Number(lost[1] ?? lost[2] ?? msg.args?.[0]) : undefined;
        const failure = err?.failure ?? (lost && await goneBefore(id, asked) ? { code: "stale_view", effect: "none", retryable: false, next: "find the tab with tabs, or open it again" } : undefined);
        answer({ id: msg.id, error: lost ? await goneText(id) : /does not have access to this tab/.test(text) ? await barredText(msg.args?.[0]) : text, ...(failure ? { failure } : {}), ...(err?.phase ? { phase: err.phase } : {}) });
      });
    };
    sock.onclose = (ev) => {
      clearTimeout(connectTimer);
      clearTimeout(pairTimer);
      if (ws !== sock) return;
      ws = null;
      heartbeat = null;
      if (pairedSocket === sock) pairedSocket = null;
      closed = ev.code;
      if ((ev.code === PAIR_CLOSE || ev.code === PAIR_TIMEOUT) && !pairingWarnings.has(ev.code)) {
        pairingWarnings.add(ev.code);
        log(ev.code === PAIR_CLOSE ? PAIR_REASON : "bridge pairing timed out");
      }
      clearTimeout(memoryTimer);
      memoryPolicy = { enabled: false, sites: [], excludedSites: [] };
      memoryRevision = -1;
      if (ev.code === 4002) automationCopy = true;
      else {
        scheduleReconnect(ev.code === 4003 || ev.code === PAIR_CLOSE ? OTHER_BROWSER_MS : undefined);
      }
    };
    sock.onerror = () => { try { sock.close(1000, "browser bridge connection failed"); } catch {} };
  });
}

// The daemon comes back within seconds of a restart, and a request waits
// for the extension only briefly (CONNECT_MS in bridge.ts), so retries stay
// close together.
function scheduleReconnect(delay) {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, delay ?? backoff);
  if (delay === undefined) backoff = Math.min(backoff * 2, 2000);
}

function send(obj) {
  return ws ? sendOn(ws, obj) : false;
}

// A message over messageMax is not sent: the daemon closed the socket at
// one, failing every request on it (bridge.ts, MESSAGE_MAX). The answer to
// a request (asked) goes as an error for that request alone, saying how to
// ask for less.
function sendOn(sock, obj, asked) {
  if (pairedSocket !== sock || sock.readyState !== WebSocket.OPEN) return false;
  const text = JSON.stringify(obj);
  const bytes = overLimit(text);
  if (bytes !== 0) {
    log("not sent:", bytes, "bytes, over", messageMax, asked ? asked.op : obj.op);
    if (!asked) return false;
  }
  try {
    sock.send(bytes === 0 ? text : JSON.stringify({ id: asked.id, error: `answer too large: ${bytes} bytes (limit ${messageMax}); ${smaller(asked)}` }));
    return true;
  } catch {
    try { sock.close(1000, "browser bridge send failed"); } catch {}
    return false;
  }
}

// text's UTF-8 bytes if over messageMax, else 0. Counting walks the whole
// text, so one too short to be over (3 bytes a character at most) is not
// counted.
function overLimit(text) {
  if (text.length * 3 <= messageMax) return 0;
  let bytes = text.length;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    // a surrogate is half of a 4-byte character
    if (c >= 0x80) bytes += c < 0x800 || (c >= 0xd800 && c <= 0xdfff) ? 1 : 2;
  }
  return bytes > messageMax ? bytes : 0;
}

// What a request too large to answer can ask for instead (sendOn).
function smaller(msg) {
  switch (msg.op === "relay" ? msg.args?.[1] : msg.op) {
    case "extract":
      return "read part of the page (selector) or set a smaller maxBytes";
    case "snapshot":
      return "set a smaller maxNodes";
    case "fetch":
    case "fetchLimited":
      return "set a smaller maxBytes";
    case "eval":
    case "evalPage":
      return "have the script return less";
    case "shot":
      return "capture an element (ref) or the screen, not the full page or tiles";
    case "fetchFile":
    case "download":
      return "the file is too large to carry over the link";
    default:
      return "ask for less";
  }
}

// keep the worker alive while connected
function pingLoop() {
  setInterval(() => {
    if (pairedSocket === ws && ws?.readyState === WebSocket.OPEN) {
      api.runtime.getPlatformInfo?.().catch(() => {});
      heartbeat?.();
    } else connect();
  }, HEARTBEAT_MS);
}

// ---------- request relay ----------

function nextId() { nextId.n = (nextId.n || 0) + 1; return `r${nextId.n}`; }

// Ops that only read the page. If the page navigates while one is pending
// (a redirect, or a chain of them), it is asked again of each new page. Any
// other op may act on the page, so a navigation while it is pending is what
// it caused: act reports that instead of sending it again (never act twice).
const READS = new Set(["snapshot", "extract", "tabInfo", "locate", "element", "painted", "wait", "lookalikes", "pressMark", "pressDone", "tabIntent", "typeMark", "typeField", "inputState", "selectOptions", "sendButton", "redactNetBody", "memoryPage", "clickProbe", "assertFrameClickable", "gatherStop", "formDraft"]);
// extract with expand or scroll, and harvest, click and scroll the page as
// they read it. One whose page goes on is not asked again of the new page,
// which it would gather too: it fails, naming where the page went.
const gathers = (op, args) => op === "harvest" || (op === "extract" && (args?.[0]?.expand === true || args?.[0]?.scroll === true));
// A gather's page answers within ms of taking the request, and the daemon
// waits ms and a margin from sending it: the time it waited here first, up
// to 15 s for a tab still loading, comes off the page's ms.
const budgeted = (op, args, msg, began) => (gathers(op, args) ? { ...msg, args: [{ ...args[0], ms: Math.max(0, (Number(args[0].ms) || 0) - (Date.now() - began)) }, ...args.slice(1)] } : msg);
async function wentOn(tabId, deadline) {
  await waitReady(tabId, deadline - Date.now());
  const { url } = await api.tabs.get(tabId);
  return new Error(`the page went to ${url} while expand or scroll gathered it, which lost what they had gathered: read the new page, or go back and call again`);
}
// The actions that are a person's gesture on the page, as a click or a key
// is: Harness Browser lets the popup one opens through (toTab's act). An
// eval, even one that acts, is no gesture (review, 11-29).
const GESTURES = new Set(["click", "clickAt", "press"]);
// How long an action's predicted change may take to start (see withOutcome
// in content.js): a load or tab it surely began, or a move the page's script
// may make. Anything else returns at once.
const START_MS = { load: 3000, tab: 3000, script: 400 };
// How long a page gets to show its script is there. A page that answers
// nothing (a dialog open on it, or one stuck loading) fails the request
// then, not at the request's own limit; a heavy page starting up answers
// well within it.
const PING_MS = 5000;
// A page silent to a ping stays so for a while: a dialog stays open, a load
// stays stuck. Through 10-16 the daemon's log holds 807 silent pings, 62.6
// minutes of requests each waiting out PING_MS, one tab silent 39 times.
// For SILENT_MS after, a request to that frame asks it once, for QUICK_MS,
// and fails then (unlessSilent); an answer, or a new document in the frame,
// forgets it.
const SILENT_MS = 30_000;
const QUICK_MS = 1000;
const silent = new Map(); // tabId -> Map of frameId -> { from, at }: silent since from, last seen so at
// A Safari call that may never answer is given up at its deadline, with the
// phase it was in (bounded), and one that takes SLOW_MS is noted. On 10-13
// and 10-16 tab lists came in storms, each waiting out the daemon's limit,
// and one Safari call that never answers holds a list as long. A list says
// which window is in front within LIST_MS, adopt reads each page's mark
// within MARK_MS, and a close reads a page's forms within FORM_MS.
const SLOW_MS = 2000;
const LIST_MS = 2500;
const MARK_MS = 2000;
const FORM_MS = 3000;
function timedOut(message, effect = "none", extra) {
  return Object.assign(new Error(message), { failure: { code: "timeout", effect }, ...extra });
}
function bounded(step, phase, until, effect) {
  const began = Date.now();
  const late = Promise.withResolvers();
  const timer = setTimeout(() => late.reject(timedOut(`${api.harness ? "Harness Browser" : "Safari"} did not answer ${phase} in time`, effect, { phase })), Math.max(0, until - began));
  return Promise.race([step, late.promise]).finally(() => {
    clearTimeout(timer);
    const ms = Date.now() - began;
    if (ms >= SLOW_MS) send({ op: "note", kind: "slow-phase", phase, ms });
  });
}

function timeLeft(until) {
  const left = until - Date.now();
  if (left <= 0) throw timedOut("the page request reached its time limit");
  return left;
}

async function beforeDeadline(until, phase, start) {
  if (until === undefined) return start();
  timeLeft(until);
  return bounded(start(), phase, until);
}
// Safari may give a window another size than it was asked, and still tell
// windows.get the size asked: on 11-29 it opened a window at its display's
// size, 2560 by 1410, and reported 1162 by 820. A size set once the window
// is open stays, so the window is always set to the size asked.
function ownSize(id, asked) {
  return api.windows.update(id, asked);
}
// The page lays out at a window's new size a moment after Safari sizes it,
// so the window tool reads the viewport again until it changes, for up to
// VIEWPORT_MS: seven window calls in one slice answered the viewport from
// before (390 asked, 1440 told), and their agent reloaded pages and
// measured innerWidth to be sure (S99).
const VIEWPORT_MS = 1000;
// This load of the extension. A reload leaves each open page's script world
// in place, bound to the old load's messaging, which reaches no one: a copy
// of the script this load puts in such a world is asked through
// executeScript instead (window.__safariHarnessRun in content.js).
const LOAD = crypto.randomUUID();

function waitAddress(value) {
  try {
    const url = new URL(value);
    return /^https?:$/.test(url.protocol) ? `${url.origin}${url.pathname}`.slice(0, 120) : null;
  } catch { return null; }
}

// Asks the content script in the tab's frame to run op, and settles within
// timeoutMs, whatever the page does: the daemon gives up 2 s later. kept
// goes with an op sent again after a stale ref (see "refs across a load").
// act: the message is a gesture an agent asked for (GESTURES), which
// Ladybird's bridge delivers as a user's, so a popup it opens is not blocked
// (11-29: claude.ai's "Continue with Google" opened nothing). Safari takes
// no such mark; its content script ignores the field.
async function toTab(tabId, op, args, timeoutMs = 30000, frameId = 0, kept = null, act = false, until, frameToken) {
  const began = Date.now();
  const deadline = until ?? began + timeoutMs;
  const left = () => until === undefined ? Math.max(deadline - Date.now(), 500) : timeLeft(until);
  if (until !== undefined) timeLeft(until);
  const file = frameId === 0 && files.get(tabId);
  if (file) throw new Error(fileText(file));
  const msg = { __safariHarness: 1, id: nextId(), op, args, ...(kept && { kept }), ...(act && { act: true }), ...(frameToken && { frameToken }) };
  let refused = false;
  if (op !== "memoryPage") keepAwake(tabId);
  // A wait the page navigated under is sent again to the new page, whose
  // meanwhile then starts there: on 11-08 a wait missed after a billing
  // page moved to Stripe's checkout, and said the page did not change.
  const from = op === "wait" && frameId === 0 ? api.tabs.get(tabId).then((t) => waitAddress(t.url), () => null) : null;
  let moved = false;
  const withFrom = async (res) => {
    const was = moved ? await from : undefined;
    const meanwhile = res?.value?.meanwhile;
    if (!was || !Array.isArray(meanwhile) || meanwhile.some((l) => l.startsWith("url was: "))) return res;
    return { ...res, value: { ...res.value, meanwhile: [`url was: ${was}`, ...meanwhile.filter((l) => l !== "the page did not change")].slice(0, 3) } };
  };
  for (;;) {
    await waitReady(tabId, Math.min(15000, deadline - Date.now() - 1000));
    let sent = false;
    try {
      await unlessSilent(tabId, frameId, until);
      // A document known to answer takes the request at once: one trip, not
      // a ping and then the request. One that takes nothing did not run it,
      // and is asked as below.
      const known = knownWay(tabId, frameId, op);
      if (known) {
        sent = true;
        const res = await unlessHeld(tabId, frameId, known === "script", sendUntilNavigation(tabId, budgeted(op, args, msg, began), left(), frameId, known === "script"), began, READS.has(op));
        if (res !== undefined) return frameToken && res?.frameToken !== frameToken ? null : withFrom(res);
        sent = false;
        ways.get(tabId)?.delete(frameId);
      }
      // Copies of the script going into the tab's frames (as an agent comes
      // to the tab, or a new page in it reports in) go in, or give up, first.
      await beforeDeadline(until, "frame script", () => entering.get(tabId));
      // A page may hold no copy of the script that answers: one left behind
      // when the extension reloaded answers nothing, and Safari skips
      // injecting some pages (after a redirect). Put a fresh copy in. An
      // embedded frame that took none is not given one again until the tab
      // loads anew or the frame reports in: through 10-16, 3,599 of 3,603
      // copies put in embedded frames (ads, trackers) answered nothing,
      // each a line in the log.
      let how = await reach(tabId, frameId, Math.min(PING_MS, left()), began, until);
      if (!how) {
        if (frameId === 0 && failedPage(await beforeDeadline(until, "tab details", () => api.tabs.get(tabId)))) break;
        if (shutFrames.get(tabId)?.has(frameId)) break;
        refused = await ensureContent(tabId, frameId, Math.min(PING_MS, left()), true, until);
        how = refused ? null : await reach(tabId, frameId, Math.min(PING_MS, left()), began, until);
        if (!refused && (frameId === 0 || how)) send({ op: "note", kind: "reinject", tab: tabId, frame: frameId, answered: how !== null, ...(how === "script" ? { through: "script" } : {}) });
        if (!how) {
          if (frameId !== 0) {
            if (!shutFrames.has(tabId)) shutFrames.set(tabId, new Set());
            shutFrames.get(tabId).add(frameId);
          }
          break;
        }
      }
      learnWay(tabId, frameId, how);
      sent = true;
      const res = await sendUntilNavigation(tabId, budgeted(op, args, msg, began), left(), frameId, how === "script");
      if (res !== undefined) return frameToken && res?.frameToken !== frameToken ? null : withFrom(res);
      break;
    } catch (e) {
      if (sent && e.timedOut && op === "eval") throw await ranPast(tabId, timeoutMs, args[0]);
      if (!e.navigated) throw e;
      if (sent) moved = true;
      if (sent && gathers(op, args)) throw await wentOn(tabId, deadline);
      if (sent && op === "eval") throw new Error("the page navigated while eval was running; its result was lost");
      if (sent && op === "inputState") throw new Error("the page navigated before it reported its native input state");
      if (sent && !READS.has(op)) {
        if (op === "draftClick" || op === "draftEnter") return { value: { ok: true, draftUnconfirmed: true } };
        throw Object.assign(new Error("the page navigated before confirming the action; read the page before repeating it"), {
          failure: { code: "effect_unknown", effect: "possibly_effected", next: "read the page before repeating the action" },
        });
      }
      if (Date.now() >= deadline) throw new Error("the page kept navigating; read it again once it settles");
    }
  }
  const t = await beforeDeadline(until, "tab details", () => api.tabs.get(tabId));
  if (frameId !== 0 && !(await beforeDeadline(until, "frame discovery", () => hasFrame(tabId, frameId)))) throw new Error(`that ref's frame is gone; the tab is now at ${t.url}; snapshot again`);
  if (failedPage(t)) throw unopened(t.url);
  // Safari puts no script in a blank tab, and a reload leaves it blank: a
  // popup opened with no address was told to reload, and its agent read,
  // reloaded, and tried to close it for a minute (01a0f14c, 09-30). An
  // address that downloads a file leaves its tab blank too (K13).
  if (frameId === 0 && (!t.url || t.url === "about:blank") && t.status === "complete") throw new Error("this tab is blank (a popup opened with no address, or an address that downloaded a file: save that with download {url}): there is nothing in it to read; goto an address in it, or close it");
  // Safari keeps the extension off a site the user has not allowed it on.
  // Through 10-16 it refused 451 times, in 357 tabs, and each request was
  // told to reload a page that reloading could not open to it. A tab still
  // with no address has had no page commit to it: on 10-23 such tabs were
  // told "Safari lets no extension into :" (K3, SR-7).
  if (refused && frameId === 0) {
    const host = /^https?:\/\/([^/?#]+)/.exec(t.url || "")?.[1];
    throw new Error(host
      ? `Safari has not allowed the extension on ${host}: in Safari Settings, Extensions, Safari Harness Bridge: Edit Websites, set ${host} to Allow; then retry`
      : t.url
        ? `Safari lets no extension into ${t.url}: goto a web address in this tab, or use another`
        : `no page loaded into this tab in ${Math.round((Date.now() - began) / 1000)} s (Safari gives it no address yet): goto the address again; a PDF reads with pdf {do: "read", url}, and a file saves with download {url}`);
  }
  throw new Error(`the page at ${t.url || "about:blank"} did not answer in ${Math.round((Date.now() - began) / 1000)} s; reload it with goto and retry`);
}

// Safari's own page for a site that never answered takes no script: a
// fresh copy will not help, and the address is what went wrong. Its title
// is "Failed to open page", or, for a load that failed in place, its own
// address: goto answered Paradox's reset link with the title
// safari-resource:/ErrorPage.html, as if the page had opened (09-29).
function failedPage(t) {
  return t.title === "Failed to open page" || (t.title ?? "").startsWith("safari-resource:");
}
const unopened = (url) => new Error(`Safari could not open ${url}: the site did not answer`);

// Safari refuses the extension a tab whose page it may not read, in words
// that name neither the page nor a way on: on 10-23 an open with a
// snapshot answered them raw, and the agent left the address unexplained
// (SONA-13). It is most often Safari's own page for a site that did not
// load, or a site the extension is not allowed on.
async function barredText(tabId) {
  const t = typeof tabId === "number" ? await api.tabs.get(tabId).catch(() => null) : null;
  if (t && failedPage(t)) return unopened(t.url).message;
  const at = t?.url ? ` at ${t.url}${realTitle(t) ? ` ("${t.title}")` : ""}` : "";
  return `Safari would not let the extension into the tab${at}: it shows a page no extension may read, most often Safari's own page for a site that did not load (check that the address opens in Safari: a VPN or Tailscale off, a site down), else a site the extension is not allowed on (Safari Settings, Extensions, Safari Harness Bridge, Edit Websites). Nothing was done in the page`;
}

// An eval the page took but did not finish in time is the agent's code
// running long: a page that answers nothing fails its ping first, in words
// of its own. On 09-30 evals that scrolled and slept in a loop were told
// the page did not answer (01a0f039, 01a0f031). What the code awaited
// says why: a fetch or a promise that never settled (on 10-23 a map's
// eval awaiting fetch() was told about video, HD-10), or, in a tab behind
// another, a video's play() or an animation, which never settle there (on
// 10-16 an eval that awaited play() ran out its 30 s, AkylUsage).
async function ranPast(tabId, ms, src = "") {
  const code = String(src);
  let why = "";
  if (/\bfetch\s*\(/.test(code)) why = " A fetch you awaited never answered: bound it with AbortSignal.timeout(ms), as in fetch(url, {signal: AbortSignal.timeout(5000)}).";
  else if (/\.play\s*\(|animat|\.finished\b|requestAnimationFrame/.test(code) && await api.tabs.get(tabId).then((t) => !t.active, () => false)) why = " This tab is behind another in its window, where a video's play() and an animation never settle: activate it first, or don't await them.";
  else if (/\bawait\b|\.then\s*\(|\bPromise\b/.test(code)) why = " A promise you awaited never settled: race it against a timeout, as AbortSignal.timeout(ms) bounds a fetch.";
  return timedOut(`your code ran past ${Math.round(ms / 1000)} s; the page answered and is fine.${why} Keep sleeps and long loops out of eval: a loop across steps goes in repl, and wait {text} waits for words the page will show`, "possibly_effected");
}

// ---------- files ----------
// An address Safari does not show as a page: a file it downloads, its tab
// left with no address. On 10-22 and 10-23 open answered such tabs, and
// each read of one then waited 36 s to fail with "Safari lets no extension
// into :" or "this tab is blank (a popup opened with no address)" (K3,
// K13, SR-7). A tab that still shows no address FILE_WAIT_MS into an open
// or goto has its address asked for once, headers only: a PDF is read with
// pdf and any other file saved with download, and each read of the tab
// says so at once. A PDF Safari shows inline is a page, which content.js
// names.
const FILE_WAIT_MS = 2000;
const FILE_PROBE_MS = 5000;
const files = new Map();

async function fileAt(url, unanswered = null) {
  if (!/^https?:/i.test(url)) return null;
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), FILE_PROBE_MS);
  try {
    const res = await fetch(url, { method: "HEAD", credentials: "include", signal: stop.signal });
    if (!res.ok) return [401, 403, 405, 501].includes(res.status) ? unanswered : null;
    const type = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    const size = Number(res.headers.get("content-length")) || undefined;
    const disposition = res.headers.get("content-disposition") || "";
    const name = /filename\*?=(?:UTF-8'')?"?([^";]+)/i.exec(disposition)?.[1] ?? "";
    if (type === "application/pdf" || /\.pdf$/i.test(name) || (type === "application/octet-stream" && /\.pdf$/i.test(new URL(res.url).pathname))) return { kind: "pdf", url, size };
    if (/^attachment/i.test(disposition) || (type && !/^(?:text\/|image\/|video\/|audio\/|application\/(?:xhtml\+xml|xml|json|javascript)|application\/[\w.-]+\+(?:json|xml))/.test(type))) return { kind: "download", url, type, size };
    return null;
  } catch {
    return unanswered;
  } finally {
    clearTimeout(timer);
    stop.abort();
  }
}

// An address whose path names an installer, archive or office file, or
// ends in /download, or whose query asks for a download (Google Drive's
// export=download, Dropbox's dl=1, download=1 or true, S3 and CloudFront's
// response-content-disposition=attachment), is asked for before any tab
// loads it. Loading a file makes Safari ask whether the site may download;
// on 10-29 that alert, up in a hidden agent window, held Safari's main
// thread for over 20 min and every request to the extension hung. A file
// found this way never loads, nor does such an address whose server gives
// no answer within FILE_PROBE_MS: download fetches it, with time to spare.
const DOWNLOAD_PATH = /(?:\.(?:zip|gz|tgz|xz|bz2|zst|7z|rar|tar|dmg|pkg|exe|msi|iso|img|apk|ipa|deb|rpm|jar|whl|docx?|xlsx?|pptx?|odt|ods|epub)|\/download)\/?$/i;
const DOWNLOAD_QUERY = /[?&](?:(?:dl=1|download=(?:1|true)|export=download)(?:&|$)|response-content-disposition=attachment)/i;

async function fileFirst(url) {
  if (!/^https?:/i.test(url)) return null;
  const { pathname, search } = new URL(url);
  return DOWNLOAD_PATH.test(pathname) || DOWNLOAD_QUERY.test(search) ? fileAt(url, { kind: "download", url }) : null;
}

const fileFields = (file) => (file ? { file: file.kind, ...(file.type ? { fileType: file.type } : {}), ...(file.size ? { fileBytes: file.size } : {}) } : {});

function fileText(file) {
  return file.kind === "pdf"
    ? `this address is a PDF, which Safari does not show as a page: read its text with pdf {do: "read", url: "${file.url}"}`
    : `this address downloads a file${file.type ? ` (${file.type})` : ""}, which Safari does not show as a page: save it with download {url: "${file.url}"}`;
}

// openedPage, unless the tab shows no address (or, for a goto, the one it
// had before) once that answers or FILE_WAIT_MS on, whichever is first, and
// its address is a file. On 10-29 an open of a .pkg answered its blank tab
// within 1 s, before FILE_WAIT_MS.
async function openedOrFile(tabId, url, until, before = "", previousTitle) {
  files.delete(tabId);
  if (api.harness?.navigate) {
    const result = await bounded(api.harness.navigate(tabId, url), "navigation", until, "possibly_effected");
    if (result.interrupted) {
      const file = await fileAt(url);
      if (!file) throw new Error(`Harness Browser could not open ${url}: the navigation was interrupted`);
      files.set(tabId, file);
      return { tab: await api.tabs.get(tabId), loading: false, file };
    }
    if (result.sameDocument) {
      markReady(tabId);
      previousTitle = undefined;
    }
  }
  const opened = openedPage(tabId, until, previousTitle);
  let timer;
  const looked = new Promise((resolve) => { timer = setTimeout(resolve, FILE_WAIT_MS); }).then(() => api.tabs.get(tabId).catch(() => null));
  try {
    const t = await Promise.race([opened.then((page) => page.tab), looked]);
    const file = t && ready.get(tabId) !== true && (!t.url || t.url === "about:blank" || (before && t.url === before)) ? await fileAt(url) : null;
    if (!file) return await opened;
    files.set(tabId, file);
    return { tab: t, loading: false, file };
  } finally {
    clearTimeout(timer);
  }
}

// Whether the tab still holds the frame: one the page took away (GEICO's,
// 09-29) answers nothing, while the page itself may be fine.
async function hasFrame(tabId, frameId) {
  const results = await api.scripting.executeScript({ target: { tabId, allFrames: true }, func: () => true }).catch(() => []);
  return results.some((r) => r.frameId === frameId);
}

// How a copy of the script that answers is reached in the frame: by
// message, through executeScript (a page open since before a reload), or
// not at all (null). since: when the request began, for its error.
async function reach(tabId, frameId, ms, since, until, signal) {
  if (await ping(tabId, frameId, ms, false, since, until, signal)) return "message";
  return (await ping(tabId, frameId, until === undefined ? ms : Math.min(ms, timeLeft(until)), true, since, until, signal)) ? "script" : null;
}

// Whether that copy answers, asked the one way: false at once when none
// took the message. A page that says nothing in ms is held (see PING_MS),
// and the request fails, saying how long the page has answered nothing:
// since the request began (since), or since an earlier one did while it
// stayed silent. On 10-14 a page a print sheet held was said to have not
// answered "within 5 s" after 43.7 s (AkylUsage).
async function ping(tabId, frameId, ms, script, since = Date.now(), until, signal) {
  try {
    const res = await sendUntilNavigation(tabId, { __safariHarness: 1, id: nextId(), op: "ping" }, ms, frameId, script, signal);
    const answered = !!res && res.value === true;
    if (answered) silent.get(tabId)?.delete(frameId);
    return answered;
  } catch (e) {
    if (script && /does not have access to this tab/i.test(String(e?.message ?? e))) return false;
    if (!e.timedOut) throw e;
    const was = silent.get(tabId)?.get(frameId);
    if (!was) send({ op: "note", kind: "silent", tab: tabId, frame: frameId, ms });
    const from = Math.min(since, was?.from ?? since);
    if (!silent.has(tabId)) silent.set(tabId, new Map());
    silent.get(tabId).set(frameId, { from, at: Date.now() });
    const tab = await beforeDeadline(until, "tab details", () => api.tabs.get(tabId)).catch(() => null);
    throw timedOut(`the page${tab ? ` at ${tab.url || "about:blank"}` : ""} did not answer in ${Math.round((Date.now() - from) / 1000)} s (a dialog open on it, or a page stuck loading, holds it); reload it with goto and retry`);
  }
}

// A frame silent within SILENT_MS is asked once, for QUICK_MS, before a
// request goes to it, and the request fails then if it still is.
async function unlessSilent(tabId, frameId, until) {
  const was = silent.get(tabId)?.get(frameId);
  if (!was) return;
  if (Date.now() - was.at >= SILENT_MS) {
    silent.get(tabId).delete(frameId);
    return;
  }
  await ping(tabId, frameId, until === undefined ? QUICK_MS : Math.min(QUICK_MS, timeLeft(until)), ways.get(tabId)?.get(frameId) === "script", was.from, until);
}

// Run an action and report what it caused: a new page in this tab
// (`navigated`) or a new tab (`newTab`), each once readable. A new tab that
// jumps in front while the agent works in a background tab is sent behind
// the user's tab again. Its waits end by the action's time limit.
async function act(tabId, op, args, timeoutMs = 30000, frameId = 0, kept = null, until) {
  if (acting.has(tabId)) {
    return { error: "another action is still running in this tab; wait for it to finish", failure: { code: "unavailable", effect: "none" } };
  }
  const action = { tabId, claim: null };
  acting.set(tabId, action);
  try {
    return await actClaimed(tabId, op, args, timeoutMs, frameId, kept, until, action);
  } finally {
    if (acting.get(action.tabId) === action) acting.delete(action.tabId);
  }
}

async function actClaimed(tabId, op, args, timeoutMs, frameId, kept, until, action) {
  const deadline = until ?? Date.now() + timeoutMs;
  const verb = op === "draftClick" ? "click" : op === "draftEnter" ? "press" : op;
  const routeOrigin = verb === "click" ? args[1]?.routeOrigin : verb === "type" ? args[2]?.routeOrigin : undefined;
  const tabDetails = () => beforeDeadline(until, "tab details", () => api.tabs.get(action.tabId));
  let source;
  if (typeof routeOrigin === "string") {
    await waitReady(action.tabId, Math.min(15000, timeLeft(deadline)));
    source = await tabDetails();
    if (URL.parse(source.url ?? "")?.origin !== routeOrigin) {
      return { error: "the tab changed origin before input; read it again", failure: { code: "stale_view", effect: "none" } };
    }
  }
  const preflight = await beforeDeadline(until, "action target", () => upgradeFrameClick(action.tabId, verb, args, deadline, frameId, kept));
  if (preflight?.error) return preflight;
  const healed = preflight?.value?.healed;
  const guardedDismiss = preflight?.value?.guardedDismiss;
  if (guardedDismiss) {
    const { document, target } = guardedDismiss;
    args = [args[0], { ...args[1], expectedDocument: document, expectedTarget: target, dismissBy: deadline }, ...args.slice(2)];
  }
  source ??= await tabDetails();
  if (op === "typeApprovedSecret" && (frameId !== 0 || URL.parse(source.url ?? "")?.origin !== args[2])) {
    return { error: "the approved fill origin does not match this tab; nothing was typed", failure: { code: "stale_view", effect: "none" } };
  }
  const front = source.active ? undefined : (await beforeDeadline(until, "active tab", () => api.tabs.query({ active: true, windowId: source.windowId })))[0];
  let opened = null;
  let navigated = false;
  let wake = () => {};
  // The tab this page opens, as the popup matcher below hands it over. A
  // new tab reads "complete" while still blank, so it is not ready until
  // its page reports in (as for tabs.open).
  const claim = (t) => {
    if (opened !== null) return;
    opened = t.id;
    drive(t.id);
    if (ready.get(t.id) !== true) ready.set(t.id, false);
    wake();
  };
  // Safari repeats the unchanged url in some updates (e.g. load complete), so
  // only a new load or a different address counts as navigating.
  const onUpdated = (id, info) => {
    if (id === action.tabId && (info.status === "loading" || (info.url && info.url !== source.url))) { navigated = true; wake(); }
  };
  action.claim = claim;
  api.tabs.onUpdated.addListener(onUpdated);
  try {
    const res = await toTab(action.tabId, op, args, deadline - Date.now(), frameId, kept, GESTURES.has(verb), until);
    if (res && res.error) return res;
    // an action answers an object; anything else is passed on as it came
    if (!res || !res.value || typeof res.value !== "object" || Array.isArray(res.value)) return res;
    if (op !== verb && res.value.draftOffer) {
      const repair = res.value.healed ?? healed;
      return { value: { draftOffer: { ...res.value.draftOffer, frame: frameId }, ...(repair === undefined ? {} : { healed: repair }) } };
    }
    const { expect, watchedFor, ...value } = res.value;
    if (healed && value.healed === undefined) value.healed = healed;
    // A copy that answers through executeScript (a page open since before
    // the extension reloaded) cannot message it, so the tab its link or
    // window.open is making is announced from its answer instead.
    if (expect === "tab" && opened === null && ways.get(action.tabId)?.get(frameId) === "script" &&
        Date.now() - (announced.get(action.tabId)?.at ?? -Infinity) >= POPUP_MS) announce(action.tabId, source.windowId);
    const ms = START_MS[expect] - (expect === "script" && Number.isFinite(watchedFor) ? Math.max(0, watchedFor) : 0);
    if (ms > 0 && opened === null && !navigated) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, Math.min(ms, deadline - Date.now()));
        wake = () => { clearTimeout(timer); resolve(); };
      });
    }
    if (navigated) {
      await waitReady(action.tabId, Math.min(20000, deadline - Date.now()));
      const t = await api.tabs.get(action.tabId);
      value.navigated = { url: t.url, title: t.title };
    }
    if (expect === "tab" && opened === null && !navigated) value.next = "No new tab was confirmed. Check the current page before repeating the action.";
    if (opened !== null) {
      if (front) await api.tabs.update(front.id, { active: true });
      if (await ownsTab(action.tabId)) await ownTab(opened);
      await waitReady(opened, Math.min(20000, deadline - Date.now()));
      const t = await api.tabs.get(opened);
      readyUnlessLoading(t);
      value.newTab = { id: t.id, url: t.url, title: t.title };
    }
    return { value };
  } finally {
    api.tabs.onUpdated.removeListener(onUpdated);
  }
}

// Calls fn when the frame's document gives way to another: Safari's tab
// update "loading", or the new document's start.js reporting in. A page's
// own script that sends the tab on (location.href, location.replace)
// reaches the tab as one update already "complete", with no "loading", the
// same update a change of the address's hash makes; only the new
// document's report tells the two apart. On 10-06 a wait sent to a page
// that did so never answered: the new page had what it waited for. A copy
// of content.js reports in too, but each goes into a document already
// there (putContent, ensureContent), and its word may come while a request
// it took runs: on 11-11 a back so cut short answered with no page, and the
// next action reported the page the back went to as its own.
function onNewDocument(tabId, frameId, fn) {
  const onNav = (id, info) => { if (id === tabId && info.status === "loading") fn(); };
  const onStart = (m, sender) => { if (m && m.__safariHarnessStart === 1 && sender.tab?.id === tabId && (sender.frameId || 0) === frameId) fn(); };
  const onSwap = (_added, removed) => { if (removed === tabId) fn(); };
  api.tabs.onUpdated.addListener(onNav);
  api.tabs.onReplaced?.addListener(onSwap);
  api.runtime.onMessage.addListener(onStart);
  return () => {
    api.tabs.onUpdated.removeListener(onNav);
    api.tabs.onReplaced?.removeListener(onSwap);
    api.runtime.onMessage.removeListener(onStart);
  };
}

// Safari never settles a message whose page unloads mid-request, so race it
// against a new document in the frame. A message no copy of the script took
// settles undefined, whether Safari says so or finds no listener; through
// executeScript, only a copy this load put in takes it.
function sendUntilNavigation(tabId, msg, ms, frameId = 0, script = false, signal) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const stop = () => { clearTimeout(t); off(); signal?.removeEventListener("abort", abort); };
    const abort = () => { stop(); reject(signal.reason); };
    const off = onNewDocument(tabId, frameId, () => {
      stop();
      reject(Object.assign(new Error("page navigated"), { navigated: true }));
    });
    const t = setTimeout(() => {
      stop();
      reject(timedOut(`the page did not answer ${msg.op} within ${Math.round(ms / 1000)} s`, msg.op === "ping" || READS.has(msg.op) ? "none" : "possibly_effected", { timedOut: true }));
    }, ms);
    signal?.addEventListener("abort", abort, { once: true });
    const reply = script
      ? api.scripting.executeScript({
        target: { tabId, frameIds: [frameId] },
        func: (load, m) => (window.__safariHarnessLoad === load && window.__safariHarnessRun ? window.__safariHarnessRun(m) : null),
        args: [LOAD, msg],
      }).then(([r]) => r?.result ?? undefined)
      : api.tabs.sendMessage(tabId, msg, { frameId });
    reply.then((v) => { stop(); resolve(v); }, (error) => {
      stop();
      if (/^(?:Could not establish connection\. )?Receiving end does not exist\.?$/i.test(String(error?.message ?? error))) resolve(undefined);
      else reject(error);
    });
  });
}

// A map needs the document's title and address even when the result is a scalar.
async function sourcedEval(tabId, previous, timeoutMs, run) {
  const until = Date.now() + timeoutMs;
  let moved = false;
  const stop = onNewDocument(tabId, 0, () => { moved = true; });
  try {
    const { value: source } = await toTab(tabId, "tabInfo", [], Math.min(timeoutMs, PING_MS));
    const remaining = until - Date.now();
    const at = source?.url?.split("#")[0];
    if (moved || !at || at === "about:blank" || at === previous || remaining <= 0) {
      throw Object.assign(new Error("the requested page could not be confirmed before eval, so the script was not run"), { failure: { code: "not_content", effect: "none" } });
    }
    const value = await run(remaining);
    if (moved || value?.navigated) throw new Error("the page navigated while eval was running; its result was lost");
    return { ...value, source: { url: source.url, title: source.title } };
  } finally {
    stop();
  }
}

// A page that says it is still loading (a skeleton or "The page is loading.
// Please wait" line where its text will come, a spinner and nothing else,
// or aria-busy) is waited on for up to LOADING_MS within the open's limit,
// and the answer says when it still was (USCIS, 09-30). A page with a
// "Loading…" line that never goes (a widget below the fold) would
// otherwise hold every open its whole 15 s. A page no copy of the script
// took the message in (a PDF) settles at once. A page that sends the tab
// on to another address meanwhile is followed, including while its title
// is awaited: the page the tab lands on is waited for and asked in turn,
// within the same limit. On 10-05 open and goto answered Cvent's sign-on
// page, a spinner on its way to AWS's sign-in, as the page they had opened.
const LOADING_MS = 5000;
async function openedPage(tabId, until, previousTitle) {
  let navigated = false;
  const off = onNewDocument(tabId, 0, () => { navigated = true; });
  try {
    for (;;) {
      await waitReady(tabId, Math.max(0, until - Date.now()));
      if (ready.get(tabId) === false && Date.now() < until) continue;
      navigated = false;
      const left = until - Date.now();
      const ms = Math.min(left, LOADING_MS);
      let loading = false;
      if (ms > 0) {
        try {
          await entering.get(tabId);
          const res = await sendUntilNavigation(tabId, { __safariHarness: 1, id: nextId(), op: "loaded", args: [ms] }, Math.min(ms + 500, left));
          loading = res?.value?.loading === true;
        } catch (e) {
          if (e.navigated && Date.now() < until) continue;
        }
      }
      const tab = await titled(tabId, Math.max(0, Math.min(1500, until - Date.now())), previousTitle);
      if (!navigated || Date.now() >= until) return { tab, loading };
    }
  } finally {
    off();
  }
}

// Puts a copy of content.js in the frame, where Safari left none; with
// takeOver, a fresh one that takes over from any copy already there (see
// the claim at the top of content.js). The copy is marked this load's. A
// page stuck loading may never run it, so this gives up after ms. Answers
// whether Safari keeps the extension out of the frame.
async function ensureContent(tabId, frameId = 0, ms = PING_MS, takeOver = false, until) {
  const target = { tabId, frameIds: [frameId] };
  const release = api.scripting.executeScript({
    target,
    func: (load, take) => {
      if (take) window.__safariHarnessInjected = null;
      if (!window.__safariHarnessInjected) window.__safariHarnessLoad = load;
    },
    args: [LOAD, takeOver],
  });
  const inject = release
    .then(() => until !== undefined && Date.now() >= until ? undefined : api.scripting.executeScript({ target, files: ["content.js"] }))
    .then(() => false, (e) => {
      send({ op: "note", kind: "inject failed", tab: tabId, frame: frameId, error: String(e) });
      return /does not have access/.test(String(e));
    });
  const late = Promise.withResolvers();
  const timer = setTimeout(late.resolve, ms, false);
  return Promise.race([inject, late.promise]).finally(() => clearTimeout(timer));
}

// Puts a copy of content.js, marked this load's, in each of the frames
// (frameIds or allFrames) that start.js reported in from and that holds
// none: Safari's manifest leaves some frames out (about:blank, srcdoc),
// which their parent reads. A second copy that finds one running stops
// (the claim at the top of content.js), so a frame whose copy was refused
// or held up takes one the next time. Embedded frames come and go as a
// page runs, so one that takes none is no news. Settles once each copy is
// in or refused, or after ms; refused hears of a call Safari refused
// whole.
function putContent(tabId, frames, ms, refused = () => {}) {
  const put = api.scripting.executeScript({
    target: { tabId, ...frames },
    func: (load) => {
      if (!window.__safariHarnessStart || window.__safariHarnessInjected) return false;
      window.__safariHarnessLoad = load;
      return true;
    },
    args: [LOAD],
  }).then((marked) => {
    const frameIds = marked.filter((row) => row.result === true).map((row) => row.frameId);
    if (!frameIds.length) return;
    const inject = (ids) => api.scripting.executeScript({ target: { tabId, frameIds: ids }, files: ["content.js"] });
    return Promise.allSettled(api.harness ? [inject(frameIds)] : frameIds.map((id) => inject([id])));
  }, refused);
  const late = Promise.withResolvers();
  const timer = setTimeout(late.resolve, ms);
  return Promise.race([put, late.promise]).finally(() => clearTimeout(timer));
}

// ---------- one trip per request ----------
// A request goes to a frame's document without a ping first once that
// document is known to answer, and how: it reported in (content.js does as
// it starts) or answered a ping. A new load in the tab forgets its frames,
// whose new documents may hold no copy of the script yet. A document gone
// without a load being seen takes nothing, which settles undefined, and the
// request is then asked as before.
const ways = new Map(); // tabId -> Map of frameId -> "message" | "script"
const shutFrames = new Map(); // tabId -> Set of embedded frames that took no fresh copy (toTab)

function learnWay(tabId, frameId, how) {
  if (!ways.has(tabId)) ways.set(tabId, new Map());
  ways.get(tabId).set(frameId, how);
}

// How op may go to the frame's document unasked. Through executeScript, a
// request left unanswered may have run before its page went away, so only a
// read, which may be asked again, goes that way unasked.
function knownWay(tabId, frameId, op) {
  const how = ways.get(tabId)?.get(frameId);
  return how === "message" || READS.has(op) ? how : undefined;
}

// A page that a dialog or a stuck load holds answers nothing. A request sent
// without a ping first is followed by one after PING_MS: a page silent to
// that too fails the request then, as the ping first would have, not at the
// request's own limit, and a page busy with a long request (a wait, a slow
// fetch) answers it and goes on.
function unlessHeld(tabId, frameId, script, reply, since, read) {
  const held = Promise.withResolvers();
  const controller = new AbortController();
  const timer = setTimeout(() => ping(tabId, frameId, PING_MS, script, since, undefined, controller.signal).catch((error) => {
    if (error.failure?.code === "timeout" && !read) error.failure.effect = "possibly_effected";
    held.reject(error);
  }), PING_MS);
  return Promise.race([reply, held.promise]).finally(() => { clearTimeout(timer); controller.abort(); });
}

// Code in the page's own world runs by executeScript, which has no limit:
// it gets eval's here, as a relayed eval does in toTab, and a page silent
// to a ping after PING_MS fails it then, as above; one that navigates
// meanwhile is left to the script's answer. On 09-30 page-world code past
// 30 s was told only that the daemon's request timed out.
function pageTimed(tabId, frameId, ms, run, src) {
  const began = Date.now();
  const stop = Promise.withResolvers();
  const controller = new AbortController();
  const held = setTimeout(() => reach(tabId, frameId, PING_MS, began, undefined, controller.signal).catch((e) => {
    if (e.failure?.code === "timeout") e.failure.effect = "possibly_effected";
    if (!e.navigated) stop.reject(e);
  }), PING_MS);
  const late = setTimeout(() => ranPast(tabId, ms, src).then(stop.reject), ms);
  return Promise.race([run, stop.promise]).finally(() => {
    clearTimeout(held);
    clearTimeout(late);
    controller.abort();
  });
}

// A new load forgets what was known of the tab's frames; a frame that
// reports in is neither silent nor shut.
api.tabs.onUpdated.addListener((id, info) => {
  if (info.status !== "loading") return;
  ways.delete(id);
  silent.delete(id);
  shutFrames.delete(id);
});
function discardDocument(id, { replaced = false } = {}) {
  if (!replaced) for (const wait of frameWaits.get(id)?.values() ?? []) wait.closed?.();
  for (const state of replaced ? [pageLoads, ways, silent, shutFrames, files, tickPorts, entering] : [pageLoads, ways, silent, shutFrames, files, tickPorts, acting, entering]) state.delete(id);
  unswept.delete(id);
}
api.tabs.onRemoved.addListener((id) => discardDocument(id));
api.runtime.onMessage.addListener((m, sender) => {
  if (!m || m.__safariHarnessReady !== 1 || !sender.tab) return;
  const frameId = sender.frameId || 0;
  if (frameId === 0) files.delete(sender.tab.id);
  learnWay(sender.tab.id, frameId, "message");
  silent.get(sender.tab.id)?.delete(frameId);
  shutFrames.get(sender.tab.id)?.delete(frameId);
});

// ---------- embedded frames ----------
// A ref from an embedded frame reads "f<frameId>:<ref>"; actions on it go to
// that frame. A selector or text the top page lacks is looked for in each
// frame in turn.
const FRAME_REF = /^f(\d+):(.+)$/;

function frameOf(args) {
  const m = Array.isArray(args) && typeof args[0] === "string" ? FRAME_REF.exec(args[0]) : null;
  return m ? { frameId: Number(m[1]), args: [m[2], ...args.slice(1)] } : { frameId: 0, args };
}

// Waits identify documents by proof; snapshot links resolve to a frame and its proof.
async function frameTokens(tabId, until, forLink = false) {
  await beforeDeadline(until, "frame scripts", () => contentIn(tabId));
  const results = await beforeDeadline(until, "frame discovery", () => api.scripting.executeScript({
    target: { tabId, allFrames: true },
    func: () => ({ token: window.__safariHarnessFrame, link: window.__safariHarnessFrameLink }),
  }));
  const found = new Map();
  for (const { frameId, result } of results) {
    if (frameId === 0 || typeof result?.token !== "string") continue;
    if (!forLink) found.set(result.token, frameId);
    else if (typeof result.link === "string") found.set(result.link, { frameId, token: result.token });
  }
  return found;
}

const framePath = (path) => Array.isArray(path) ? path.join(".") : null;
const frameLayout = (tabId, until) => beforeDeadline(until, "frame positions", () => api.scripting.executeScript({
  target: { tabId, allFrames: true },
  func: () => ({ token: window.__safariHarnessFrame, ...window.__safariHarnessFrameLayout?.() }),
}));

function frameLineage(frames, frameId, token) {
  const child = frames.find((f) => f.frameId === frameId && f.result?.token === token);
  if (!Array.isArray(child?.result.path) || !child.result.path.length) return null;
  const lineage = [{ frame: child }];
  for (let path = child.result.path; path.length;) {
    const index = path.at(-1);
    path = path.slice(0, -1);
    const parent = frames.find((f) => framePath(f.result?.path) === framePath(path));
    if (!parent || typeof parent.result.token !== "string" || (!path.length && parent.frameId !== 0)) return null;
    const slot = parent.result.children?.[index];
    if (!Number.isSafeInteger(slot)) return null;
    lineage.push({ frame: parent, index, slot });
  }
  return lineage;
}

async function offsetFrame(tabId, frameId, token, box, crop, pointer) {
  const fields = ["x", "y", "width", "height"];
  const isBox = (r) => r && fields.every((k) => Number.isFinite(r[k])) && r.width > 0 && r.height > 0;
  if (!isBox(box) || frameId === 0 || typeof token !== "string") return null;
  const until = Date.now() + 3000;
  const lineage = frameLineage(await frameLayout(tabId, until), frameId, token);
  if (!lineage) return null;
  if (crop) {
    const scope = cropCaptures.get(crop);
    if (scope?.tabId !== tabId || !lineage.every(({ frame }) => frame.frameId === 0 || scope.frames.get(frame.frameId)?.token === frame.result.token)) return null;
  }
  let placed = box;
  for (const { frame: parent, index, slot } of lineage) {
    if (index === undefined) continue;
    const args = crop ? [index, slot, placed, Boolean(pointer), true] : pointer ? [index, slot, placed, true] : [index, slot, placed];
    const reply = await toTab(tabId, "frameBox", args, timeLeft(until), parent.frameId, null, false, until, parent.result.token);
    if (!isBox(reply?.value)) return null;
    placed = reply.value;
  }
  const fresh = await frameLayout(tabId, until);
  return lineage.every(({ frame, index, slot }) => fresh.some((f) =>
    f.frameId === frame.frameId && f.result?.token === frame.result.token && framePath(f.result.path) === framePath(frame.result.path) &&
    (index === undefined || f.result.children?.[index] === slot))) ? placed : null;
}

api.runtime.onMessage.addListener((m, sender) => {
  if (!sender.tab) return;
  const id = sender.frameId || 0;
  if (m?.__safariHarnessCropFrame === 1) return prepareCropRoute(sender.tab.id, m.crop, id, m.token).catch(() => false);
  if (m?.__safariHarnessOffset === 1) return offsetFrame(sender.tab.id, id, m.token, m.box, m.crop, m.pointer === true).catch(() => null);
});

const MARK = / @@frame:([a-f0-9]{32})@@$/;

// A frame that loaded before its parent's script listened may not have told
// the parent which frame it is, so its lines have no place in the parent's
// snapshot. The parent says hello to such frames (unlinked in content.js),
// and one more snapshot, after their answers, places them. The fingerprints
// a frame's snapshot answers with go into kept, not to the daemon (see
// "refs across a load").
async function snapshotFrame(tabId, args, until, frameId, received, token) {
  const read = () => toTab(tabId, "snapshot", args, timeLeft(until), frameId, null, false, until, token);
  let res = await read();
  if (res?.value?.unlinked && until - Date.now() > 150) {
    await new Promise((resolve) => setTimeout(resolve, 150));
    res = await read();
  }
  if (res && res.value) {
    const { url, fingerprints, refLines, last } = res.value;
    if (fingerprints) received.set(frameId, { url, last, fingerprints, refLines });
    delete res.value.fingerprints;
    delete res.value.refLines;
    delete res.value.last;
  }
  return res;
}

const CHILD_READ_MS = 10000;
const FRAME_READ_INCOMPLETE = {
  reason: "some embedded frames could not be read",
  hint: "Try again once the page finishes loading.",
};
const FRAME_READ_HINT = "Some embedded frames could not be read. Try again once the page finishes loading.";

// Puts each embedded frame's own snapshot under its <iframe> line, with
// its refs prefixed by the frame's id. Frames nest, so this recurses.
async function stitchFrames(tabId, snap, opts, frameId, received, kept, until) {
  if (!snap.snapshot.includes(" @@frame:")) {
    if (received.has(frameId)) kept.set(frameId, received.get(frameId));
    const { unlinked, ...read } = snap;
    return read;
  }
  const tokens = await frameTokens(tabId, until, true).catch(() => null);
  const out = [];
  let truncated = false;
  let unread = false;
  const visited = new Set([frameId]);
  const limit = opts.maxNodes || 600;
  const alts = String(opts.query ?? "").replace(/^\(\?i\)/, "").toLowerCase().split("|").map((s) => s.trim()).filter(Boolean);
  const prints = (head) => !opts.query || alts.some((a) => head.toLowerCase().includes(a));
  const collect = async (piece, owner, available) => {
    const lines = piece.snapshot ? piece.snapshot.split("\n") : [];
    const children = new Map();
    const pending = [];
    let ownedLines = 0;
    for (const [i, line] of lines.entries()) {
      if (ownedLines >= available) break;
      const marker = MARK.exec(line);
      if (!marker) { ownedLines++; continue; }
      if (prints(line.slice(0, marker.index))) ownedLines++;
      if (ownedLines >= available) continue;
      const child = tokens?.get(marker[1]);
      if (!child || visited.has(child.frameId)) continue;
      const { frameId: childId, token } = child;
      visited.add(childId);
      pending.push({ i, childId, token, possible: available - ownedLines });
    }
    let next = 0, used = 0;
    // One lookahead lets a healthy sibling finish while the current frame is held.
    const look = async () => {
      while (next < pending.length) {
        const { i, childId, token, possible } = pending[next++];
        const room = possible - used;
        if (room <= 0) break;
        if (Date.now() >= until) { unread = true; break; }
        const childArgs = [{ ...opts, root: undefined, refPrefix: `f${childId}:`, maxNodes: room }];
        const res = await snapshotFrame(tabId, childArgs, Math.min(until, Date.now() + CHILD_READ_MS), childId, received, token).catch(() => null);
        if (typeof res?.value?.snapshot !== "string") continue;
        const child = await collect(res.value, childId, room);
        used += child.count;
        children.set(i, child);
      }
    };
    if (pending.length) await Promise.all([look(), look()]);
    return { piece, owner, lines, children, count: Math.min(available, ownedLines + used) };
  };
  const append = ({ piece, owner, lines, children }, prefix) => {
    truncated ||= piece.truncated;
    const stored = received.get(owner);
    if (stored) kept.set(owner, stored);
    const visible = stored?.refLines ? {} : null;
    const emit = (line, index) => {
      out.push(prefix + line);
      const ref = stored?.refLines?.[index];
      if (ref !== undefined) visible[ref] = stored.fingerprints[ref];
    };
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (out.length >= limit) {
        truncated = true;
        continue;
      }
      const marker = MARK.exec(line);
      if (!marker) { emit(line, i); continue; }
      const head = line.slice(0, marker.index);
      if (prints(head)) emit(head, i);
      if (out.length >= limit) { truncated = true; continue; }
      const child = children.get(i);
      if (child) {
        const indent = opts.query ? "" : head.match(/^ */)[0] + "  ";
        append(child, prefix + indent);
      } else unread = true;
    }
    if (visible) stored.fingerprints = visible;
  };
  append(await collect(snap, frameId, limit), "");
  const { unlinked, ...read } = snap;
  return { ...read, snapshot: out.join("\n"), nodes: out.length, truncated, ...(unread && { hint: [read.hint, FRAME_READ_HINT].filter(Boolean).join(" ") }) };
}

const MISS = /^nothing on the page matches /;

// Runs a DOM op in the frame its ref names, or in frameId when the daemon
// names the frame; a text or selector the top page lacks is tried in each
// embedded frame. A snapshot takes in the frames' own snapshots, and a wait
// watches every frame.
async function relayOp(tabId, domOp, domArgs, timeoutMs, frame) {
  if (domOp === "wait") return waitInFrames(tabId, domArgs, timeoutMs);
  if (domOp === "waitStop") {
    frameWaits.get(tabId)?.get(domArgs[0])?.stop();
    return { value: { ok: true } };
  }
  const deadline = Date.now() + timeoutMs;
  const read = async (op, args, id = 0, kept = null) => {
    const res = await toTab(tabId, op, args, timeLeft(deadline), id, kept, false, deadline);
    if (op === "formDraft" && res?.value && typeof args[2] === "string") {
      const current = await beforeDeadline(deadline, "draft origin", () => api.tabs.get(tabId));
      if (URL.parse(current.url ?? "")?.origin !== args[2]) return { value: null };
    }
    return res;
  };
  const { frameId, args } = frame ? { frameId: frame, args: domArgs } : frameOf(domArgs);
  if (domOp === "netBody") return readNetBody(tabId, frameId, args?.[0], deadline);
  if (domOp === "typeApprovedSecret") return act(tabId, domOp, args, timeLeft(deadline), frameId, null, deadline);
  if (domOp === "tabIntent") {
    const top = await read(domOp, args);
    if (top?.value === true) return top;
    const tokens = await frameTokens(tabId, deadline).catch(() => new Map());
    if (tokens.size === 0) return top;
    const frames = await Promise.all([...tokens.values()].map((id) => read(domOp, args, id).catch(() => null)));
    return { value: frames.some((result) => result?.value === true) };
  }
  if (domOp === "snapshot") {
    const options = args?.[0] ?? {};
    const identify = options.identifyDocument === true;
    const identifyDocument = () => beforeDeadline(deadline, "document identity", () => upgradeDocumentId(tabId)).catch(() => undefined);
    const beforeDocument = identify ? await identifyDocument() : undefined;
    const received = new Map();
    const res = await snapshotFrame(tabId, args, deadline, frameId, received);
    if (!res || !res.value || typeof res.value.snapshot !== "string") return res;
    const kept = new Map();
    const value = await stitchFrames(tabId, res.value, options, frameId, received, kept, deadline);
    if (identify) {
      const afterDocument = await identifyDocument();
      if (beforeDocument && beforeDocument === afterDocument) value.documentId = afterDocument;
    }
    rememberSnapshot(tabId, kept, !!(options.query || options.root || options.interactive) && frameId === 0);
    return { value };
  }
  const send = async (id, kept = null) => {
    const answer = await (READS.has(domOp) ? read(domOp, args, id, kept) : act(tabId, domOp, args, timeLeft(deadline), id, kept, deadline));
    if (domOp === "locate" && args[1]?.crop && id !== 0 && answer?.value &&
        !cropCaptures.get(args[1].crop)?.frames.has(id)) throw screenshotPrivacyError("the target frame could not preserve its scroll position");
    return answer;
  };
  let res = await send(frameId);
  // a ref from a snapshot taken before the page loaded anew (refs across a load)
  const again = keptFor(tabId, frameId, res);
  if (again) res = await send(frameId, again);
  if (frameId === 0 && res && typeof res.error === "string" && MISS.test(res.error)) {
    const tokens = await frameTokens(tabId, deadline).catch(() => new Map());
    for (const id of tokens.values()) {
      if (Date.now() >= deadline) break;
      const r = await send(id).catch(() => null);
      if (r && !(typeof r.error === "string" && MISS.test(r.error))) return prefixed(r, id);
    }
  }
  if (domOp === "extract") res = await extractFrames(tabId, res, (args && args[0]) || {}, deadline);
  return frame || frameId === 0 ? res : prefixed(res, frameId);
}

// extract adds the text of each embedded frame shown in what it read, after
// the frame's own, under the <iframe>'s name: a page cannot read a frame of
// another site, and SheerID's form open over Adorama read as the empty
// dialog it sat in (10-19). A frame's lines stand in for the notes of a
// page that had none of its own. A frame is read plain: expand and scroll
// gather the page alone.
async function extractFrames(tabId, res, opts, until, tokens, visited = new Set()) {
  const value = res && res.value;
  if (!value || !Array.isArray(value.frames)) return res;
  const { frames, ...own } = value;
  tokens ??= await frameTokens(tabId, until, true).catch(() => null);
  if (!tokens) return { ...res, value: { ...own, incomplete: own.incomplete ?? FRAME_READ_INCOMPLETE } };
  let unread = false;
  const parts = (await Promise.all(frames.map(async ({ token: link, name }) => {
    const child = tokens.get(link);
    if (!child || visited.has(child.frameId) || Date.now() >= until) { unread = true; return null; }
    const { frameId, token } = child;
    visited.add(frameId);
    const childUntil = Math.min(until, Date.now() + CHILD_READ_MS);
    const read = await toTab(tabId, "extract", [{ ...opts, selector: undefined, expand: false, scroll: false }], childUntil - Date.now(), frameId, null, false, childUntil, token).catch(() => null);
    if (!read?.value) { unread = true; return null; }
    const inner = (await extractFrames(tabId, read, opts, until, tokens, visited))?.value;
    unread ||= !!inner?.incomplete;
    return inner?.text ? { name, inner } : null;
  }))).filter(Boolean);
  const incomplete = own.incomplete ?? (unread ? FRAME_READ_INCOMPLETE : undefined);
  if (!parts.length) return { ...res, value: incomplete ? { ...own, incomplete } : own };
  const { note, hint, total: _, ...rest } = own;
  const pieces = [...(own.text ? [{ text: own.text, total: own.total ?? own.text.length }] : []), ...parts.map((p) => ({ text: `${p.name}:\n${p.inner.text}`, total: p.name.length + 2 + (p.inner.total ?? p.inner.text.length) }))];
  const total = pieces.reduce((n, p) => n + p.total, 2 * (pieces.length - 1));
  const notes = [own.text ? note : undefined, ...parts.map((p) => p.inner.note)].filter(Boolean);
  const limit = opts.maxBytes || 20000;
  return {
    ...res,
    value: {
      ...rest,
      text: pieces.map((p) => p.text).join("\n\n").slice(0, Math.max(limit, opts.whole || 0)),
      truncated: own.truncated || total > limit,
      ...(total > limit && !unread ? { total } : {}),
      ...(incomplete && { incomplete }),
      ...(notes.length ? { note: notes.join("; ") } : {}),
      ...(own.text && hint ? { hint } : {}),
    },
  };
}

// A ref of an embedded frame reads "f<frameId>:<ref>", and the frame's own
// script knows only the ref: a stale ref it reports, a ref it names (a
// label to click, a cover's close controls), or a heal it made, gets the
// frame's prefix back, so the agent reads the ref it sent.
function prefixed(res, frameId) {
  if (res && typeof res.error === "string") {
    const error = res.error
      .replace(/^stale ref (\d+)/, `stale ref f${frameId}:$1`)
      .replace(/click its label \[(\d+)\]/, `click its label [f${frameId}:$1]`)
      .replace(/(its close controls? (?:is|are) )(.*)$/s, (_, lead, ways) => lead + ways.replace(/(^|, )\[(\d+)\]/g, `$1[f${frameId}:$2]`));
    return { ...res, error, ...(res.failure?.effect === "none" && res.failure?.recovery === "present"
      ? { failure: { ...res.failure, frame: frameId } } : {}) };
  }
  const healed = res && res.value && res.value.healed;
  if (!healed) return res;
  return { ...res, value: { ...res.value, healed: { ref: `f${frameId}:${healed.ref}`, now: `f${frameId}:${healed.now}` } } };
}

// ---------- refs across a load ----------
// A load starts a page's refs over, while the agent still holds the ones
// its snapshot gave: on 10-07 Akyl's audit agents ran goto on the page they
// were reading, then clicked a ref from their snapshot of it, and each
// click failed as a stale ref (partners, calendar, inbox). The fingerprints
// of the refs the tab's latest snapshot printed stay here, by frame, with
// the frame's address and the last ref its page gave then. An action whose
// page calls its ref stale goes once more with that ref's fingerprint, and
// the page heals the ref only at that address, its hash aside (adopt in
// content.js). A stale answer means the page did nothing, so sending again
// never acts twice. A full snapshot starts over; a narrower one keeps the
// other refs already shown at that address.
const snapshotRefs = new Map(); // tabId -> Map of frameId -> { url, last, fingerprints }

function rememberSnapshot(tabId, current, narrow) {
  for (const stored of current.values()) delete stored.refLines;
  const previous = narrow ? snapshotRefs.get(tabId) : undefined;
  const main = current.get(0);
  if (main?.url && previous?.get(0)?.url === main.url) {
    for (const [frameId, saved] of previous) {
      const stored = current.get(frameId);
      if (!stored) current.set(frameId, saved);
      else if (stored.url === saved.url) {
        stored.last = Math.max(stored.last, saved.last);
        stored.fingerprints = { ...saved.fingerprints, ...stored.fingerprints };
        const refs = Object.keys(stored.fingerprints);
        // Match the number of refs the page itself can keep.
        for (let i = 0; i < refs.length - 5000; i++) delete stored.fingerprints[refs[i]];
      }
    }
  }
  snapshotRefs.set(tabId, current);
}

// What an action whose answer calls its ref stale goes again with: the
// ref's fingerprint from the tab's latest snapshot, with that frame's
// address and last ref then; null when that snapshot printed no such ref.
function keptFor(tabId, frameId, res) {
  const stale = res && typeof res.error === "string" ? /^stale ref (\d+)/.exec(res.error) : null;
  const snap = stale && snapshotRefs.get(tabId)?.get(frameId);
  const fingerprint = snap && snap.fingerprints[stale[1]];
  return fingerprint ? { url: snap.url, last: snap.last, fingerprints: { [stale[1]]: fingerprint } } : null;
}

api.tabs.onRemoved.addListener((id) => { snapshotRefs.delete(id); });

// ---------- waiting in every frame ----------
// The first frame to show a local condition can answer a simple wait.
// Composite waits keep current evidence from each document instead.
const frameWaits = new Map(); // tabId -> Map of wait id -> { join, stop }
const WAIT_RECHECK_MS = 250;

function stopPageWait(tabId, frameId, id, won = false, token) {
  const msg = { __safariHarness: 1, id: nextId(), op: "waitStop", args: [id, won], ...(token && { frameToken: token }) };
  const scripted = ways.get(tabId)?.get(frameId) === "script";
  return sendUntilNavigation(tabId, msg, QUICK_MS, frameId, scripted).then((answer) =>
    answer ?? (scripted ? undefined : sendUntilNavigation(tabId, msg, QUICK_MS, frameId, true)));
}

function waitMembers(found) {
  const top = found.get(0);
  if (!Array.isArray(top?.required)) {
    const complete = found.has(0) && [...found.values()].every((e) => typeof e?.token === "string" && Number.isInteger(e.children)) &&
      1 + [...found.values()].reduce((n, e) => n + e.children, 0) === found.size;
    return { complete, members: found };
  }
  const index = new Map([...found.entries()].filter(([, e]) => typeof e?.path === "string").map(([id, e]) => [e.path, id]));
  const members = new Map([[0, top]]);
  const walk = [...top.required];
  let complete = typeof top.token === "string";
  while (walk.length) {
    const id = index.get(walk.pop());
    const frame = found.get(id);
    if (!frame || typeof frame.token !== "string" || !Array.isArray(frame.required)) {
      complete = false;
      continue;
    }
    if (members.has(id)) { complete = false; continue; }
    members.set(id, frame);
    for (const path of frame.required) walk.push(path);
  }
  return { complete, members };
}

const waitShape = (entry) => JSON.stringify(entry?.required ?? entry?.children ?? null);

async function waitInFrames(tabId, args, timeoutMs) {
  // A run needs the top document's baseline. A frame can vanish before
  // taking its own; it cannot then answer a changed-since-baseline wait.
  if (args[1]?.look != null) {
    const tokens = await frameTokens(tabId);
    const frameLimit = Math.min(timeoutMs, FRAMES_MS);
    const [top] = await Promise.all([toTab(tabId, "wait", args, timeoutMs),
      ...[...tokens.values()].map((frameId) => toTab(tabId, "wait", args, frameLimit, frameId).catch(() => null))]);
    return top;
  }
  const id = args[2] ?? nextId();
  const want = args[1] ?? {};
  const locator = typeof want.visible === "string" ? frameOf([want.visible]) : undefined;
  const primary = locator?.frameId ?? 0;
  const pinned = locator !== undefined && (primary !== 0 || /^\d+$/.test(want.visible));
  const topOnly = !args[0] && want.text == null && want.any == null && !want.changed && !want.quiet && want.visible == null && (want.ready === true || want.url != null);
  const frameWant = primary === 0 ? want : { ...want, visible: locator.args[0] };
  if (locator && !pinned || want.gone != null || ((want.url != null || want.quiet) && (args[0] || want.text != null || want.any != null || want.changed))) {
    return watchFrameConditions(tabId, args[0] ?? null, want, timeoutMs, id);
  }
  const deadline = Date.now() + timeoutMs;
  const asked = new Map();
  let currentTab = tabId;
  let currentWaits = frameWaits.get(currentTab) || new Map();
  frameWaits.set(currentTab, currentWaits);
  return new Promise((resolve, reject) => {
    const active = () => currentWaits.has(id);
    const end = (settle) => {
      if (!currentWaits.delete(id)) return;
      if (currentWaits.size === 0 && frameWaits.get(currentTab) === currentWaits) frameWaits.delete(currentTab);
      for (const [frameId, token] of asked) void stopPageWait(currentTab, frameId, id, false, token).catch(() => {});
      settle();
    };
    const stop = () => stopPageWait(currentTab, primary, id, false, asked.get(primary)).then((result) => {
      if (!result?.value?.ok) end(() => resolve({ value: { found: false } }));
    }, () => end(() => resolve({ value: { found: false } })));
    const join = (frameId, token) => {
      if ((pinned || topOnly) && frameId !== primary) return;
      if (!active() || (asked.has(frameId) && (token == null || asked.get(frameId) === token))) return;
      asked.set(frameId, token);
      const reqTab = currentTab;
      toTab(reqTab, "wait", [args[0] ?? null, frameWant, id], Math.max(deadline - Date.now(), 1000), frameId).then((res) => {
        if (currentTab !== reqTab) return;
        if (asked.get(frameId) === token && (frameId === primary || res?.value?.found)) end(() => resolve(res));
      }, (e) => {
        if (currentTab !== reqTab) return;
        if (frameId === primary && asked.get(frameId) === token) end(() => reject(e));
      });
    };
    const rebind = (nextTabId, nextWaits) => {
      if (!active()) return;
      currentTab = nextTabId;
      currentWaits = nextWaits;
      asked.clear();
      join(primary);
      if (!pinned && !topOnly) frameTokens(currentTab).then((tokens) => { for (const [token, frameId] of tokens) join(frameId, token); }, () => {});
    };
    currentWaits.set(id, { join, stop, rebind });
    join(primary);
    if (!pinned && !topOnly) frameTokens(currentTab).then((tokens) => { for (const [token, frameId] of tokens) join(frameId, token); }, () => {});
  });
}

function watchFrameConditions(tabId, selector, want, timeoutMs, id) {
  const deadline = Date.now() + timeoutMs;
  let currentTab = tabId;
  let currentWaits = frameWaits.get(currentTab) ?? new Map();
  frameWaits.set(currentTab, currentWaits);
  const states = new Map();
  let firstAddress = null;
  void api.tabs.get(currentTab).then((tab) => { firstAddress = waitAddress(tab.url); }, () => {});
  const { url, quiet, ...local } = want;
  const requireAbsence = want.gone != null;
  const locator = want.visible != null;
  let order = [];
  return new Promise((resolve, reject) => {
    let complete = false;
    let scan = null;
    let rescan = false;
    let version = 0;
    let checking = false;
    let stopping = false;
    let finishTimer;
    let refreshTimer;
    const active = () => currentWaits.has(id);
    let replacedTop = false;
    const miss = (value = { found: false }) => {
      const lines = value.meanwhile ?? [];
      const meanwhile = requireAbsence && (!complete || [...states].some(([frameId, state]) => frameId !== 0 && !state.sample))
        ? [...lines, "absence was not confirmed in every embedded frame"] : lines;
      if (!replacedTop) return end(meanwhile.length ? { ...value, meanwhile } : value);
      end({
        ...value,
        meanwhile: [...(firstAddress ? [`url was: ${firstAddress}`] : []), ...meanwhile.filter((line) => line !== "the page did not change")].slice(0, 3),
      });
    };
    const end = (value, winner, error) => {
      if (!currentWaits.delete(id)) return;
      clearTimeout(timer);
      clearTimeout(finishTimer);
      clearTimeout(refreshTimer);
      if (!currentWaits.size && frameWaits.get(currentTab) === currentWaits) frameWaits.delete(currentTab);
      for (const [frameId, state] of states)
        void stopPageWait(currentTab, frameId, state.id, state === winner, state.token).catch(() => {});
      if (error) { reject(error); return; }
      resolve({ value });
    };
    const stop = () => {
      if (stopping || !active()) return;
      stopping = true;
      const top = states.get(0);
      if (!top || top.finished) return miss(top?.finished);
      const reqTab = currentTab;
      stopPageWait(reqTab, 0, top.id, false, top.token).then((result) => {
        if (currentTab !== reqTab) return;
        if (!result?.value?.ok) miss();
      }, () => {
        if (currentTab === reqTab) miss();
      });
    };
    const timer = setTimeout(() => miss(), timeoutMs);
    const scheduleRetry = (kind, fn) => {
      const pending = kind === "finish" ? finishTimer : refreshTimer;
      if (pending || !active() || stopping || deadline - Date.now() <= WAIT_RECHECK_MS) return;
      const t = setTimeout(() => {
        if (kind === "finish") finishTimer = undefined;
        else refreshTimer = undefined;
        fn();
      }, WAIT_RECHECK_MS);
      if (kind === "finish") finishTimer = t;
      else refreshTimer = t;
    };
    const condition = (samples) => {
      const top = samples.get(0);
      if (!top?.gate) return null;
      if (requireAbsence && (!complete || [...samples.values()].some((sample) => sample?.gone !== true))) return null;
      if (locator) {
        for (const frameId of order) {
          const sample = samples.get(frameId);
          if (!sample) return null;
          if (sample.target) return sample.local?.found ? { frameId, value: sample.local } : null;
        }
        return null;
      }
      for (const [frameId, sample] of samples) if (sample?.local?.found === true) return { frameId, value: sample.local };
      return null;
    };
    const finish = () => {
      if (!active() || checking || stopping) return;
      const samples = new Map([...states].map(([frameId, state]) => [frameId, state.sample]));
      const chosen = condition(samples);
      const left = deadline - Date.now();
      if (!chosen || left <= 0) return;
      checking = true;
      const verified = version;
      const reqTab = currentTab;
      const earlier = locator ? new Set(order.slice(0, order.indexOf(chosen.frameId) + 1)) : null;
      const candidates = [...states].filter(([frameId]) => requireAbsence || (earlier ? earlier.has(frameId) : frameId === 0 || frameId === chosen.frameId));
      Promise.all(candidates.map(async ([frameId, state]) => {
        const result = await toTab(reqTab, "waitSample", [state.id], Math.min(left, QUICK_MS), frameId).catch(() => null);
        return [frameId, result?.value];
      })).then((observed) => {
        checking = false;
        if (currentTab !== reqTab || !active() || stopping) return;
        if (version !== verified) return finish();
        const fresh = new Map(observed);
        if (observed.some(([, sample]) => !sample)) { scheduleRetry("finish", finish); return; }
        if (requireAbsence && observed.some(([frameId, sample]) => waitShape(sample) !== states.get(frameId)?.shape)) {
          refresh();
          return;
        }
        const match = condition(fresh);
        if (!match) return;
        const already = !replacedTop && !want.changed && candidates.every(([, state]) => state.initial);
        const hint = already && requireAbsence ? `"${want.gone}" was not on the page as the wait began: it went before, or never showed; to know the next page is up, wait for text it shows` : undefined;
        end({ ...match.value, ...(already && { already }), ...(hint && { hint }) }, states.get(match.frameId));
      });
    };
    const join = (frameId, token, shape) => {
      const previous = states.get(frameId);
      if (!active() || typeof token !== "string") return;
      if (previous?.token === token && !previous.finished) {
        if (shape !== undefined) previous.shape = shape;
        return;
      }
      const left = deadline - Date.now();
      if (left <= 0) return;
      if (frameId === 0 && previous && previous.token !== token) replacedTop = true;
      version++;
      const state = { id: nextId(), token, shape, sample: null, initial: false, finished: null };
      states.set(frameId, state);
      const spec = frameId === 0 ? want : local;
      const reqTab = currentTab;
      toTab(reqTab, "wait", [selector, spec, state.id, { token, wait: id }], left, frameId).then((res) => {
        if (currentTab !== reqTab || !active() || states.get(frameId) !== state) return;
        state.finished = res?.value ?? { found: false };
        state.sample = null;
        version++;
        if (frameId === 0 && stopping) miss(state.finished);
        else scheduleRetry("refresh", refresh);
      }, (error) => {
        if (currentTab !== reqTab || !active() || states.get(frameId) !== state) return;
        state.finished = { found: false };
        state.sample = null;
        version++;
        if (frameId !== 0) scheduleRetry("refresh", refresh);
        else api.tabs.get(reqTab).then(() => stopping ? miss(state.finished) : scheduleRetry("refresh", refresh), () => {
          if (currentTab === reqTab) end(null, null, error);
        });
      });
    };
    const refresh = () => {
      if (!active() || stopping) return;
      if (scan) { rescan = true; return; }
      if (complete && requireAbsence) { complete = false; version++; }
      if (locator) { order = []; version++; }
      const reqTab = currentTab;
      scan = contentIn(reqTab).then(() => api.scripting.executeScript({
        target: { tabId: reqTab, allFrames: true },
        func: (checkAbsence) => (checkAbsence && window.__safariHarnessWaitInventory?.()) ||
          { token: window.__safariHarnessFrame || null, children: window.length },
        args: [requireAbsence],
      })).then((frames) => {
        if (currentTab !== reqTab || !active() || stopping || rescan) return;
        const found = new Map(frames.map(({ frameId, result }) => [frameId, result]));
        if (locator && found.has(0)) order = [0, ...[...found.keys()].filter((frameId) => frameId !== 0)];
        const result = waitMembers(found);
        complete = result.complete;
        if (complete) for (const [frameId, state] of states) if (!result.members.has(frameId)) {
          states.delete(frameId);
          version++;
          void stopPageWait(reqTab, frameId, state.id, false, state.token).catch(() => {});
        }
        for (const [frameId, entry] of result.members) {
          if (!requireAbsence && shutFrames.get(reqTab)?.has(frameId)) continue;
          join(frameId, entry?.token, waitShape(entry));
        }
        if (requireAbsence && !complete) scheduleRetry("refresh", refresh);
      }).catch(() => {}).finally(() => {
        if (currentTab !== reqTab) return;
        scan = null;
        if (rescan) { rescan = false; refresh(); }
        else finish();
      });
    };
    const update = (frameId, msg) => {
      const state = states.get(frameId);
      if (!state || state.id !== msg.id || state.token !== msg.token || state.finished || !msg.sample) return;
      version++;
      state.sample = msg.sample;
      state.initial = msg.initial === true;
      if (state.shape !== undefined && state.shape !== waitShape(msg.sample)) refresh();
      finish();
    };
    const rebind = (nextTabId, nextWaits) => {
      if (!active()) return;
      currentTab = nextTabId;
      currentWaits = nextWaits;
      states.clear();
      complete = false;
      order = [];
      scan = null;
      rescan = false;
      version++;
      clearTimeout(finishTimer);
      finishTimer = undefined;
      clearTimeout(refreshTimer);
      refreshTimer = undefined;
      void api.tabs.get(nextTabId).then((tab) => { firstAddress = waitAddress(tab.url); }, () => {});
      refresh();
    };
    currentWaits.set(id, {
      join: (frameId, token) => {
        if (states.get(frameId)?.token !== token) {
          if (!requireAbsence) join(frameId, token);
          refresh();
        }
      },
      stop,
      closed: () => end(null, null, new Error("that tab is gone; find it with tabs, or open it again")),
      update,
      rebind,
    });
    refresh();
  });
}

// Asks every frame of the tab what it holds (__safariHarnessProbe in
// content.js), top page first: a sign-in form or a bot check may sit in an
// embedded frame of another site. The top page is asked alone first, and
// the embedded frames get FRAMES_MS after it: one that answers nothing (a
// frame stuck loading) held every probe until the daemon gave up at 2 s,
// 1,060 times through 10-16, 35.8 minutes in all.
const FRAMES_MS = 500;
async function probeFrames(tabId, what, arg) {
  keepAwake(tabId);
  await waitReady(tabId, 15000);
  await unlessSilent(tabId, 0);
  await entering.get(tabId);
  const ask = (frames) => api.scripting.executeScript({
    target: { tabId, ...frames },
    func: (w, a) => (window.__safariHarnessProbe ? window.__safariHarnessProbe[w](a) : null),
    args: [what, arg ?? null],
  });
  let [top] = await ask({ frameIds: [0] });
  // Safari skipped injecting the top page's script (after a redirect): add it.
  if (!top?.result) {
    await ensureContent(tabId, 0);
    [top] = await ask({ frameIds: [0] });
  }
  const embedded = await bounded(ask({ allFrames: true }), "probe frames", Date.now() + FRAMES_MS).catch(() => []);
  let documentId;
  if (what === "challenge" && arg?.identifyDocument === true && typeof top?.result?.document === "string") {
    const completeTop = embedded.find((r) => r.frameId === 0);
    if (completeTop?.result?.document === top.result.document) {
      const documents = embedded.filter((r) => typeof r.result?.document === "string").sort((a, b) => a.frameId - b.frameId);
      documentId = await documentDigest(documents);
      top = completeTop;
    }
  }
  return [top, ...embedded.filter((r) => r.frameId !== 0)].filter((r) => r?.result).map((r) => {
    if (what !== "challenge" || arg?.identifyDocument !== true) return { frame: r.frameId, ...r.result };
    const { document: _document, ...facts } = r.result;
    return { frame: r.frameId, ...facts, ...(r.frameId === 0 && documentId ? { documentId } : {}) };
  });
}

// ---------- network and console capture ----------
// Both are read in the page's own world: the content script's fetch, XHR,
// and console are its own copies. dialogs.js logs requests in every frame
// from the start of each page's load, since a page may keep its own copy
// of fetch from its first script; start clears the log and stop ends it.
// The console patch goes in on the first start, so a page carries it only
// when asked.
const CAPTURE = { net: "net", netRead: "net", console: "console", consoleRead: "console" };

async function capture(tabId, op, args) {
  const kind = CAPTURE[op];
  drive(tabId);
  const cmd = op.endsWith("Read") ? "read" : args && args[0] ? "start" : "stop";
  if (kind === "console") {
    const readConsole = async () => {
      const [res] = await api.scripting.executeScript({ target: { tabId }, world: "MAIN", func: pageCapture, args: [kind, cmd] });
      return res?.result;
    };
    const present = await readConsole();
    if (present) return present;
    if (cmd === "read") return { entries: [] };
    if (cmd === "stop") throw new Error("reload this page (history, do: reload) to stop capture in its older console wrapper");
    await api.scripting.executeScript({ target: { tabId, frameIds: [0] }, world: "MAIN", files: ["dialogs.js"] });
    const installed = await readConsole();
    if (!installed) throw new Error("this page cannot capture its console: reload it (history, do: reload), then start console capture again");
    return installed;
  }
  const inFrames = () => api.scripting.executeScript({ target: { tabId, allFrames: true }, world: "MAIN", func: pageCapture, args: [kind, cmd] });
  const logging = (results) => results.some((r) => r.frameId === 0 && r.result);
  let results = await inFrames();
  // Safari skipped the page's script (after a redirect): add it, to log
  // from now on.
  if (!logging(results)) {
    await api.scripting.executeScript({ target: { tabId, frameIds: [0] }, world: "MAIN", files: ["dialogs.js"] });
    results = await inFrames();
    if (!logging(results)) throw new Error("this page is not logging its requests: reload it (history, do: reload), then use net again");
  }
  if (cmd !== "read") return { ok: true };
  const entries = results.flatMap((r) => (Array.isArray(r.result) ? r.result.map((e) => (r.frameId ? { ...e, frame: r.frameId } : e)) : []));
  return { entries: entries.sort((a, b) => a.t - b.t).slice(-100) };
}

async function readNetBody(tabId, frameId, key, deadline) {
  const request = typeof key?.request === "string";
  if (!request && !(typeof key?.url === "string" && Number.isFinite(key.t))) {
    return { error: "a network body needs a request ID or a URL and timestamp" };
  }
  const args = [request, request ? key.request : key.url, request ? 0 : key.t];
  const absent = { error: "this page keeps no request bodies: reload it (history, do: reload), then use net again" };
  const changed = { error: "the document changed before its response could be read" };
  const redact = (args, frameToken) => toTab(tabId, "redactNetBody", args, timeLeft(deadline), frameId, null, false, deadline, frameToken);
  const first = await redact([]);
  const token = first?.value;
  if (typeof token !== "string") return absent;
  let moved = false;
  const off = onNewDocument(tabId, frameId, () => { moved = true; });
  try {
    const target = { tabId, frameIds: [frameId] };
    const result = await beforeDeadline(deadline, "network response", () => (api.harness?.mainText
      ? api.harness.mainText(target, pageNetBody, args)
      : api.scripting.executeScript({ target, world: "MAIN", func: pageNetBody, args }).then(([reply]) => reply?.result)).catch(() => null));
    if (moved) return changed;
    const captured = typeof result !== "string" ? null : result[0] === "e" ? { error: result.slice(1) }
      : /^b[01][01]/.test(result) ? { truncated: result[1] === "1", arriving: result[2] === "1", text: result.slice(3) } : null;
    if (!captured) return absent;
    const safe = (await redact([captured], token))?.value?.body;
    if (moved || !safe) return changed;
    return typeof safe.error === "string" ? { error: safe.error } : { value: safe };
  } finally {
    off();
  }
}

function pageNetBody(request, value, t) {
  const body = window[Symbol.for("browser-harness.page")]?.readNetBody?.(request ? { request: value } : { url: value, t });
  if (typeof body?.error === "string") return `e${body.error}`;
  if (typeof body?.text === "string") return `b${body.truncated ? 1 : 0}${body.arriving ? 1 : 0}${body.text}`;
  return null;
}

// Runs in the page, so it must be self-contained.
function pageCapture(kind, cmd) {
  const page = window[Symbol.for("browser-harness.page")];
  if (kind === "net") {
    const net = page?.net;
    if (!net) return null;
    if (cmd === "read") return net.log.slice(-100);
    if (page.setNet) { page.setNet(cmd === "start"); return true; }
    if (cmd === "start") page.logNet?.();
    net.on = cmd === "start";
    if (net.on) net.log.length = 0;
    return true;
  }
  if (typeof page?.captureConsole === "function") return page.captureConsole(cmd);
  if (cmd === "read" && page) {
    const entries = (page.errors ?? []).map(({ t, message }) => ({ level: "error", text: message, t, uncaught: true }));
    return { entries };
  }
  return null;
}

// Runs in the page's own world, so it must be self-contained. A page that
// demands Trusted Types (YouTube, Google) refuses a plain string, so the
// code goes through a policy of our own. A page whose policy forbids eval
// may still run a script tag of its own kind: one with the nonce its own
// scripts carry, or one loaded from a blob: address. On 10-07 four page:
// true evals were refused on Robinhood, whose policy takes both, and on
// Slack, which takes blob:. A page that allows neither still refuses it.
async function pageEval(src, observeSource) {
  if (/(?:^|\.)slack\.com\.?$/i.test(location.hostname) &&
      (src.includes("texty_send_button") || (src.includes("texty_input") && /\bEnter\b|keyCode\s*[:=]+\s*13\b/.test(src)))) {
    return {
      error: "Sending from Slack's page skips draft approval. Draft the message with the Slack client, then show the owner the draft.",
      failure: { code: "blocked", effect: "none", next: "draft it with the Slack client and show the owner the draft" },
    };
  }
  const observed = observeSource === true ? { evalSource: { url: location.href, title: document.title } } : {};
  const code = `return (${src}\n)`;
  const refused = (e) => /unsafe-eval|Content Security Policy/i.test(String(e && e.message));
  async function asTag(e) {
    const key = crypto.getRandomValues(new Uint32Array(4)).join("_");
    const body = `document.currentScript[${JSON.stringify(key)}]((async () => { ${code} })());`;
    let result;
    const makeTag = () => {
      const tag = document.createElement("script");
      Object.defineProperty(tag, key, { configurable: true, value: (value) => {
        result = Promise.resolve(value).then((value) => ({ value }), (error) => ({ error }));
      } });
      return tag;
    };
    const answer = async () => {
      const settled = await result;
      if ("error" in settled) throw settled.error;
      return settled.value;
    };
    let policy;
    const typed = (kind, s) => {
      if (typeof trustedTypes === "undefined") return s;
      try {
        policy ??= trustedTypes.createPolicy(`browser-harness-${Math.random().toString(36).slice(2)}`, { createScript: (x) => x, createScriptURL: (x) => x });
        return kind === "url" ? policy.createScriptURL(s) : policy.createScript(s);
      } catch {
        return s;
      }
    };
    const nonce = [...document.querySelectorAll("script[nonce]")].map((s) => s.nonce || s.getAttribute("nonce")).find(Boolean);
    if (nonce) {
      const tag = makeTag();
      try {
        tag.nonce = nonce;
        tag.textContent = typed("script", body);
        document.documentElement.append(tag);
      } catch {
      } finally {
        delete tag[key];
        tag.remove();
      }
      if (result) return answer();
    }
    const url = URL.createObjectURL(new Blob([body], { type: "text/javascript" }));
    const tag = makeTag();
    try {
      const { promise: loaded, resolve } = Promise.withResolvers();
      tag.onload = tag.onerror = () => resolve();
      tag.src = typed("url", url);
      document.documentElement.append(tag);
      await loaded;
    } catch (tt) {
      if (/Trusted ?(?:Type|Script)/i.test(String(tt && tt.message || tt))) throw e;
      throw tt;
    } finally {
      delete tag[key];
      tag.remove();
      URL.revokeObjectURL(url);
    }
    if (result) return answer();
    throw e;
  }
  try {
    let v, run;
    const blocked = (e) => ({ error: String(e && e.message || e), failure: { code: "eval_compile_refused", effect: "none" } });
    try {
      run = new Function(code);
    } catch (e) {
      if (typeof trustedTypes !== "undefined" && /Trusted ?(?:Type|Script)/i.test(String(e && e.message || e))) {
        let script;
        try {
          const policy = trustedTypes.createPolicy(`browser-harness-${Math.random().toString(36).slice(2)}`, { createScript: (s) => s });
          script = policy.createScript(code);
        } catch (failure) {
          return blocked(failure);
        }
        try { run = new Function(script); } catch (failure) { e = failure; }
      }
      if (!run) {
        if (!refused(e)) {
          if (e instanceof SyntaxError) return blocked(e);
          throw e;
        }
        try { v = await asTag(e); } catch (failure) {
          if (failure === e) return blocked(e);
          throw failure;
        }
      }
    }
    if (run) v = await run();
    // Safari passes this result on as JSON and aborts the whole browser on a
    // NaN or Infinity anywhere in it, so it leaves as plain JSON.
    if (v === undefined) return { ok: true, result: null, ...observed };
    if (typeof v === "number" && !Number.isFinite(v)) return { ok: true, result: String(v), ...observed };
    try { return { ok: true, result: JSON.parse(JSON.stringify(v)), ...observed }; } catch { return { ok: true, result: String(v), ...observed }; }
  } catch (e) {
    return { error: String(e && e.message || e) };
  }
}

// Safari gives a page its address as a title until the page names itself,
// and a new page's script may name it just after it loads: a web page gets
// a moment for a title of its own, and without one it reports none.
function titled(tabId, ms = 1500, previousTitle) {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      api.tabs.onUpdated.removeListener(onUpdated);
      resolve(api.tabs.get(tabId).then((tab) => tab.title !== previousTitle ? tab : { ...tab, title: undefined }));
    };
    const onUpdated = (id, info, tab) => { if (id === tabId && info.title !== undefined && tab.title !== previousTitle && realTitle(tab)) done(); };
    const timer = setTimeout(done, ms);
    api.tabs.onUpdated.addListener(onUpdated);
    api.tabs.get(tabId).then((t) => { if ((realTitle(t) && t.title !== previousTitle) || !/^https?:/.test(t.url || "")) done(); }, () => done());
  });
}

// A title that only repeats the address is none.
function realTitle(t) {
  const bare = (s) => String(s || "").replace(/^[a-z]+:\/\/(www\.)?/i, "").replace(/\/$/, "");
  return t.title && bare(t.title) !== bare(t.url) ? t.title : undefined;
}

// ---------- screenshots ----------
// Safari captures only a window's visible tab: a tab behind another comes
// to the front for the capture and the tab that was there goes back. All
// that needs no drawing (the element's box, the page's height, the ref
// labels) happens first, so the user's tab is away only while the picture
// is taken. A tab in its own window (the window tool) is captured where it
// is.
async function dataUrlBitmap(url) {
  return createImageBitmap(await (await fetch(url)).blob());
}

async function pngOf(canvas) {
  const blob = await canvas.convertToBlob({ type: "image/png" });
  return base64Blob(blob);
}

function base64Blob(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ""));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

async function fetchLimited(url, limit, base64) {
  if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error("maxBytes must be a positive integer");
  const res = await fetch(url, { credentials: "omit" });
  const address = res.url || url;
  if (!res.ok) {
    void res.body?.cancel().catch(() => {});
    return { status: res.status, url: address, type: null, ...(base64 ? { data: "" } : { text: "" }), truncated: false };
  }
  const head = { status: res.status, url: address, type: res.headers.get("content-type") };
  const decoder = base64 ? undefined : new TextDecoder("utf-8", { ignoreBOM: true });
  const chunks = base64 ? [] : undefined;
  let size = 0, text = "", truncated = false;
  const reader = res.body?.getReader();
  if (reader) {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        const part = decoder ? decoder.decode(value, { stream: !done }) : value;
        if (part?.length) {
          const n = Math.min(limit - size, part.length);
          if (decoder) {
            const last = part.charCodeAt(n - 1);
            text += part.slice(0, last >= 0xd800 && last <= 0xdbff ? n - 1 : n);
          }
          else if (n) chunks.push(part.slice(0, n));
          size += n;
          if (n < part.length) {
            truncated = true;
            void reader.cancel().catch(() => {});
            break;
          }
        }
        if (done) break;
      }
    } finally {
      reader.releaseLock();
    }
  }
  const encoding = res.headers.get("content-encoding");
  const bytes = base64 && res.type !== "cors" && (!encoding || encoding.toLowerCase() === "identity") ? Number(res.headers.get("content-length")) : NaN;
  const total = !truncated ? size : Number.isSafeInteger(bytes) && bytes > limit ? bytes : undefined;
  return { ...head, ...(base64 ? { data: await base64Blob(new Blob(chunks)) } : { text }),
    truncated, ...(total === undefined ? {} : { total }) };
}

// A PNG's pixel size from its header (IHDR's width and height, bytes
// 16-23), read without decoding the picture.
function pngSize(base64) {
  const head = atob(base64.slice(0, 32));
  const at = (i) => ((head.charCodeAt(i) << 24) | (head.charCodeAt(i + 1) << 16) | (head.charCodeAt(i + 2) << 8) | head.charCodeAt(i + 3)) >>> 0;
  return { width: at(16), height: at(20) };
}

// A screen as a canvas, decoded only for a crop, a stitch or tiles.
async function canvasOf(shot) {
  if (shot.canvas) return shot.canvas;
  const bitmap = await dataUrlBitmap(`data:image/png;base64,${shot.png}`);
  try {
    shot.canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    shot.canvas.getContext("2d").drawImage(bitmap, 0, 0);
    return shot.canvas;
  } finally {
    bitmap.close();
  }
}

async function pageValue(tabId, op, args) {
  const res = await toTab(tabId, op, args, 10000);
  if (res && res.error) throw new Error(res.error);
  return res && res.value;
}

const FULL_PAGE_MAX = 12; // screens
// A page's animations stall in a tab behind another, and an agent worked
// around them by hand before its shots (S99PartA). Unless live, a shot
// first finishes the page's finite ones, and those they start, for up to
// SETTLE_MS.
const SETTLE_MS = 1000;

const captureWindows = new Map();
const cropCaptures = new Map();
const screenshotPrivacyError = (message) => new Error(`screenshot privacy: ${message}`);

async function protectedCapture(tabId, mark, phase, secrets, frameId = 0, token) {
  let value;
  try {
    const res = await toTab(tabId, "capturePrivacy", [mark, phase, secrets], 10000, frameId, null, false, undefined, token);
    if (res?.error) throw new Error(res.error);
    value = res?.value;
  }
  catch (error) {
    if (String(error.message).startsWith("screenshot privacy: ")) throw error;
    throw screenshotPrivacyError("the page could not confirm protection");
  }
  if (value?.ok !== true) throw screenshotPrivacyError("the page did not confirm protection");
  return value;
}

async function rememberCropFrame(tabId, mark, id, token) {
  const crop = cropCaptures.get(mark);
  if (crop?.tabId !== tabId || typeof token !== "string") return false;
  if (id === 0) return true;
  let frame = crop.frames.get(id);
  if (!frame) {
    frame = { token, ready: protectedCapture(tabId, mark, "start", [], id, token) };
    crop.frames.set(id, frame);
  }
  if (frame.token !== token) return false;
  await frame.ready;
  return cropCaptures.get(mark) === crop;
}

async function prepareCropRoute(tabId, mark, id, token) {
  if (cropCaptures.get(mark)?.tabId !== tabId || !id || typeof token !== "string") return false;
  const until = Date.now() + 3000;
  const lineage = frameLineage(await frameLayout(tabId, until), id, token);
  if (!lineage) return false;
  for (let at = lineage.length - 1; at >= 0; at--) {
    const { frame } = lineage[at];
    if (!await rememberCropFrame(tabId, mark, frame.frameId, frame.result.token)) return false;
  }
  return true;
}

async function privateGrab(tabId, windowId, mark, secrets) {
  let changed = false;
  const onUpdated = (id, info) => { if (id === tabId && (info.status === "loading" || info.url !== undefined)) changed = true; };
  const onActivated = (info) => { if (info.windowId === windowId && info.tabId !== tabId) changed = true; };
  api.tabs.onUpdated.addListener(onUpdated);
  api.tabs.onActivated.addListener(onActivated);
  let bitmap;
  try {
    const state = await protectedCapture(tabId, mark, "prepare", secrets);
    const viewport = state.source?.viewport;
    if (!viewport || ![viewport.width, viewport.height, viewport.devicePixelRatio].every((n) => Number.isFinite(n) && n > 0) ||
        typeof state.source.url !== "string" || typeof state.source.title !== "string" ||
        !Array.isArray(state.regions) || state.masked !== state.regions.length ||
        !state.regions.every((r) => [r.x, r.y, r.width, r.height].every(Number.isFinite) && r.x >= 0 && r.y >= 0 && r.width > 0 && r.height > 0 && r.x + r.width <= viewport.width && r.y + r.height <= viewport.height)) {
      throw screenshotPrivacyError("the page returned incomplete protection");
    }
    const painted = await toTab(tabId, "painted", [], 3000).catch(() => null);
    if (painted?.value?.ok !== true) throw screenshotPrivacyError("the protected page did not paint");
    const active = async () => (await api.tabs.query({ active: true, windowId })).some((t) => t.id === tabId);
    if (changed || !(await active())) throw screenshotPrivacyError("the protected tab is no longer visible");
    const capturedAt = new Date().toISOString();
    const raw = await api.tabs.captureVisibleTab(windowId, { format: "png" });
    await protectedCapture(tabId, mark, "check", secrets);
    if (changed || !(await active())) throw screenshotPrivacyError("the protected tab changed during capture");
    // A screen with nothing to mask keeps the PNG Safari took: decoding
    // and encoding it again took Ladybird's bridge 320-420 ms a retina
    // shot (11-29).
    if (state.regions.length === 0) {
      const png = raw.replace(/^data:[^,]*,/, "");
      return { png, ...pngSize(png), state, capturedAt };
    }
    bitmap = await dataUrlBitmap(raw);
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const ctx = canvas.getContext("2d");
    ctx.drawImage(bitmap, 0, 0);
    ctx.fillStyle = "#000";
    const sx = bitmap.width / viewport.width, sy = bitmap.height / viewport.height;
    for (const r of state.regions) {
      const x = Math.floor(r.x * sx), y = Math.floor(r.y * sy);
      ctx.fillRect(x, y, Math.ceil((r.x + r.width) * sx) - x, Math.ceil((r.y + r.height) * sy) - y);
    }
    return { canvas, width: canvas.width, height: canvas.height, state, capturedAt };
  } finally {
    bitmap?.close();
    api.tabs.onUpdated.removeListener(onUpdated);
    api.tabs.onActivated.removeListener(onActivated);
  }
}

async function captureTiles(canvas, tileHeight) {
  const tiles = [];
  for (let y = 0; y < canvas.height;) {
    const height = Math.min(tileHeight, canvas.height - y);
    const piece = new OffscreenCanvas(canvas.width, height);
    piece.getContext("2d").drawImage(canvas, 0, y, canvas.width, height, 0, 0, canvas.width, height);
    tiles.push({ data: await pngOf(piece), region: { x: 0, y, width: canvas.width, height } });
    if (y + height === canvas.height) break;
    y += height - 64;
  }
  return tiles;
}

async function screenshot(tabId, opts) {
  const { windowId } = await api.tabs.get(tabId);
  const previous = captureWindows.get(windowId) ?? Promise.resolve();
  const capture = previous.catch(() => {}).then(() => screenshotInWindow(tabId, windowId, opts));
  captureWindows.set(windowId, capture);
  try { return await capture; }
  finally { if (captureWindows.get(windowId) === capture) captureWindows.delete(windowId); }
}

async function screenshotInWindow(tabId, windowId, opts) {
  // Tile height and overlap are original raster pixels, independent of DPR.
  const tileHeight = opts.tileHeight ?? 1400;
  if (opts.tiles && (!Number.isInteger(tileHeight) || tileHeight < 256 || tileHeight > 8192)) throw new Error("tileHeight must be an integer from 256 to 8192 raster pixels");
  const beforeDocument = await upgradeDocumentId(tabId);
  const secrets = opts.secrets ?? [];
  const [front] = await api.tabs.query({ active: true, windowId });
  const flip = front && front.id !== tabId;
  const mark = crypto.randomUUID();
  let started = false;
  let stilled = false;
  let annotated = false;
  let restoreSelection = !!flip;
  const selectionChanged = (info) => {
    if (info.windowId === windowId && info.tabId !== tabId) restoreSelection = false;
  };
  let failure;
  let box;
  let page;
  const shots = [];
  const cropFrames = opts.ref ? new Map() : null;
  if (flip) api.tabs.onActivated.addListener(selectionChanged);
  try {
    // The tab comes to the front of its window before anything is measured:
    // Safari lays a background tab out at another height until it shows it
    // (1358 px hidden, 1320 px shown, 11-29), and every full shot of a
    // background tab failed as a page that changed size.
    if (flip) await api.tabs.update(tabId, { active: true });
    // A full shot loads the page's lazy images, and waits for its height to
    // hold before it measures the page and before each screen: loaded as the
    // shot scrolled to them, they changed the page's height and content
    // under it, and Wikipedia's layout follows its scroll a frame late
    // (Wikipedia in Ladybird, 11-29).
    const steady = () => toTab(tabId, "steady", [SETTLE_MS], SETTLE_MS + 2000).catch(() => {});
    if (opts.fullPage) {
      await toTab(tabId, "loadLazy", [SETTLE_MS], SETTLE_MS + 2000).catch(() => {});
      await steady();
    }
    started = true;
    const initial = await protectedCapture(tabId, mark, "start", secrets);
    if (cropFrames) {
      cropCaptures.set(mark, { tabId, frames: cropFrames });
      const found = await relayOp(tabId, "locate", [opts.ref, { crop: mark }], 10000);
      if (found?.error) throw new Error(found.error);
      if (!found?.value) throw new Error("the screenshot target did not provide a position");
      box = found.value;
    }
    page = opts.fullPage && !box ? initial : null;
    if (opts.annotate) { annotated = true; await pageValue(tabId, "annotate", [true]); }
    const settle = async () => {
      await toTab(tabId, "painted", [], 3000).catch(() => {});
      if (page) await steady();
      if (opts.live) return;
      const settled = await toTab(tabId, "settle", [SETTLE_MS], SETTLE_MS + 2000).catch(() => null);
      if (settled?.value?.finished) await toTab(tabId, "painted", [], 3000).catch(() => {});
    };
    // A page that changed between masking and capture (a playing video, an
    // endless animation: SR-6) is tried once more with them paused.
    const grab = async () => {
      await settle();
      let shot;
      try {
        shot = await privateGrab(tabId, windowId, mark, secrets);
      } catch (error) {
        // Each screen of a full shot gets its retry, with what plays on it
        // paused: a page loads images as it scrolls (Wikipedia, 11-29), and
        // the second screen to change failed at once once the first had
        // paused the page.
        if (!String(error.message).startsWith("screenshot privacy: the page changed during capture")) throw error;
        stilled = true;
        await pageValue(tabId, "stillPage", [true]);
        await settle();
        shot = await privateGrab(tabId, windowId, mark, secrets).catch((again) => {
          throw String(again.message).startsWith("screenshot privacy: the page changed during capture")
            ? screenshotPrivacyError("the page kept changing during capture, even with its video and animations paused; wait for it to settle, or read it as text")
            : again;
        });
      }
      shots.push(shot);
      await protectedCapture(tabId, mark, "clear", secrets);
      return shot;
    };
    if (!page) await grab();
    else {
      const viewport = page.source?.viewport;
      if (!viewport || !Number.isFinite(viewport.height) || viewport.height <= 0 || !Number.isFinite(page.page?.height)) throw screenshotPrivacyError("the page size could not be inspected");
      let covered = 0; // rows stitched, in the first screen's layout
      let offset = 0; // rows the page's content has moved up since the first screen
      let relaid = 0;
      let retaken = false;
      let height = page.page.height;
      const overlap = Math.min(4, Math.floor(viewport.height / 4));
      for (let y = 0; y < page.page.height && shots.length < FULL_PAGE_MAX; y = Math.max(0, covered - offset - overlap)) {
        // A page whose layout follows its scroll moves its content across
        // the seam: Wikipedia's header is 5 px shorter once scrolled
        // (11-29). An element at the seam, measured before and after the
        // scroll, says how far, and the screen is placed by it; one the move
        // left short of the seam is taken again from where the content went.
        const seam = shots.length ? (await pageValue(tabId, "seam", [covered - offset]))?.top : undefined;
        await pageValue(tabId, "eval", [`(scrollTo({left:0,top:${y},behavior:"instant"}), 1)`]);
        const shot = await grab();
        const actualY = shot.state.page?.y;
        if (!Number.isFinite(actualY) || actualY < 0 || !Number.isFinite(shot.state.page.height) ||
            shot.state.source.url !== page.source.url || shot.state.source.viewport.width !== viewport.width || shot.state.source.viewport.height !== viewport.height ||
            (shots.length > 1 && (shot.width !== shots[0].width || shot.height !== shots[0].height))) throw new Error("the page changed size or left a gap during full-page capture");
        page = shot.state;
        const moved = Number.isFinite(seam) ? (await pageValue(tabId, "seam", []))?.top : undefined;
        const shift = Number.isFinite(moved) ? Math.round(seam - moved) : 0;
        offset += shift;
        // A page that lays itself out anew partway is captured again from its
        // top at its new height, twice at most.
        if (Math.abs(page.page.height + offset - height) > 2) {
          if (relaid++ === 2) throw new Error("the page kept changing size during full-page capture");
          height = page.page.height;
          shots.length = 0;
          covered = 0;
          offset = 0;
          continue;
        }
        const placed = actualY + offset;
        if (placed > covered && shift && !retaken) {
          retaken = true;
          shots.pop();
          continue;
        }
        retaken = false;
        if (placed > covered + 2) throw new Error("the page changed size or left a gap during full-page capture");
        shot.y = Math.min(placed, covered);
        if (shots.length > 1 && shot.y + viewport.height <= covered) { shots.pop(); break; }
        covered = shot.y + viewport.height;
        if (covered >= page.page.height + offset) break;
      }
      if (offset) page = { ...page, page: { ...page.page, height: page.page.height + offset } };
    }
  } catch (error) {
    failure = error;
  } finally {
    const clean = async (run) => { try { await run(); } catch (error) { failure ??= error; } };
    cropCaptures.delete(mark);
    for (const [id, { token, ready }] of cropFrames ?? []) {
      await ready.catch(() => {});
      await clean(() => protectedCapture(tabId, mark, "restore", [], id, token));
    }
    if (started) await clean(() => protectedCapture(tabId, mark, "restore", secrets));
    if (annotated) await clean(() => pageValue(tabId, "annotate", [false]));
    if (stilled) await clean(() => pageValue(tabId, "stillPage", [false]));
    if (flip) {
      await clean(async () => {
        if (!restoreSelection) return;
        const [active] = await api.tabs.query({ active: true, windowId });
        if (restoreSelection && active?.id === tabId) await api.tabs.update(front.id, { active: true });
      });
      api.tabs.onActivated.removeListener(selectionChanged);
    }
  }
  if (failure) throw failure;
  const afterDocument = await upgradeDocumentId(tabId);
  if (beforeDocument && beforeDocument !== afterDocument) throw new Error("screenshot privacy: a page document changed during capture");
  const first = shots[0];
  let canvas = first.png === undefined ? first.canvas : undefined;
  const source = { ...first.state.source, capturedAt: first.capturedAt, width: first.width, height: first.height, privacy: { masked: shots.reduce((sum, shot) => sum + shot.state.masked, 0) } };
  const result = {};
  if (box) {
    const whole = await canvasOf(first);
    const sx = whole.width / source.viewport.width, sy = whole.height / source.viewport.height;
    const x = Math.max(0, Math.floor(box.x * sx)), y = Math.max(0, Math.floor(box.y * sy));
    const right = Math.min(whole.width, Math.ceil((box.x + box.width) * sx)), bottom = Math.min(whole.height, Math.ceil((box.y + box.height) * sy));
    if (right <= x || bottom <= y) throw new Error("the screenshot target is outside the captured viewport");
    canvas = new OffscreenCanvas(right - x, bottom - y);
    canvas.getContext("2d").drawImage(whole, x, y, canvas.width, canvas.height, 0, 0, canvas.width, canvas.height);
    source.crop = { x: x / sx, y: y / sy, width: canvas.width / sx, height: canvas.height / sy };
  } else if (page) {
    const scale = first.height / source.viewport.height;
    const last = shots[shots.length - 1];
    const pageHeight = Math.ceil(page.page.height * scale);
    const height = Math.min(pageHeight, Math.round(last.y * scale) + last.height);
    canvas = new OffscreenCanvas(first.width, height);
    const ctx = canvas.getContext("2d");
    for (const shot of shots) ctx.drawImage(await canvasOf(shot), 0, Math.round(shot.y * scale));
    result.screens = shots.length;
    result.cut = height < pageHeight;
  } else if (opts.tiles) {
    canvas ??= await canvasOf(first);
  }
  if (canvas) {
    source.width = canvas.width;
    source.height = canvas.height;
  }
  return { data: canvas ? await pngOf(canvas) : first.png, ...result, source, ...(beforeDocument ? { document: beforeDocument } : {}), ...(opts.tiles ? { tiles: await captureTiles(canvas, tileHeight) } : {}) };
}

function writePageCookie(origin, assignment) {
  if (location.origin !== origin) return false;
  window.document.cookie = assignment;
  return true;
}

async function writeCookie(tabId, cookie, onPage) {
  const tab = await api.tabs.get(tabId);
  const { hostname, origin } = new URL(cookie.url);
  let storeId = tab.cookieStoreId;
  if (storeId === undefined && api.cookies.getAllCookieStores) {
    const stores = await api.cookies.getAllCookieStores().catch(() => []);
    storeId = stores.find((store) => store.tabIds.includes(tabId))?.id;
  }
  if (storeId === undefined && tab.incognito !== false) return { status: "store_unavailable" };
  const scope = storeId === undefined ? {} : { storeId };
  const domain = cookie.domain ?? hostname;
  const exact = async () => (await api.cookies.getAll({ domain, name: cookie.name, ...scope })).filter((c) =>
    c.name === cookie.name && c.domain.replace(/^\./, "") === domain && c.path === cookie.path &&
    c.hostOnly === (cookie.domain === undefined) && c.partitionKey == null && !c.firstPartyDomain &&
    (storeId === undefined || c.storeId === storeId));
  const expired = cookie.expirationDate !== undefined && cookie.expirationDate <= Date.now() / 1000;
  try {
    const existed = expired && (await exact()).length > 0;
    if (onPage) {
      const attrs = [`${cookie.name}=${cookie.value}`, `path=${cookie.path}`];
      if (cookie.domain !== undefined) attrs.push(`domain=${cookie.domain}`);
      if (cookie.expirationDate !== undefined) attrs.push(`expires=${new Date(cookie.expirationDate * 1000).toUTCString()}`);
      if (cookie.secure) attrs.push("secure");
      const [write] = await api.scripting.executeScript({ target: { tabId, frameIds: [0] }, world: "ISOLATED", func: writePageCookie, args: [origin, attrs.join("; ")] });
      if (write?.result === false) return { status: "tab_changed" };
      if (write?.result !== true) return { status: "unverified" };
    } else {
      await api.cookies.set({ ...cookie, ...scope, ...(expired ? { expirationDate: 1 } : {}) });
    }
    const [entry, duplicate] = await exact();
    if (expired && !entry) return { status: existed ? "deleted" : "absent" };
    const actual = entry?.expirationDate;
    const requested = cookie.expirationDate;
    const lifetime = requested === undefined ? actual === undefined : typeof actual === "number" && actual > Date.now() / 1000 && Math.floor(actual) <= requested;
    if (!expired && entry && !duplicate && !entry.httpOnly && entry.value === cookie.value && entry.secure === cookie.secure && lifetime) {
      return actual === undefined ? { status: "stored" } : { status: "stored", expirationDate: actual };
    }
  } catch {
    // The attempt may already have reached the browser, and its error may contain the value.
  }
  return { status: "unverified" };
}

async function emptyStorage(expectedOrigin) {
  const { origin } = window.location;
  if (origin !== expectedOrigin) return { origin };
  window.localStorage.clear();
  window.sessionStorage.clear();
  for (const key of (await window.caches?.keys()) ?? []) await window.caches.delete(key);
  for (const r of (await window.navigator.serviceWorker?.getRegistrations()) ?? []) await r.unregister();
  const databases = await Promise.all((await window.indexedDB.databases()).map(({ name }) => new Promise((finish) => {
    if (typeof name !== "string") return finish("error");
    const deletion = window.indexedDB.deleteDatabase(name);
    deletion.addEventListener("success", () => finish("deleted"), { once: true });
    deletion.addEventListener("blocked", () => finish("blocked"), { once: true });
    deletion.addEventListener("error", () => finish("error"), { once: true });
  })));
  return { origin, databases };
}

// ---------- handlers ----------

async function handle(msg) {
  const { op, args = [] } = msg;
  // A tab id from before the extension reloaded names its tab's new id.
  // Every op with a number first takes a tab id, but these three.
  if (typeof args[0] === "number" && op !== "daemonPort" && op !== "windows.focus" && op !== "windows.resolve") args[0] = await resolveTab(args[0]);
  switch (op) {
    case "memory.configure": {
      const [config, revision, captureCurrent = true] = args;
      clearTimeout(memoryTimer);
      memoryPolicy = config;
      memoryRevision = revision;
      if (captureCurrent) void considerMemoryFront();
      return { ok: true };
    }
    case "memory.capture": {
      const [tabId, url, revision] = args;
      if (revision !== memoryRevision || !await memoryAllowed(tabId, url) || revision !== memoryRevision) return { skipped: true };
      // The user's own page holds no copy of content.js until one reads it.
      await putContent(tabId, { frameIds: [0] }, PING_MS);
      const result = await toTab(tabId, "memoryPage", [url], 5000);
      if (revision !== memoryRevision || !await memoryAllowed(tabId, url) || revision !== memoryRevision) return { skipped: true };
      if (result?.error) throw new Error("the page could not be read for memory");
      if (result?.value?.visible !== true) return { skipped: true };
      return result.value;
    }
    case "tabs.list": {
      const listBy = Date.now() + 2 * LIST_MS;
      const inventory = api.harness && await bounded(api.harness.tabInventory(), "tabs.query", listBy);
      const tabs = inventory ? inventory.tabs : await bounded(api.tabs.query({}), "tabs.query", listBy);
      // Every window has an active tab; front is the one in the window the
      // user had in front last, the tab tab: "front" names. shown is the one
      // Safari shows in front, which may be in an agent window an agent raised.
      // Past LIST_MS the tabs go without either, each partial with the phase
      // Safari did not answer (see LIST_MS).
      const until = Date.now() + LIST_MS;
      const fronts = await frontWindows(until, inventory).catch((e) => {
        if (!e.phase) throw e;
        return { partial: e.phase };
      });
      return tabs
        .filter((t) => t.id !== undefined)
        .map((t) => ({ id: t.id, url: t.url, title: t.title, active: !!t.active, windowId: t.windowId, ...(fronts.partial ? { partial: fronts.partial } : {}), ...(t.active && t.windowId === fronts.focused ? { front: true } : {}), ...(t.active && t.windowId === fronts.shown ? { shown: true } : {}) }));
    }
    case "tabs.open": {
      // owned: the daemon may close it, and its dialogs are answered here
      const [url, background, windowId, owned = background] = args;
      const known = await fileFirst(url);
      const navigate = api.harness?.navigate && !known && url && url !== "about:blank";
      const tab = await createInAgentWindow(windowId, { url: navigate ? undefined : known || !url ? "about:blank" : url, active: !background }, (placed) => {
        if (url === "about:blank" && blankTab(placed)) return;
        if (ready.get(placed.id) !== true) ready.set(placed.id, false);
        drive(placed.id);
      });
      const blank = url === "about:blank" && blankTab(tab);
      if (owned) await ownTab(tab.id);
      if (known) files.set(tab.id, known);
      let opened;
      try {
        opened = known || blank ? { tab, loading: false, file: known } : await openedOrFile(tab.id, url, Date.now() + 15000);
      } catch (error) {
        if (navigate) {
          closing.add(tab.id);
          await api.tabs.remove(tab.id).catch(() => closing.delete(tab.id));
        }
        throw error;
      }
      const { tab: t, loading, file } = opened;
      if (failedPage(t)) {
        closing.add(t.id);
        api.tabs.remove(t.id).catch(() => closing.delete(t.id));
        throw unopened(url);
      }
      return { id: t.id, url: file ? url : t.url, ...(realTitle(t) ? { title: t.title } : {}), windowId: t.windowId, ...(loading ? { loading: true } : {}), ...fileFields(file) };
    }
    // A page the user reopened from the agents page (daemon tools.ts
    // restoreClosedTab), in a window of its own in front of his: no tab
    // opens in a window that is already his (createInAgentWindow).
    case "tabs.restore": {
      const [url] = args;
      const [tab] = await harnessMade(async () => {
        const w = await api.windows.create({ url, focused: true });
        return w.tabs && w.tabs.length ? w.tabs : api.tabs.query({ windowId: w.id });
      });
      let proof;
      if (api.harness) {
        proof = await markKeptTab(tab.id, true).catch(() => null);
        if (!proof) {
          await api.tabs.remove(tab.id).catch(() => {});
          throw new Error("the browser could not verify the reopened page");
        }
      }
      return { id: tab.id, url: tab.url || url, ...(realTitle(tab) ? { title: tab.title } : {}), windowId: tab.windowId, ...(proof ? { keptProof: proof } : {}) };
    }
    case "tabs.close": {
      const [tabId, only, includePrefill] = args;
      if (only && !(await ownsTab(tabId))) return { ok: false };
      if (only && await inFront(tabId)) return { ok: false, front: true };
      if (only) {
        const frames = await bounded(api.scripting.executeScript({
          target: { tabId, allFrames: true },
          args: [only !== "idle" || includePrefill !== false],
          func: (protectPrefill) => {
            const doc = window.document;
            const focus = doc.activeElement;
            const opaqueFocus = (focus?.localName === "iframe" || focus?.localName === "frame") && !focus.contentDocument;
            const dirty = (protectPrefill || window.__safariHarnessEdited !== false) &&
              [...doc.querySelectorAll("input, textarea, select, [contenteditable]")].some((field) => {
                if (field.isContentEditable) return field.textContent.trim().length > 0;
                if (field.tagName === "SELECT") {
                  const options = [...field.options];
                  const hasDefault = options.some((option) => option.defaultSelected);
                  return options.some((option, index) => option.selected !== (hasDefault ? option.defaultSelected : index === 0 && !field.multiple));
                }
                if (field.type === "checkbox" || field.type === "radio") return field.checked !== field.defaultChecked;
                return field.value !== field.defaultValue;
              });
            return { opaqueFocus, dirty };
          },
        }), "forms", Date.now() + FORM_MS).catch(() => []);
        if (typeof frames.find((frame) => frame.frameId === 0)?.result?.dirty !== "boolean" ||
            frames.some((frame) => only === "idle" ? frame.result?.opaqueFocus === true : typeof frame.result?.dirty !== "boolean")) {
          return { ok: false, protected: "unreadable" };
        }
        if (frames.some((frame) => frame.result?.dirty === true)) return { ok: false, protected: "form" };
      }
      // resolve once Safari has dropped the tab, so a following list omits it
      let onRemoved;
      const gone = new Promise((resolve) => {
        onRemoved = (id) => { if (id === tabId) resolve({ ok: true }); };
        api.tabs.onRemoved.addListener(onRemoved);
      });
      // A native sheet on the tab (a sign-in or permission prompt) or a
      // window off screen can hold it open, and Safari then never answers:
      // on 09-27 three closes each hung 30 s behind an Apple sign-in sheet.
      // A tab of the harness's own is sent to a blank page then and closed
      // again each second: Safari stops waiting on a page that does not
      // answer a load (behind a print sheet, a close 7 s after the load
      // went through in 21 ms; one 1 s after it still hung).
      const timers = [];
      const within = (p, ms) => Promise.race([p, new Promise((resolve) => timers.push(setTimeout(resolve, ms, false)))]);
      closing.add(tabId);
      try {
        if (await within(api.tabs.remove(tabId).then(() => gone), 5000)) return gone;
        if (!only && await ownsTab(tabId)) {
          api.tabs.update(tabId, { url: "about:blank" }).catch(() => {});
          for (let i = 0; i < 10; i++) {
            if (await within(gone, 1000)) return gone;
            api.tabs.remove(tabId).catch(() => {});
          }
        }
        throw new Error("Safari did not close the tab: a native sheet (a sign-in or permission prompt) or a window off screen holds it. Tell the user; closing again will not help");
      } finally {
        for (const t of timers) clearTimeout(t);
        api.tabs.onRemoved.removeListener(onRemoved);
        closing.delete(tabId);
      }
    }
    case "tabs.navigate": {
      const [tabId, url] = args;
      const known = await fileFirst(url);
      if (known) return { id: tabId, url, ...fileFields(known) };
      const before = await api.tabs.get(tabId).catch(() => null);
      ready.set(tabId, false);
      keepAwake(tabId);
      if (!api.harness?.navigate) await api.tabs.update(tabId, { url });
      const changed = before?.url !== url;
      const { tab: t, loading, file } = await openedOrFile(tabId, url, Date.now() + 20000, changed ? before?.url : "", changed ? before?.title : undefined);
      if (failedPage(t)) throw unopened(url);
      return { id: t.id, url: file ? url : t.url, ...(realTitle(t) ? { title: t.title } : {}), ...(loading ? { loading: true } : {}), ...fileFields(file) };
    }
    case "tabs.activate": {
      const [tabId] = args;
      const t = await api.tabs.get(tabId);
      const w = await api.windows.update(t.windowId, { focused: true });
      await api.tabs.update(tabId, { active: true });
      return { ok: true, windowId: t.windowId, width: w.width, height: w.height };
    }
    // Shows a tab in its window and leaves the window where it is:
    // real_input presses an element through its window's accessibility
    // tree, which holds only the tab the window shows.
    case "tabs.select": {
      const [tabId] = args;
      await api.tabs.update(tabId, { active: true });
      return { ok: true };
    }
    case "tabs.url": {
      const [tabId, details] = args;
      const tab = await api.tabs.get(tabId);
      return details === true ? { id: tab.id, url: tab.url, title: tab.title, active: !!tab.active, windowId: tab.windowId } : tab.url ?? "";
    }
    case "relay": {
      const [tabId, domOp, domArgs, timeoutMs, frameId] = args;
      if (domOp in CAPTURE) return capture(tabId, domOp, domArgs);
      const version = memoryRevision;
      const reading = (domOp === "extract" || domOp === "snapshot") && !frameId && memoryPolicy.researchEnabled === true;
      const readArgs = (domOp === "extract" || domOp === "snapshot") ? [{ ...(domArgs?.[0] ?? {}), memoryResearch: reading }, ...(domArgs?.slice(1) ?? [])] : domArgs;
      const run = async (ms) => {
        const res = await relayOp(tabId, domOp, readArgs, ms, frameId);
        if (res?.error) throw Object.assign(new Error(res.error), res.failure ? { failure: res.failure } : {});
        return res?.value;
      };
      if (domOp === "eval" && readArgs?.[1]) return sourcedEval(tabId, readArgs[1], timeoutMs, run);
      const value = await run(timeoutMs);
      if (!value || typeof value !== "object" || !Object.hasOwn(value, "memorySource")) return value;
      const { memorySource, ...result } = value;
      if (!reading || !await publicMemorySource(tabId, memorySource, version)) return result;
      return { ...result, memorySource };
    }
    case "probe":
      return probeFrames(args[0], args[1], args[2]);
    case "daemonPort": {
      port = args[0];
      await api.storage.local.set({ daemonPort: port });
      const old = ws;
      try { old?.close(1000, "browser bridge port changed"); } catch {}
      if (ws === old) ws = null;
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
      connect();
      return { ok: true };
    }
    case "windows.focus": {
      const [windowId] = args;
      await api.windows.update(windowId, { focused: true });
      return { ok: true };
    }
    // A tab's window: its size and state, which a press through Safari's
    // accessibility tree finds it by (press_mark in daemon/tools.ts).
    case "windows.frame": {
      const [tabId] = args;
      const { windowId } = await api.tabs.get(tabId);
      const w = await api.windows.get(windowId);
      return { windowId, width: w.width, height: w.height, left: w.left, top: w.top, state: w.state };
    }
    case "cookies": {
      const [url] = args;
      if (!url || url.startsWith("about:")) return [];
      const all = await api.cookies.getAll({ url });
      return all.map((c) => ({ name: c.name, value: c.value, domain: c.domain, path: c.path, secure: c.secure, httpOnly: c.httpOnly, expirationDate: c.expirationDate }));
    }
    case "cookies.writeVerified":
      return writeCookie(args[0], args[1], args[2]);
    case "cookies.count":
    case "cookies.clear": {
      const [host] = args;
      const atHost = async () => (await api.cookies.getAll({ domain: host })).filter(c => c.domain.replace(/^\./, "") === host);
      const all = await atHost();
      if (op === "cookies.count") return all.length;
      if (!all.length) return { left: 0 };
      for (const tab of await api.tabs.query({})) {
        if ([tab.url, tab.pendingUrl].some(url => {
          const hostname = URL.parse(url ?? "")?.hostname;
          return hostname === host || hostname?.endsWith(`.${host}`);
        })) throw new Error(`A tab that can use cookies for ${host} is still open. No cookies were cleared.`);
      }
      // remove(url, name) can select an inherited cookie instead.
      await Promise.allSettled(all.filter(c => c.partitionKey === undefined && !c.firstPartyDomain).map(c => api.cookies.set({
        url: `https://${host}/`, name: c.name, path: c.path, expirationDate: 1, secure: c.secure, httpOnly: c.httpOnly,
        ...(c.hostOnly ? {} : { domain: c.domain }), ...(c.storeId ? { storeId: c.storeId } : {}),
      })));
      return { left: (await atHost()).length };
    }
    case "storage.clear": {
      const [tabId, origin] = args;
      if (typeof origin !== "string" || !/^https?:\/\//.test(origin)) throw new Error("storage clear needs an HTTP or HTTPS origin");
      const [r] = await api.scripting.executeScript({ target: { tabId, frameIds: [0] }, world: "ISOLATED", func: emptyStorage, args: [origin] });
      if (!r?.result) throw new Error("the page did not run the storage clear");
      if (r.result.origin !== origin) throw new Error("the tab is no longer on the requested origin");
      let blocked = 0, failed = 0;
      for (const outcome of r.result.databases) {
        if (outcome === "blocked") blocked++;
        else if (outcome !== "deleted") failed++;
      }
      if (blocked || failed) {
        const next = blocked ? "; close the tab holding the database open before clearing again" : "";
        throw new Error(`database removal was not confirmed (${blocked} blocked, ${failed} failed)${next}`);
      }
      return r.result;
    }
    case "dialogs": {
      const [tabId, policy] = args;
      if (policy) await store.set({ [`dialogs:${tabId}`]: policy });
      const res = await toTab(tabId, "dialogs", [policy || null]);
      if (res && res.error) throw new Error(res.error);
      return res && res.value;
    }
    case "evalPage": {
      const [tabId, src, frameId, timeoutMs, source, observeSource] = args;
      keepAwake(tabId);
      const run = async (ms) => {
        const [r] = await pageTimed(tabId, frameId, ms, api.scripting.executeScript({ target: { tabId, frameIds: [frameId] }, world: "MAIN", func: pageEval, args: [src, observeSource === true] }), src);
        if (!r) throw new Error("the page did not run it");
        if (r.result?.error) throw Object.assign(new Error(r.result.error), r.result.failure ? { failure: r.result.failure } : {});
        return r.result;
      };
      return source ? sourcedEval(tabId, source, timeoutMs, run) : run(timeoutMs);
    }
    case "fetchLimited":
      return fetchLimited(args[0], args[1], args[2]);
    case "fetchFile": {
      const [url] = args;
      const res = await fetch(url, { credentials: "include" });
      if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);
      const blob = await res.blob();
      const data = await base64Blob(blob);
      return { name: "", type: blob.type, size: blob.size, disposition: res.headers.get("content-disposition"), url: res.url, status: res.status, data };
    }
    case "shot":
      return screenshot(args[0], args[1] || {});
    case "window.resizeOwned": {
      const [tabId, size, claim, isolated] = args;
      const t = await resizeTarget(tabId, claim);
      const dims = { width: Math.round(size.width), height: Math.round(size.height) };
      const view = () => blankTab(t) ? undefined : toTab(tabId, "tabInfo", [], 5000).then((r) => r?.value?.viewport, () => undefined);
      const was = await view();
      let sized;
      if (await resizeSameWindow(t, claim)) {
        const before = await api.windows.get(t.windowId);
        if (!await resizeSameWindow(await resizeTarget(tabId, claim), claim)) throw new Error("the owned window changed before resizing");
        if (before.state === "normal" && before.width === dims.width && before.height === dims.height &&
            (blankTab(t) || (was && (!api.harness || (was.w === dims.width && was.h === dims.height))))) {
          return { ok: true, windowId: t.windowId, size: dims, viewport: was };
        }
        sized = await api.windows.update(t.windowId, { ...dims, state: "normal" });
        const stillOwned = await resizeTarget(tabId, claim).then((tab) => resizeSameWindow(tab, claim)).catch(() => false);
        if (!stillOwned) return { ok: false, windowId: t.windowId, size: { width: sized.width, height: sized.height }, missed: "the window changed tabs after resizing; no further resize was applied" };
        sized = await ownSize(t.windowId, dims);
      } else {
        if (isolated) throw new Error("the screenshot tab is no longer in its capture window");
        await resizeTarget(tabId, claim);
        const w = await api.windows.create({ tabId, focused: false });
        const moved = await api.tabs.query({ windowId: w.id });
        if (w.id === t.windowId || moved.length !== 1 || moved[0].id !== tabId) throw new Error("the browser did not put the owned tab alone in a new window");
        await markAgentWindow(w.id);
        sized = await ownSize(w.id, dims);
      }
      let viewport = await view();
      const changing = () => viewport && (api.harness
        ? viewport.w !== sized.width || viewport.h !== sized.height
        : was && viewport.w === was.w && viewport.h === was.h);
      for (const end = Date.now() + VIEWPORT_MS; changing() && Date.now() < end;) {
        const pause = Promise.withResolvers();
        setTimeout(pause.resolve, 100);
        await pause.promise;
        viewport = await view();
      }
      return { ok: true, windowId: sized.id, size: { width: sized.width, height: sized.height }, viewport };
    }
    // A window of an agent's own (daemon/spaces.ts), made without focus.
    case "windows.open": {
      const [url, size] = args;
      const dims = size ? { width: Math.round(size.width), height: Math.round(size.height) } : {};
      const [tab] = await harnessMade(async () => {
        const w = await api.windows.create({ url, focused: false, ...dims });
        return w.tabs && w.tabs.length ? w.tabs : api.tabs.query({ windowId: w.id });
      });
      // Only a window that holds this page alone is one of the agent's: a
      // Safari that opened the page in a window of the user's would make
      // his an agent window, and every open after it would go there.
      const beside = await api.tabs.query({ windowId: tab.windowId });
      send({ op: "note", kind: "tab placed", tab: tab.id, asked: "new window", landed: tab.windowId, agentWindow: beside.length === 1, notMade: beside.filter((t) => t.id !== tab.id && !harnessTabs.has(t.id) && !drivenTabs.has(t.id)).length });
      if (beside.length !== 1) {
        closing.add(tab.id);
        await api.tabs.remove(tab.id).catch(() => closing.delete(tab.id));
        throw new Error(`Safari opened the agent window's page in window ${tab.windowId}, which holds other tabs, so it was closed`);
      }
      await markAgentWindow(tab.windowId);
      await ownTab(tab.id);
      if (!size) return { windowId: tab.windowId, tabId: tab.id };
      const sized = await ownSize(tab.windowId, dims);
      return { windowId: tab.windowId, tabId: tab.id, size: { width: sized.width, height: sized.height } };
    }
    // The id a window the daemon knew before the extension reloaded has
    // now, or null once it is gone.
    case "windows.resolve": {
      const id = await resolveWindow(args[0]);
      return (await api.windows.get(id).then(() => true, () => false)) ? id : null;
    }
    case "tabs.keepProof":
      return markKeptTab(args[0]);
    case "tabs.toHis":
      if (typeof args[1] !== "string" || !args[1]) return { unverified: true };
      return toHis(args[0], args[1]);
    // Harness Browser's own (webkit/bridge.ts browser.harness): real input
    // into a tab off screen, a handoff's showing it to the user, and his
    // Safari cookies. Safari has none of these.
    case "native.input":
      if (!api.harness) throw new Error("native.input is Harness Browser's");
      return api.harness.input(args[0], args[1], args[2]);
    case "native.show":
      if (!api.harness) throw new Error("native.show is Harness Browser's");
      return api.harness.show(args[0], args[1], args[2], args[3]);
    case "native.showKept":
      if (!api.harness) throw new Error("native.showKept is Harness Browser's");
      if (typeof args[2] !== "string" || await keptProof(args[0]) !== args[2]) return { shown: false, unverified: true };
      return api.harness.show(args[0], true, args[1], true);
    case "cookies.import":
      if (!api.harness) throw new Error("cookies.import is Harness Browser's");
      return api.harness.importCookies(args[0], args[1]);
    case "ping":
      return "pong";
    default:
      throw new Error(`unknown bg op ${op}`);
  }
}

api.harness?.onPresentationEnded?.addListener((tab, presentation, kind) => send({ op: "presentationEnded", tab, presentation, kind }));


// Safari suspends idle workers; alarms wake us back up to reconnect.
if (api.alarms) {
  api.alarms.create("sh-keepalive", { periodInMinutes: 0.5 });
  api.alarms.onAlarm.addListener((a) => { if (a.name === "sh-keepalive") connect(); });
}

// ---------- page readiness ----------
// A tab is ready once its document's content script has reported in, or the
// tab reports "complete" (pages where content scripts cannot run). Waiting
// for "complete" alone also waits on ads and trackers: seconds more.
const ready = new Map(); // tabId -> true once the current document is ready
const readyWaiters = new Map(); // tabId -> Set of resolvers

function markReady(tabId) {
  ready.set(tabId, true);
  const waiters = readyWaiters.get(tabId);
  if (!waiters) return;
  readyWaiters.delete(tabId);
  for (const w of waiters) w();
}

api.tabs.onUpdated.addListener((id, info) => {
  if (info.status === "loading") ready.set(id, false);
  else if (info.status === "complete") markReady(id);
});
api.tabs.onRemoved.addListener((id) => {
  markReady(id);
  ready.delete(id);
  awake.delete(id);
  drivenRead.then(() => { if (drivenTabs.delete(id)) return store.set({ driven: [...drivenTabs] }); }).catch(() => {});
  harnessTabs.delete(id);
  api.storage.session?.remove(keptTabKey(id)).catch(() => {});
  store.remove(`dialogs:${id}`).catch(() => {});
  const drop = (tabs) => {
    for (const k of Object.keys(tabs)) if (tabs[k] === id) delete tabs[k];
  };
  adopted?.then(({ tabs }) => drop(tabs), () => {});
  void changeTabAliases(drop).catch(() => {});
});
// Embedded frames report too; only the top document makes the tab ready, and
// a frame that loads while a wait runs (a sign-in frame) joins the wait.
// Each gets back how to answer dialogs, if the harness owns its tab.
api.runtime.onMessage.addListener((m, sender) => {
  if (!m || !sender.tab) return;
  if (m.__safariHarnessWaitState === 1) {
    frameWaits.get(sender.tab.id)?.get(m.wait)?.update?.(sender.frameId || 0, m);
    return;
  }
  if (m.__safariHarnessReady !== 1) return;
  if (!sender.frameId) markReady(sender.tab.id);
  for (const w of frameWaits.get(sender.tab.id)?.values() ?? []) {
    if (sender.frameId || w.update) w.join(sender.frameId || 0, m.token);
  }
  return Promise.all([policyOf(sender.tab.id), drivenRead]).then(([dialogs]) => ({ dialogs, tab: sender.tab.id, window: sender.tab.windowId, net: dialogs !== null || drivenTabs.has(sender.tab.id) }));
});

// ---------- owned tabs ----------
// A tab the harness opened in the background, and any tab it opened in
// turn, answers its own dialogs (dismissing them unless the dialog tool
// says accept). The answer is kept per tab, so each new page in it gets it.
const store = api.storage.session || api.storage.local;

async function policyOf(tabId) {
  const key = `dialogs:${tabId}`;
  return (await store.get(key))[key] || null;
}

async function ownsTab(tabId) {
  return (await policyOf(tabId)) !== null;
}

async function resizeTarget(tabId, claim) {
  const tab = await api.tabs.get(tabId);
  if (claim?.windowId !== tab.windowId || !await ownsTab(tabId)) throw new Error("the tab moved or is not owned by the harness");
  return tab;
}

async function resizeSameWindow(tab, claim) {
  if (!claim.tabs || !windowLists.agentWindows.includes(tab.windowId)) return false;
  const present = await api.tabs.query({ windowId: tab.windowId });
  if (!present.some((page) => page.id === tab.id) || present.some((page) => !claim.tabs.includes(page.id))) throw new Error("the owned window has changed tabs");
  return true;
}

const blankTab = (tab) => !tab.url || tab.url === "about:blank";

// Also tells the page, which may have reported in before the tab was owned.
async function ownTab(tabId) {
  const policy = (await policyOf(tabId)) || { accept: false, text: null };
  await store.set({ [`dialogs:${tabId}`]: policy });
  // A fast open or popup may have loaded before its ownership was saved.
  const load = pageLoads.get(tabId);
  const tab = await api.tabs.get(tabId).catch(() => null);
  if (load) await reportLoad(tabId, load);
  else if (tab?.status === "complete") loaded(tabId, tab.url);
  if (tab && !blankTab(tab)) await toTab(tabId, "dialogs", [policy], 5000).catch(() => {});
}

// ---------- tabs gone ----------
// Why a tab the daemon names is gone. The answer once named the end of a
// turn, 20 minutes unused, or the user, whatever closed it: on 10-16 a
// Safari panic reset ended six hunt agents' windows, and each of 12 calls
// after was told its turn had ended (HuntsUsage). Safari says when a tab
// goes with its window, the harness marks its own closes, and the rest are
// the user's or the page's own. A tab not seen to go was given its id
// before this load of the extension. Kept in session storage, which
// outlives this page while Safari runs and empties as the extension goes.
const GONE_KEPT = 500;
const closedTabs = new Map(); // tabId -> { at, how: "harness" | "window" | "user" }
const closing = new Set(); // tabs the harness is closing now
const goneRead = store.get(["gone", "goneSince"]).then(async ({ gone = [], goneSince }) => {
  const seen = [...closedTabs];
  closedTabs.clear();
  for (const [id, closed] of [...gone, ...seen]) closedTabs.set(id, closed);
  if (goneSince === undefined) await store.set({ goneSince: Date.now() });
  return goneSince ?? Date.now();
}, () => Date.now());

api.tabs.onRemoved.addListener((id, info) => {
  closedTabs.delete(id);
  closedTabs.set(id, { at: Date.now(), how: closing.delete(id) ? "harness" : info?.isWindowClosing ? "window" : "user" });
  for (const old of closedTabs.keys()) {
    if (closedTabs.size <= GONE_KEPT) break;
    closedTabs.delete(old);
  }
  goneRead.then(() => store.set({ gone: [...closedTabs] })).catch(() => {});
});

// Whether tab tabId was gone before at: closed then, or unknown to Safari
// since the extension started, so a request that came at at reached no page.
// One it closed while the request ran may have acted first.
async function goneBefore(tabId, at) {
  await goneRead;
  const closed = Number.isSafeInteger(tabId) ? closedTabs.get(tabId) : undefined;
  return closed === undefined || closed.at <= at;
}

// What the daemon is told of a tab Safari no longer knows.
async function goneText(tabId) {
  const since = await goneRead;
  const closed = closedTabs.get(tabId);
  const ago = (at) => {
    const s = Math.round((Date.now() - at) / 1000);
    return s < 120 ? `${s} s` : s < 7200 ? `${Math.round(s / 60)} minutes` : `${Math.round(s / 3600)} hours`;
  };
  const why = !Number.isSafeInteger(tabId) ? ""
    : closed?.how === "harness" ? `: the harness closed it ${ago(closed.at)} ago, as its agent's turn or task ended, after it sat unused, or past its agent's limit of open tabs; to hold a tab of yours past your turn, open it with keep`
    : closed?.how === "window" ? `: it closed with its window ${ago(closed.at)} ago`
    : closed ? `: the user or its own page closed it ${ago(closed.at)} ago`
    : `: Safari has had no tab ${tabId} in the ${ago(since)} since the extension started, so it closed before then (Safari quit or crashed, or the extension reloaded), or that id was never a tab's`;
  return `that tab is gone${why}; find it with tabs, or open it again`;
}

// On 09-30 the daemon noted only loads a tool answered with: eval, a later
// redirect or refresh, and real input still looked like the user's visits.
// Safari's tab updates see all of those. drivenTabs is not ownership: an
// agent may read the user's tab without making its later visits the agent's.
const pageLoads = new Map();

function loaded(tabId, url, at = Date.now()) {
  if (!url) return;
  const before = pageLoads.get(tabId);
  if (before?.url === url) return;
  const load = { url, from: before?.url ? at : before?.from ?? at, to: at, loading: before?.loading ?? false, sent: false };
  pageLoads.set(tabId, load);
  void reportLoad(tabId, load);
}

async function reportLoad(tabId, load) {
  if (!load.url || load.sent || !(await ownsTab(tabId)) || load.sent) return;
  load.sent = send({ op: "load", url: load.url, from: load.from, to: load.to });
}

api.tabs.onUpdated.addListener((tabId, info, tab) => {
  const at = Date.now();
  // A reload visits the same address again. URL and complete updates of
  // that one load, including Safari's repeated unchanged URL, do not.
  if (info.status === "loading" && !pageLoads.get(tabId)?.loading) pageLoads.set(tabId, { from: at, loading: true });
  if (info.url || info.status === "complete") loaded(tabId, info.url || tab.url, at);
  if (info.status === "complete") {
    const load = pageLoads.get(tabId);
    if (load) load.loading = false;
  }
});


// The daemon's own closes (an agent gone, a tab left idle) take only a tab
// the harness owns, so an id Safari has since given another tab is left
// alone; an idle one stays while the user has it in front: in his own
// front window, or in an agent window Safari shows in front. On 10-05 an
// OAuth consent tab an agent had raised (activate) closed as its turn
// ended while he was authorizing in it, its callback with it (01a10ea8).
async function inFront(tabId) {
  const t = await api.tabs.get(tabId);
  if (!t.active) return false;
  // a front Safari cannot tell in time counts as his: the tab stays
  const until = Date.now() + LIST_MS;
  return frontWindows(until).then(({ focused, shown }) => t.windowId === focused || t.windowId === shown, (e) => {
    if (!e.phase) throw e;
    return true;
  });
}

// ---------- ids across a reload ----------
// Safari gives every tab and window a new id when the extension reloads (a
// deploy, or the daemon's reload in connect), and agents and the daemon
// still hold the old ones. Each page keeps the ids its tab and window had
// when it reported in (start.js, or content.js), in the extension's own
// world, which outlives the reload; Safari runs start.js again in each page
// as it reloads the extension, and that run keeps them. The extension reads
// those marks once it is reloaded, or at the first request for a tab or
// window Safari no longer knows: each old id maps to the new id, and the
// marks become the new ids for the next reload. The maps live in
// storage.local, which outlives a reload too; an alias goes with its tab.
// On a Mac nearly out of memory Safari refuses every write there ("Disk I/O
// error", 10-20 and 10-21) until it is quit: the ids still reach the daemon,
// and are only not kept for the next reload.
// The daemon is told each old tab id's new one (sendIds), so what it keeps
// per tab, and the ids agents hold, follow their tabs. What is kept here in
// session storage (the tabs the harness owns, and those it drives) does
// not: Safari empties session storage when it unloads the extension.
// A window is found through its pages, so an agent's window opens on one
// (the daemon's /space), not on about:blank, which has no content script.
let adopted = null;
let aliasesSaved = Promise.resolve();
function aliasStorage(write) {
  const next = aliasesSaved.then(write);
  aliasesSaved = next.catch(() => {});
  return next;
}

function readAliases(keys) {
  return bounded(api.storage.local.get(keys), "reading tab aliases", Date.now() + LIST_MS);
}

function changeTabAliases(change) {
  return aliasStorage(async () => {
    const { tabAliases = {} } = await readAliases("tabAliases");
    change(tabAliases);
    await api.storage.local.set({ tabAliases });
  });
}

function adoption() {
  return adopted ??= adopt().catch((error) => {
    adopted = null;
    throw error;
  });
}

async function resolveTab(tabId) {
  if (await api.tabs.get(tabId).then(() => true, () => false)) return tabId;
  return (await adoption()).tabs[tabId] ?? tabId;
}

async function resolveWindow(windowId) {
  if (await api.windows.get(windowId).then(() => true, () => false)) return windowId;
  return (await adoption()).windows[windowId] ?? windowId;
}

async function adopt() {
  const open = await api.tabs.query({});
  // A page that never answers (stuck loading, or a dialog holds it) held
  // adopt, and every list and close behind it: each mark gets MARK_MS. A
  // mark that answers later still maps (lateMark): its script has already
  // put the new id in the page, so no later read finds the old one. On
  // 11-16 a reload in a storm mapped 21 owned tabs and left 45 behind.
  const reads = open.map((t) => api.scripting.executeScript({
    target: { tabId: t.id, frameIds: [0] },
    func: (tab, win) => {
      const was = { tab: window.__safariHarnessTab, window: window.__safariHarnessWindow };
      window.__safariHarnessTab = tab;
      window.__safariHarnessWindow = win;
      return was;
    },
    args: [t.id, t.windowId],
  }).then(([r]) => r && r.result, () => undefined));
  const until = Date.now() + MARK_MS;
  const late = {};
  const marks = await Promise.all(reads.map((read) => bounded(read, "adopt", until).catch(() => late)));
  const ids = await aliasStorage(async () => {
    const { tabAliases: tabs = {}, windowAliases: windows = {} } = await readAliases(["tabAliases", "windowAliases"]);
    const marked = new Set(marks.map((mark) => mark?.tab));
    const reused = new Set((await Promise.all(open.filter((t) => Object.hasOwn(tabs, t.id) || marked.has(t.id)).map((t) =>
      bounded(api.tabs.get(t.id), "checking a reused tab id", Date.now() + LIST_MS).then(() => t.id, () => null),
    ))).filter((id) => id !== null));
    for (const [i, t] of open.entries()) {
      if (marks[i] === late) {
        reads[i].then((was) => lateMark(was?.tab, t.id, open));
        continue;
      }
      alias(tabs, marks[i]?.tab, reused.has(t.id) ? t.id : tabs[t.id] ?? t.id);
      alias(windows, marks[i]?.window, t.windowId);
    }
    const moved = { ...windows };
    for (const t of open) {
      if (reused.has(t.id)) delete tabs[t.id];
      delete windows[t.windowId];
    }
    await api.storage.local.set({ tabAliases: tabs, windowAliases: windows }).catch(() => {});
    return { tabs, windows, moved };
  });
  const { tabs, windows, moved } = ids;
  await Promise.all([
    updateList("agentWindows", (ids) => ids.map((id) => moved[id] ?? id)),
    updateList("focusOrder", (ids) => ids.map((id) => moved[id] ?? id)),
    ...Object.entries(tabs).map(([was, now]) => moveKeptProof(Number(was), now)),
  ]);
  if (Object.keys(tabs).length || Object.keys(windows).length) log("ids after the reload", JSON.stringify({ tabs, windows }));
  sendIds({ tabs, windows });
  return { tabs, windows };
}

// A page's old tab id that adopt read after it stopped waiting.
async function lateMark(was, now, open) {
  if (typeof was !== "number" || was === now || open.some((t) => t.id === was)) return;
  await moveKeptProof(was, now);
  adopted?.then((a) => alias(a.tabs, was, now), () => {});
  send({ op: "tab", kind: "renumbered", tabs: { [was]: now } });
  await changeTabAliases((tabs) => alias(tabs, was, now)).catch(() => {});
}

// The daemon keeps tab ids too (tools.ts), and agents hold them: it is told
// each old id and its tab's id now once they are read, and again each time
// it connects, since a restarted daemon has only its own list of tabs.
async function sendIds({ tabs }) {
  if (Object.keys(tabs).length > 0) send({ op: "tab", kind: "renumbered", tabs });
  try {
    const open = await bounded(api.tabs.query({}), "tabs.query", Date.now() + 2 * LIST_MS);
    const policies = await store.get(open.map(t => `dialogs:${t.id}`));
    const confirmed = {};
    for (const tab of open) if (policies[`dialogs:${tab.id}`]) confirmed[tab.id] = tab.id;
    if (Object.keys(confirmed).length > 0) send({ op: "tab", kind: "renumbered", tabs: confirmed });
  } catch (error) {
    log("could not confirm current owned tabs", String(error));
  }
}
api.runtime.onInstalled.addListener(() => { void adoption().catch(() => {}); });
// A tab moved to another window (window, or the user dragging it) marks
// that one.
api.tabs.onAttached.addListener((tabId, { newWindowId }) => {
  api.scripting.executeScript({
    target: { tabId, frameIds: [0] },
    func: (win) => { if (window.__safariHarnessTab !== undefined) window.__safariHarnessWindow = win; },
    args: [newWindowId],
  }).catch(() => {});
});

// Maps the old id was to now, and every id that named was before to now.
function alias(map, was, now) {
  if (typeof was !== "number" || was === now) return;
  for (const k of Object.keys(map)) if (map[k] === was) map[k] = now;
  map[was] = now;
}

// ---------- agent windows ----------
// The windows made for agents (windows.open, window), which never hold the
// user's front tab. Safari's getLastFocused names the newest window, even
// one made behind his without focus, so the order he focused windows in is
// kept here, and agent windows are left out when it is read. Both lists
// outlive a reload (adopt maps them to the new ids); a Safari that starts
// again numbers its windows anew, and they start empty.
// The lists are read once as this page starts, then each change writes
// through. Harness Browser's focus order only outlives an extension reload:
// its old windows and their ids are gone when the host itself restarts.
// Safari once left the list read unanswered long enough for tab: "front"
// to fail. A read it refuses or leaves unanswered is retried, first every
// LIST_MS, then less often. Never replace that read with an empty list.
const windowLists = { agentWindows: [], focusOrder: [] };
const focusStorage = api.harness ? api.storage.session : api.storage.local;
function readLists() {
  return new Promise((resolve) => {
    const began = Date.now();
    let wait = LIST_MS;
    let asks = 0;
    let noted = false;
    let again = null;
    const ask = () => {
      asks += 1;
      if (asks > 1 && !noted) noted = send({ op: "note", kind: "slow-phase", phase: "window lists", ms: Date.now() - began });
      if (asks > 3) wait = Math.min(wait * 2, 30_000);
      again = setTimeout(ask, wait);
      const keptLists = api.harness
        ? Promise.all([api.storage.local.get("agentWindows"), focusStorage.get("focusOrder")]).then(([windows, focus]) => ({ ...windows, ...focus }))
        : api.storage.local.get(Object.keys(windowLists));
      keptLists.then((kept) => {
        clearTimeout(again);
        resolve(kept);
      }, () => {});
    };
    ask();
  });
}
let listsChanged = readLists().then((kept) => {
  for (const key of Object.keys(windowLists)) windowLists[key] = kept[key] || [];
});
let listsSaved = Promise.resolve();

// One change to one list, after the read and every change before it.
function updateList(key, change) {
  const next = listsChanged.then(() => {
    const list = change(windowLists[key]);
    windowLists[key] = list;
    const storage = key === "focusOrder" ? focusStorage : api.storage.local;
    listsSaved = listsSaved.then(() => storage.set({ [key]: list })).catch(() => {});
  });
  listsChanged = next.catch(() => {});
  return next;
}

function markAgentWindow(id) {
  return updateList("agentWindows", (ids) => [...ids, id]);
}

// Every tab the harness opens goes into a window it made for an agent,
// never into one of the user's (his order of 11-18): this is the one place
// it makes a tab in a window that is already open. On 11-18 six tabs an
// agent's scripts opened on the work Mac went into the window he had in
// front, beside his own tab. So a window not on the list is refused, and a
// tab Safari puts in any other window is closed at once.
const NOT_AGENT = "is not an agent window";

async function agentWindow(windowId) {
  if (typeof windowId !== "number") {
    send({ op: "note", kind: "tab refused", asked: null });
    throw new Error(`no window was named, and the harness opens tabs only in an agent's window: one with no window ${NOT_AGENT}`);
  }
  const id = await resolveWindow(windowId);
  await bounded(listsChanged, "window lists", Date.now() + LIST_MS);
  if (!windowLists.agentWindows.includes(id)) {
    send({ op: "note", kind: "tab refused", asked: windowId, resolved: id });
    throw new Error(`window ${windowId} ${NOT_AGENT}, so no tab opens in it`);
  }
  return id;
}

async function createInAgentWindow(windowId, props, prepare) {
  const id = await agentWindow(windowId);
  const [tab] = await harnessMade(async () => {
    const made = await api.tabs.create({ ...props, windowId: id });
    const placed = await api.tabs.get(made.id).catch(() => made);
    void notePlaced(placed, id);
    if (placed.windowId === id) {
      prepare(placed);
      return [placed];
    }
    closing.add(placed.id);
    await api.tabs.remove(placed.id).catch(() => closing.delete(placed.id));
    throw new Error(`Safari put the new tab in window ${placed.windowId}, not in agent window ${id}, so it was closed; open it again`);
  }, id);
  return tab;
}

// Where each tab the harness made landed, in the journal: the window asked
// for, the one Safari put it in, whether that is an agent window, and how
// many tabs the harness did not make sit beside it there. The six Slack
// tabs that reached the user's window on 11-18 left no trace of where they
// were put, and no reproduction found how (16 runs, 0 misplaced).
async function notePlaced(tab, asked) {
  const beside = await bounded(api.tabs.query({ windowId: tab.windowId }), "tabs.query", Date.now() + LIST_MS).catch(() => null);
  send({
    op: "note", kind: "tab placed", tab: tab.id, asked, landed: tab.windowId,
    agentWindow: windowLists.agentWindows.includes(tab.windowId),
    notMade: beside === null ? null : beside.filter((t) => t.id !== tab.id && !harnessTabs.has(t.id) && !drivenTabs.has(t.id)).length,
  });
}

api.runtime.onStartup.addListener(() => {
  updateList("agentWindows", () => []);
  updateList("focusOrder", () => []);
  void aliasStorage(() => api.storage.local.remove(["tabAliases", "windowAliases"])).catch(() => {});
});
api.windows.onFocusChanged.addListener((id) => {
  if (id !== api.windows.WINDOW_ID_NONE) updateList("focusOrder", (ids) => [id, ...ids.filter((w) => w !== id)].slice(0, 10));
});
api.windows.onRemoved.addListener((id) => {
  updateList("agentWindows", (ids) => ids.filter((w) => w !== id));
  updateList("focusOrder", (ids) => ids.filter((w) => w !== id));
  api.storage.local.get("windowAliases").then(({ windowAliases }) => {
    if (!windowAliases) return;
    for (const k of Object.keys(windowAliases)) if (windowAliases[k] === id) delete windowAliases[k];
    return api.storage.local.set({ windowAliases });
  }).catch(() => {});
});

async function frontWindows(until, inventory) {
  // Right after a reload, the lists hold the old ids until adopt maps them.
  if (adopted) await bounded(adopted.catch(() => {}), "adopt", until);
  const [, windows, last] = await Promise.all([
    bounded(listsChanged, "window lists", until),
    inventory ? inventory.windows : bounded(api.windows.getAll(), "windows.getAll", until).then((open) => open.map((w) => w.id)),
    inventory ? inventory.last : bounded(api.windows.getLastFocused(), "windows.getLastFocused", until).then((w) => w.id, (e) => {
      if (e.phase) throw e;
      return undefined;
    }),
  ]);
  const { focusOrder, agentWindows } = windowLists;
  const ids = new Set(windows);
  let shown;
  for (const id of [...focusOrder, last, ...ids]) {
    if (!ids.has(id)) continue;
    shown ??= id;
    if (!agentWindows.includes(id)) return { focused: id, shown };
  }
  return { shown };
}

const keptTabKey = (tab) => `kept:${tab}`;

async function keptProof(tab) {
  const key = keptTabKey(tab);
  return (await api.storage.session?.get(key))?.[key];
}

async function markKeptTab(tab, newlyRestored = false) {
  if (!api.storage.session) return null;
  const previous = await keptProof(tab);
  if (typeof previous === "string") return previous;
  if (!newlyRestored && !await ownsTab(tab)) return null;
  const proof = crypto.randomUUID().replaceAll("-", "");
  await api.storage.session.set({ [keptTabKey(tab)]: proof });
  return proof;
}

async function moveKeptProof(from, to) {
  if (from === to || !api.storage.session) return;
  try {
    const proof = await keptProof(from);
    if (typeof proof !== "string") return;
    await api.storage.session.set({ [keptTabKey(to)]: proof });
    await api.storage.session.remove(keptTabKey(from));
  } catch (e) {
    log("could not carry kept tab proof", String(e));
  }
}

// A tab kept for the user leaves its agent window, which he does not look
// at, for the end of the window he had in front last, taking no focus.
// Only a normal, shown window as private as the tab takes it: the browser
// refuses to move a tab into a popup or across private browsing. With no
// such window, it goes to a new one. Answers where it went.
async function toHis(tabId, proof) {
  const until = Date.now() + LIST_MS;
  if (adopted) await bounded(adopted.catch(() => {}), "adopt", until);
  const [open] = await Promise.all([bounded(api.windows.getAll({ windowTypes: ["normal"] }), "windows.getAll", until), bounded(listsChanged, "window lists", until)]);
  if (proof !== undefined && await keptProof(tabId) !== proof) return { unverified: true };
  const tab = await api.tabs.get(tabId);
  if (proof !== undefined && !windowLists.agentWindows.includes(tab.windowId)) return { windowId: tab.windowId };
  const fits = new Set(open.filter((w) => !windowLists.agentWindows.includes(w.id) && w.state !== "minimized" && !!w.incognito === !!tab.incognito).map((w) => w.id));
  const his = [...windowLists.focusOrder, ...fits].find((id) => fits.has(id));
  const windowId = his === undefined ? (await api.windows.create({ tabId, focused: false })).id : his;
  if (his !== undefined) await api.tabs.move(tabId, { windowId, index: -1 });
  if (proof !== undefined && (await api.tabs.get(tabId)).windowId !== windowId) throw new Error("the browser did not confirm the kept tab's move");
  return { windowId };
}

// ---------- tabs agents work in ----------
// A tab the harness owns, opened, or sent a page request, and a tab one of
// those opened, keeps a request log on each new page (dialogs.js) and gets
// content.js in each frame: the page it shows once it is marked, and each
// new page as it reports in (start.js). Any other tab's page drops its log
// once it reports in, so the user's own tabs run their own fetch, and holds
// no content.js, which cost a page 0.9 MB of memory, and 0.4 MB more for
// each embedded frame (11-11). A tab is marked before its page can report
// in. Kept in session storage, which outlives this page while Safari runs.
const drivenTabs = new Set();
const drivenRead = store.get("driven").then(({ driven = [] }) => { for (const id of driven) drivenTabs.add(id); }, () => {});
// A request waits for the copies going into its tab before it asks a frame
// (toTab): the top page's, and, as an agent first comes to the tab, its
// embedded frames', for at most QUICK_MS, as one frame stuck loading holds
// up the rest (probeFrames). A frame that reports in later takes its copy
// without holding up the tab's requests.
const entering = new Map(); // tabId -> its copies of content.js going in
// Tabs whose embedded frames took no copies as an agent came, as Safari
// refused the call (a frame went to its next page as it ran): the tab's
// next request puts them in.
const unswept = new Set();

function drive(tabId) {
  if (!drivenTabs.has(tabId)) {
    drivenTabs.add(tabId);
    drivenRead.then(() => store.set({ driven: [...drivenTabs] })).catch(() => {});
    goingIn(tabId, putContent(tabId, { frameIds: [0] }, QUICK_MS));
  } else if (!unswept.delete(tabId)) return;
  goingIn(tabId, putContent(tabId, { allFrames: true }, QUICK_MS, () => {
    if (drivenTabs.has(tabId)) unswept.add(tabId);
  }));
}

function goingIn(tabId, copies) {
  const all = Promise.all([entering.get(tabId), copies]);
  entering.set(tabId, all);
  all.finally(() => { if (entering.get(tabId) === all) entering.delete(tabId); });
}

// The tab is one agents work in, with a copy in each frame.
async function contentIn(tabId) {
  drive(tabId);
  await entering.get(tabId);
}

// Each frame's start.js reports in as its page loads. One in a tab agents
// work in or the harness owns gets content.js, which reports in itself
// once it runs; any other gets none, and is told to drop its request log.
// A top page that got none makes the tab ready. A tab the harness owns gets
// its dialog policy back at once, so dialogs.js answers the page's dialogs
// before content.js is
// in. From a top page's report on, the tab's requests wait for its copy,
// the reads that decide whether it gets one included, and a read Safari
// refuses fails none of them: that report tells a pending request its page
// is new (onNewDocument), and the request asked again would otherwise
// reach the page before its copy.
api.runtime.onMessage.addListener((m, sender) => {
  if (!m || m.__safariHarnessStart !== 1 || !sender.tab) return;
  const tabId = sender.tab.id;
  const frameId = sender.frameId || 0;
  let openings;
  for (const [settled, windowId] of creating) {
    if (windowId !== undefined && sender.tab.windowId === windowId) (openings ??= []).push(settled);
  }
  const decide = () => Promise.all([policyOf(tabId), drivenRead]).then(([dialogs]) => {
    const content = dialogs !== null || drivenTabs.has(tabId);
    if (!content && frameId === 0) markReady(tabId);
    return { content, dialogs, copy: content ? putContent(tabId, { frameIds: [frameId] }, PING_MS) : null };
  });
  const decided = openings ? Promise.all(openings).then(decide) : decide();
  if (frameId === 0) goingIn(tabId, decided.then(({ copy }) => copy, () => {}));
  return decided.then(({ content, dialogs }) => ({ content, dialogs, tab: tabId, window: sender.tab.windowId }));
});

// ---------- tabs that change id, and popups ----------
// Safari may swap a tab for another under a new id (a page it prepared
// ahead, shown in the tab's place). What is kept for the old id moves to the
// new one, the old id becomes an alias of it (see "ids across a reload"),
// and the daemon moves what it keeps (continuity.ts).
if (api.tabs.onReplaced) {
  api.tabs.onReplaced.addListener(async (added, removed) => {
    if (acting.has(removed)) {
      const actEntry = acting.get(removed);
      acting.delete(removed);
      actEntry.tabId = added;
      acting.set(added, actEntry);
    }
    if (frameWaits.has(removed)) {
      const oldWaits = frameWaits.get(removed);
      frameWaits.delete(removed);
      const nextWaits = frameWaits.get(added) ?? new Map();
      frameWaits.set(added, nextWaits);
      for (const [wid, w] of oldWaits) {
        nextWaits.set(wid, w);
        w.rebind?.(added, nextWaits);
      }
    }
    discardDocument(removed, { replaced: true });
    if (harnessTabs.delete(removed)) harnessTabs.add(added);
    const kept = moveKeptProof(removed, added);
    for (const map of [awake, snapshotRefs]) {
      if (!map.has(removed)) continue;
      map.set(added, map.get(removed));
      map.delete(removed);
    }
    adopted?.then((a) => alias(a.tabs, removed, added), () => {});
    void changeTabAliases((tabs) => alias(tabs, removed, added)).catch(() => {});
    if (drivenTabs.delete(removed)) drive(added);
    // a wait for the old page to be ready waits for the new one
    const waiters = readyWaiters.get(removed);
    readyWaiters.delete(removed);
    ready.delete(removed);
    if (waiters) {
      if (!readyWaiters.has(added)) readyWaiters.set(added, new Set());
      for (const w of waiters) readyWaiters.get(added).add(w);
      api.tabs.get(added).then((t) => { if (ready.get(added) === true || t.status === "complete") markReady(added); }, () => {});
    }
    await kept;
    send({ op: "tab", kind: "replaced", from: removed, to: added });
    const policy = await policyOf(removed);
    if (policy) {
      await store.set({ [`dialogs:${added}`]: policy });
      await store.remove(`dialogs:${removed}`);
      await ownTab(added);
    }
  });
}

// ---------- tabs a page opens ----------
// Safari can omit the opener, so use the browser's window placement to
// limit which tabs a page hint can pair.
const POPUP_MS = 1000;
const ADDRESS_MS = 15_000;
const acting = new Map(); // tabId -> act's claim, while an action on it runs
const announced = new Map();
const unclaimed = new Map();
const freshWindows = new Map();
api.windows.onCreated?.addListener(({ id }) => {
  const at = Date.now();
  for (const [key, opened] of freshWindows) if (at - opened >= ADDRESS_MS + POPUP_MS) freshWindows.delete(key);
  freshWindows.set(id, at);
});
api.windows.onRemoved.addListener((id) => freshWindows.delete(id));
// Tabs the harness makes (tabs.open, windows.open) are no page's.
const harnessTabs = new Set();
const creating = new Map(); // creation finished -> its intended window, when known

// Makes tabs through Safari, which may tell of one (onCreated) before the
// call that made it answers: a tab made while one runs waits for it.
async function harnessMade(make, windowId) {
  let done;
  const settled = new Promise((resolve) => { done = resolve; });
  creating.set(settled, windowId);
  try {
    const made = await make();
    for (const t of made) harnessTabs.add(t.id);
    return made;
  } finally {
    creating.delete(settled);
    done();
  }
}

function popupAddress(url) {
  if (typeof url !== "string" || !url) return undefined;
  try {
    const address = new URL(url);
    return !["about:", "favorites:"].includes(address.protocol) ? address.href : undefined;
  } catch {
    return undefined;
  }
}

function intents(at = Date.now()) {
  for (const [id, intent] of announced) {
    if (at - intent.at >= ADDRESS_MS + POPUP_MS) announced.delete(id);
  }
  return [...announced];
}

const closeInTime = (a, b) => Math.abs(a.at - b.at) < POPUP_MS;
const candidates = (intent, opener) => [...unclaimed.values()].filter((entry) => entry.eligible && entry.tab.id !== opener && closeInTime(entry, intent));
const openedWindowWith = (entry) => Math.abs(entry.at - freshWindows.get(entry.windowId)) < POPUP_MS;
const matchesAddress = (entry, intent) => entry.url && entry.url === intent.url &&
  (entry.windowId === intent.windowId || openedWindowWith(entry));

function matchAddress(entry) {
  if (!entry.eligible || !entry.url || Date.now() - entry.at >= ADDRESS_MS) return false;
  const matching = intents().filter(([id, intent]) => id !== entry.tab.id && closeInTime(entry, intent) && matchesAddress(entry, intent));
  if (matching.length !== 1) return false;
  const [[opener, intent]] = matching;
  if (candidates(intent, opener).filter((tab) => matchesAddress(tab, intent)).length !== 1) return false;
  return claimPopup(entry, opener);
}

function claimPopup(entry, opener) {
  unclaimed.delete(entry.tab.id);
  clearTimeout(entry.timer);
  announced.delete(opener);
  adoptPopup(entry.tab, opener);
  return true;
}

const canPairIn = (entry, intent) => entry.windowId === intent.windowId
  ? windowLists.agentWindows.includes(entry.windowId)
  : openedWindowWith(entry);

function fallbackIntent(entry) {
  const options = intents().filter(([id, intent]) => id !== entry.tab.id && closeInTime(entry, intent) && canPairIn(entry, intent));
  return options.length === 1 ? options[0] : null;
}

function onlyCandidate(entry, opener, intent) {
  if (intent.ambiguous) return false;
  if (candidates(intent, opener).some((other) => other !== entry && canPairIn(other, intent))) {
    intent.ambiguous = true;
    return false;
  }
  return true;
}

async function matchUnambiguous(entry, t, opener, intent) {
  if (t.windowId !== entry.windowId || !onlyCandidate(entry, opener, intent) || !(await ownsTab(opener))) return false;
  const tabs = await api.tabs.query({ windowId: t.windowId });
  if (!tabs.some((tab) => tab.id === t.id)) return false;
  if (t.windowId !== intent.windowId && tabs.length !== 1) return false;
  const others = tabs.filter((tab) => tab.id !== t.id);
  if (!(await Promise.all(others.map((tab) => ownsTab(tab.id)))).every(Boolean)) return false;
  if (unclaimed.get(t.id) !== entry || announced.get(opener) !== intent || fallbackIntent(entry)?.[0] !== opener ||
      !onlyCandidate(entry, opener, intent)) return false;
  return claimPopup(entry, opener);
}

// The tab goes to the action running on its opener. Outside an action, one
// an owned tab's page opens on its own (a sign-in popup a script opens
// later) is owned too, and the daemon gives it to the agent that owns the
// opener; a tab the user's own tabs open stays his. The daemon hears of it
// once it has an address, which tells the agent what it is.
function adoptPopup(t, opener) {
  const claim = acting.get(opener)?.claim;
  if (claim) return claim(t);
  setTimeout(async () => {
    if (drivenTabs.has(t.id) || !(await ownsTab(opener))) return;
    drive(t.id);
    if (ready.get(t.id) !== true) ready.set(t.id, false);
    await ownTab(t.id);
    await waitReady(t.id, 3000);
    const now = await api.tabs.get(t.id).catch(() => null);
    if (now) readyUnlessLoading(now);
    send({ op: "tab", kind: "popup", tab: t.id, opener, url: (now ?? t).url || t.pendingUrl || "" });
  }, 0);
}

// A tab a page opens is not ready until its page reports in (claim in act,
// adoptPopup). One that reads "complete" once that wait ends is loading
// nothing more: a blank one takes no script, so it never reports in, and
// each request to it waited 15 s for a page before failing (01a0f14c,
// 09-30). It is ready as it stands; a load in it later is waited for.
function readyUnlessLoading(t) {
  if (t.status === "complete") markReady(t.id);
}

function announce(opener, windowId, address) {
  if (api.harness) return;
  const intent = { windowId, at: Date.now(), url: popupAddress(address) };
  announced.set(opener, intent);
  const matches = candidates(intent, opener).filter((entry) => matchesAddress(entry, intent));
  if (matches.length === 1) matchAddress(matches[0]);
}

api.runtime.onMessage.addListener((m, sender) => {
  if (m && m.__safariHarnessPopup === 1 && sender.tab) announce(sender.tab.id, sender.tab.windowId, m.url);
});

api.tabs.onCreated.addListener(async (t) => {
  if (api.harness && t.openerTabId === undefined) return;
  const entry = { tab: t, windowId: t.windowId, at: Date.now(), url: popupAddress(t.pendingUrl) ?? popupAddress(t.url), eligible: false };
  if (t.openerTabId === undefined) unclaimed.set(t.id, entry);
  if (creating.size) await Promise.all(creating.keys());
  if (harnessTabs.has(t.id)) {
    unclaimed.delete(t.id);
    return;
  }
  if (t.openerTabId !== undefined) return claimPopup(entry, t.openerTabId);
  if (unclaimed.get(t.id) !== entry) return;
  entry.eligible = true;
  if (matchAddress(entry)) return;
  // The fallback waits until the intent's whole tab-creation interval
  // closes. Matching addresses can claim immediately.
  timeStray(entry, entry.at + POPUP_MS);
});

// A tab the browser made in an agent window that no call of the harness's
// made waits for a page to claim it (announce), as a popup is. A tab may
// show no address yet: on 11-20 one showed none for over 740 ms after it
// appeared, and one by 1.5 s. A tab with none is looked at again when the
// browser reports its address, until ADDRESS_MS after it appeared. One no
// page claims stays where it is: agent windows hold no tab of the user's.
function timeStray(entry, deadline) {
  clearTimeout(entry.timer);
  entry.timer = setTimeout(() => {
    claimLate(entry).catch((e) => {
      if (unclaimed.get(entry.tab.id) === entry) unclaimed.delete(entry.tab.id);
      log("tab in an agent window not claimed", String(e));
    });
  }, Math.max(0, deadline - Date.now()));
}

async function claimLate(entry) {
  const tabId = entry.tab.id;
  await Promise.all([adopted?.catch(() => {}), listsChanged, drivenRead]);
  const t = await api.tabs.get(tabId);
  if (unclaimed.get(tabId) !== entry) return;
  entry.url ??= popupAddress(t.pendingUrl) ?? popupAddress(t.url);
  if (matchAddress(entry)) return;
  const guess = fallbackIntent(entry);
  if (guess) {
    const [opener, intent] = guess;
    const after = Math.max(entry.at, intent.at) + POPUP_MS;
    if (Date.now() < after) return timeStray(entry, after);
    if (await matchUnambiguous(entry, t, opener, intent)) return;
    if (unclaimed.get(tabId) !== entry) return;
  }
  if (!entry.url && Date.now() - entry.at < ADDRESS_MS) return timeStray(entry, entry.at + ADDRESS_MS);
  unclaimed.delete(tabId);
  clearTimeout(entry.timer);
}
api.tabs.onUpdated.addListener((id, info, tab) => {
  const entry = unclaimed.get(id);
  if (!entry || entry.url) return;
  entry.url = popupAddress(tab?.pendingUrl) ?? popupAddress(info.url) ?? popupAddress(tab?.url);
  if (!entry.eligible || !entry.url || matchAddress(entry)) return;
  if (Date.now() - entry.at >= POPUP_MS) timeStray(entry, Date.now());
});
function forgetPopup(id) {
  clearTimeout(unclaimed.get(id)?.timer);
  unclaimed.delete(id);
  announced.delete(id);
}
api.tabs.onRemoved.addListener(forgetPopup);
api.tabs.onAttached.addListener(forgetPopup);

// ---------- keeping owned tabs running ----------
// Safari draws nothing in a hidden tab and soon nearly stops its timers, so
// a web app in a background harness tab stalls. An owned tab the harness
// works in gets a tick every 50 ms in each frame, until a minute after the
// last request to it; dialogs.js runs the page's due frame callbacks and
// timers on each tick while the tab is hidden. A tab left open and unused
// stops ticking, so a forgotten tab costs nothing. The ticks come from the
// daemon, whose clock Safari leaves alone: it holds this page's timers to
// four a second.
const AWAKE_MS = 60000;
const awake = new Map(); // tabId -> when its ticks stop
const deadlinePorts = new Set();
const needsTicks = () => awake.size > 0 || deadlinePorts.size > 0;

function keepAwake(tabId) {
  drive(tabId);
  if (api.harness) return;
  ownsTab(tabId).then((owned) => {
    if (!owned) return;
    const waking = !needsTicks();
    awake.set(tabId, Date.now() + AWAKE_MS);
    if (waking) send({ op: "ticks", on: true });
  }, () => {});
}

// Each frame of an owned tab connects a "ticks" port (see takeTicks in
// content.js); the port closes with its page.
const tickPorts = new Map(); // tabId -> Set of ports, one per frame
api.runtime.onConnect.addListener((port) => {
  const id = port.sender && port.sender.tab && port.sender.tab.id;
  if (id === undefined) return;
  if (port.name === "deadline") {
    if (api.harness) return;
    const waking = !needsTicks();
    deadlinePorts.add(port);
    port.onDisconnect.addListener(() => {
      if (deadlinePorts.delete(port) && !needsTicks()) send({ op: "ticks", on: false });
    });
    if (waking) send({ op: "ticks", on: true });
    return;
  }
  if (port.name !== "ticks" || api.harness) return;
  if (!tickPorts.has(id)) tickPorts.set(id, new Set());
  tickPorts.get(id).add(port);
  port.onDisconnect.addListener(() => {
    const ports = tickPorts.get(id);
    ports?.delete(port);
    if (ports?.size === 0) tickPorts.delete(id);
  });
});

function tick() {
  if (api.harness) return;
  const now = Date.now();
  for (const [id, until] of awake) {
    if (until < now) awake.delete(id);
    else for (const port of tickPorts.get(id) || []) port.postMessage(1);
  }
  for (const port of deadlinePorts) port.postMessage(1);
  if (!needsTicks()) send({ op: "ticks", on: false });
}

// Resolves when the tab is ready, or after ms regardless.
function waitReady(tabId, ms) {
  if (ready.get(tabId) === true) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      readyWaiters.get(tabId)?.delete(done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    if (!readyWaiters.has(tabId)) readyWaiters.set(tabId, new Set());
    readyWaiters.get(tabId).add(done);
    // tabs that loaded before this background page started have no entry yet
    if (!ready.has(tabId)) api.tabs.get(tabId).then((t) => { if (t.status === "complete") markReady(tabId); }, done);
  });
}

let memoryPolicy = { enabled: false, sites: [], excludedSites: [] };
let memoryRevision = -1;
let memoryTimer;

async function publicMemorySource(tabId, source, version) {
  if (!source || typeof source.url !== "string" || typeof source.body !== "string" || source.body.length < 40 || source.body.length > 24000) return false;
  if (version !== memoryRevision || memoryPolicy.researchEnabled !== true) return false;
  let url;
  try { url = new URL(source.url); } catch { return false; }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== "https:" || url.username || url.password || url.port || url.search || !host.includes(".") || host.includes(":") ||
      /^(?:\d+\.){3}\d+$/.test(host) || /\.(?:local|localhost|internal|lan|home)$/.test(host) ||
      memoryPolicy.excludedSites.includes(host) ||
      /(?:^|\/)(?:login|signin|sign-in|account|accounts|inbox|messages|settings|billing|checkout|admin|dashboard)(?:\/|$)/i.test(url.pathname)) return false;
  const tab = await api.tabs.get(tabId);
  if (tab.incognito !== false || tab.status !== "complete" || tab.url !== source.url) return false;
  return version === memoryRevision && memoryPolicy.researchEnabled === true && !memoryPolicy.excludedSites.includes(host);
}

async function memoryAllowed(tabId, expectedUrl) {
  if (!memoryPolicy.enabled) return false;
  await Promise.all([drivenRead, adopted, listsChanged]);
  const tab = await api.tabs.get(tabId);
  if (tab.incognito !== false || !tab.active || tab.status !== "complete" || tab.url !== expectedUrl) return false;
  if (drivenTabs.has(tabId) || harnessTabs.has(tabId) || windowLists.agentWindows.includes(tab.windowId) || await ownsTab(tabId)) return false;
  const window = await api.windows.getLastFocused();
  if (!window.focused || window.id !== tab.windowId || window.incognito === true) return false;
  let url;
  try { url = new URL(tab.url); } catch { return false; }
  return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password && memoryPolicy.sites.includes(url.hostname) && !memoryPolicy.excludedSites.includes(url.hostname);
}

function considerMemory(tabId) {
  clearTimeout(memoryTimer);
  if (!memoryPolicy.enabled) return;
  const revision = memoryRevision;
  memoryTimer = setTimeout(async () => {
    try {
      const tab = await api.tabs.get(tabId);
      if (revision === memoryRevision && await memoryAllowed(tabId, tab.url) && revision === memoryRevision) send({ op: "memory", tab: tabId, url: tab.url, revision });
    } catch {
      return;
    }
  }, 1500);
}

async function considerMemoryFront() {
  if (!memoryPolicy.enabled) return;
  try {
    const window = await api.windows.getLastFocused();
    const [tab] = await api.tabs.query({ active: true, windowId: window.id });
    if (tab) considerMemory(tab.id);
  } catch {
    return;
  }
}

api.tabs.onActivated.addListener(({ tabId }) => considerMemory(tabId));
api.tabs.onUpdated.addListener((id, info, tab) => {
  if (tab.active && (info.status === "complete" || info.url)) considerMemory(id);
});
api.windows.onFocusChanged.addListener(() => { void considerMemoryFront(); });

connect();
pingLoop();
