// background.js takes each page request from the daemon to the content
// script in the tab. These tests load it under a fake extension API and a
// fake daemon socket and record every trip a request makes to the page, so
// what a request costs, and the rules for pages that change under it, are
// checked without Safari.

import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { pairNonce, pairingProof } from "../daemon/bridge-pairing.ts";

const SOURCE = `${await Bun.file(new URL("./upgrades.js", import.meta.url)).text()}\n${await Bun.file(new URL("./background.js", import.meta.url)).text()}`;
const START = await Bun.file(new URL("./start.js", import.meta.url)).text();

type Msg = { __safariHarness?: number; id: string; op: string; args?: unknown[]; kept?: unknown; frameToken?: string };
type Reply = { id: string; value?: unknown; error?: string; failure?: unknown; frameToken?: string };
type Answer = { value?: unknown; error?: string; failure?: unknown };
type Sender = { tab: { id: number; windowId: number }; frameId: number };
type Inject = { target: { tabId: number; frameIds?: number[]; allFrames?: boolean }; func?: (...args: unknown[]) => unknown; args?: unknown[]; files?: string[] };
type Cookie = { name: string; value: string; domain: string; path: string; secure: boolean; hostOnly?: boolean; expirationDate?: number; httpOnly?: boolean };

// A fake picture: a PNG's first 24 bytes (signature and IHDR's size, which
// background.js reads without decoding), then the pixels as JSON.
type Raster = { width: number; height: number; pixels: number[] | Uint8Array };
function rasterBytes(image: Raster): Buffer {
  const head = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(head);
  head.writeUInt32BE(13, 8);
  head.write("IHDR", 12, "ascii");
  head.writeUInt32BE(image.width, 16);
  head.writeUInt32BE(image.height, 20);
  return Buffer.concat([head, Buffer.from(JSON.stringify({ ...image, pixels: Array.from(image.pixels) }))]);
}
const rasterOf = (bytes: Buffer): Raster => JSON.parse(bytes.subarray(24).toString());
const rasterData = (image: Raster) => rasterBytes(image).toString("base64");
const readRaster = (data: string): Raster => rasterOf(Buffer.from(data, "base64"));
const rasterImage = (width: number, height: number, pixel: (x: number, y: number) => number): Raster => ({
  width, height, pixels: Array.from({ length: width * height }, (_, i) => pixel(i % width, Math.floor(i / width))),
});

class RasterCanvas {
  readonly pixels: Uint8Array;
  constructor(readonly width: number, readonly height: number) { this.pixels = new Uint8Array(width * height); }
  getContext(_kind: string) {
    return {
      fillStyle: "#000",
      drawImage: (image: Raster, ...args: number[]) => {
        const [sx, sy, sw, sh, dx, dy, dw, dh] = args.length === 2 ? [0, 0, image.width, image.height, args[0], args[1], image.width, image.height] : args;
        for (let y = 0; y < dh; y++) for (let x = 0; x < dw; x++) {
          const targetX = dx + x, targetY = dy + y;
          if (targetX >= 0 && targetY >= 0 && targetX < this.width && targetY < this.height) this.pixels[targetY * this.width + targetX] = image.pixels[Math.floor(sy + y * sh / dh) * image.width + Math.floor(sx + x * sw / dw)];
        }
      },
      fillRect: (left: number, top: number, width: number, height: number) => {
        for (let y = top; y < Math.min(this.height, top + height); y++) this.pixels.fill(0, y * this.width + left, y * this.width + Math.min(this.width, left + width));
      },
    };
  }
  async convertToBlob() { return new Blob([rasterBytes(this)]); }
}

class RasterReader {
  result: string | null = null;
  error: Error | null = null;
  onload = () => {};
  onerror = () => {};
  readAsDataURL(blob: Blob) {
    blob.arrayBuffer().then((bytes) => { this.result = `data:image/png;base64,${Buffer.from(bytes).toString("base64")}`; this.onload(); }, (error: Error) => { this.error = error; this.onerror(); });
  }
}

// Every promise chain the fakes start runs out before an immediate callback.
function settle(): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setImmediate(resolve);
  return promise;
}

// Safari leaves a request unsettled while a dialog holds its page, and when
// its page unloads mid-request.
const never = () => Promise.withResolvers<never>().promise;

class Hook<A extends unknown[]> {
  readonly listeners = new Set<(...args: A) => unknown>();
  addListener(f: (...args: A) => unknown) { this.listeners.add(f); }
  removeListener(f: (...args: A) => unknown) { this.listeners.delete(f); }
  fire(...args: A) { for (const f of [...this.listeners]) f(...args); }
}

// Timers run only when a test moves the clock on, so no request times out by
// accident, and one that should does so at a known time.
class Clock {
  now = 0;
  private seq = 0;
  private readonly timers = new Map<number, { at: number; run: () => void }>();
  setTimeout = (fn: (...args: unknown[]) => void, ms = 0, ...args: unknown[]) => {
    this.timers.set(++this.seq, { at: this.now + Math.max(0, ms), run: () => fn(...args) });
    return this.seq;
  };
  clearTimeout = (id: number) => { this.timers.delete(id); };
  // Runs each timer due within ms, in order, with the work each one starts.
  async advance(ms: number) {
    const end = this.now + ms;
    for (;;) {
      await settle();
      const [due] = [...this.timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at);
      if (!due) break;
      this.timers.delete(due[0]);
      this.now = due[1].at;
      due[1].run();
    }
    this.now = end;
    await settle();
  }
}

// One document in a tab. world is what the extension's injected functions
// see as window there; a world made before this load of the extension keeps
// messaging that reaches no one (live false). ran lists the requests its
// copy of content.js ran, and does answers each; a held document (a dialog
// open on it) answers nothing, a stuck one (a frame stuck loading) runs
// no script, and a slow one (a Safari in a storm) runs each slowMs late.
class Doc {
  readonly world: Record<string, unknown> = {
    document: { querySelectorAll: () => [] },
    __safariHarnessFrame: crypto.randomUUID().replaceAll("-", ""),
    __safariHarnessFrameLink: crypto.randomUUID().replaceAll("-", ""),
    innerWidth: 800, innerHeight: 600,
  };
  readonly listeners: ((m: Msg) => Promise<Reply> | undefined)[] = [];
  readonly ran: string[] = [];
  putPageWrapper?: () => void;
  readonly input = new Hook<[{ isTrusted: boolean }]>();
  readonly change = new Hook<[{ isTrusted: boolean }]>();
  held = false;
  missingClick = false;
  stuck = false;
  slowMs = 0;
  // Safari lets the extension put no script in a blank tab, and says so.
  shut = false;
  unreadable = false;
  // What Safari gives as the tab's title while it shows this document.
  title = "";
  // Safari may carry the report of the copy of content.js put in this
  // document in late; this one comes as the copy runs its first request,
  // the order the 11-11 timings point to.
  late = false;
  does: (op: string, msg: Msg) => unknown = () => ({ url: this.url });
  evaluator?: { Function: unknown; document?: unknown; trustedTypes?: unknown };
  constructor(readonly url: string, readonly live = true) {}
}

// window: the window it is in, 1 unless a test says otherwise; frames: the
// documents of its embedded frames, by frame id.
type Tab = { id: number; doc: Doc; window?: number; frames?: Map<number, Doc>; incognito?: boolean };

// local: the extension's local storage, which a new background page reads;
// unread: a key of it whose first reads (times, 1 unless said) Safari
// leaves unanswered, or refuses.
async function start(local = new Map<string, unknown>(), unread?: { key: string; refused?: boolean; times?: number; wait?: Promise<void>; session?: boolean }, kept = new Map<string, unknown>(), webkit = false) {
  const clock = new Clock();
  const trips: string[] = [];
  const windowReads = { all: 0, last: 0 };
  let inventoryReads = 0;
  const tabs = new Map<number, Tab>();
  // The tab in front of each window, and the window focused last.
  const actives = new Map<number, number>();
  let focused = 1;
  let focusRead: { entered: () => void; wait: Promise<void> } | undefined;
  // Each window's size, once one is set.
  const sizes = new Map<number, { width: number; height: number }>();
  const positions = new Map<number, { left: number; top: number }>();
  let afterResize: ((windowId: number) => void) | undefined;
  // What Safari shows at each address the harness opens a tab on or loads
  // in one; any other address shows a page of its own.
  const pages = new Map<string, Doc>();
  // The headers a server answers a fetch of each address with that serves
  // a file (serveFile); any other fetch reads a data: address.
  const served = new Map<string, Headers>();
  const responses = new Map<string, (init?: RequestInit) => Response>();
  // Every address the extension fetched, in order.
  const fetched: string[] = [];
  const onMessage = new Hook<[unknown, Sender]>();
  const onUpdated = new Hook<[number, { status?: string; url?: string }, { url: string }]>();
  const onActivated = new Hook<[{ tabId: number; windowId: number }]>();
  const onRemoved = new Hook<[number, { windowId: number; isWindowClosing: boolean }?]>();
  const onReplaced = new Hook<[number, number]>();
  const heldCloses = new Set<number>();
  let picture: () => string | Promise<string> = () => `data:image/png;base64,${rasterData(rasterImage(8, 6, () => 9))}`;
  // Safari stops answering windows.getAll (stallWindows), or the extension's
  // local storage (stallStorage), or its first reads of one key (unread),
  // or refuses every write to it (refuseWrites).
  let windowsStalled = false;
  // The size Safari gives a window opened on a page, whatever was asked
  // (openWindowsAt), as on the Agents display on 11-29, while it tells
  // windows.get the size asked (reported) until the window is sized again.
  let openedAt: { width: number; height: number } | undefined;
  const reported = new Map<number, { width: number; height: number }>();
  let storageStalled = false;
  let writesRefused = false;
  let unreadLeft = unread?.times ?? 1;
  // Each read of the extension's local storage, by the keys it asked for.
  const localReads: (string | string[] | null)[] = [];
  const hook = () => new Hook<unknown[]>();
  // Safari's storage areas keep what is put in them: session storage while
  // it runs (a recording lives there between steps), local storage past a
  // reload (the agent windows, and the order he focused windows in).
  const area = (kept: Map<string, unknown>, stalls = false) => ({
    get: async (keys: string | string[] | null) => {
      if (stalls) localReads.push(keys);
      if (stalls && storageStalled) return never();
      if ((unread?.session ? !stalls : stalls) && unread && unreadLeft > 0 && [keys].flat().includes(unread.key)) {
        unreadLeft -= 1;
        if (unread.refused) throw new Error("Safari could not read the extension's storage");
        if (!unread.wait) return never();
        await unread.wait;
      }
      return Object.fromEntries([...kept].filter(([k]) => keys === null || [keys].flat().includes(k)).map(([k, v]) => [k, structuredClone(v)]));
    },
    set: async (items: Record<string, unknown>) => {
      if (stalls && storageStalled) return never();
      if (stalls && writesRefused) throw new Error("Invalid call to browser.storage.local.set(). Disk I/O error.");
      for (const [k, v] of Object.entries(items)) kept.set(k, structuredClone(v));
    },
    remove: async (keys: string | string[]) => { for (const k of [keys].flat()) kept.delete(k); },
  });
  const session = area(kept);
  const storage = area(local, true);
  // Safari's cookie store as its extension API reaches it (WebKit's
  // WebExtensionContextAPICookiesCocoa.mm): getAll's domain takes that
  // domain's cookies and its subdomains', and remove deletes the first
  // cookie of that name the url would carry.
  const jar: Cookie[] = [];
  const tabOf = (id: number) => {
    const tab = tabs.get(id);
    if (!tab) throw new Error(`Tab '${id}' was not found`);
    return tab;
  };
  // A tab as Safari describes it; one is in front of its window only once a
  // test puts it there (focus).
  const row = (tab: Tab) => ({ id: tab.id, windowId: tab.window ?? 1, url: tab.doc.url, title: tab.doc.title, status: "complete", active: actives.get(tab.window ?? 1) === tab.id, incognito: tab.incognito ?? false });

  // What content.js does as it starts: take the page's claim unless another
  // copy holds it, answer through __safariHarnessRun, and, where its world's
  // messaging reaches this load, answer messages and report in.
  function copyIn(tab: Tab, doc: Doc, report = true, frameId = 0) {
    const w = doc.world;
    if (w.__safariHarnessInjected) return;
    const claim = {};
    w.__safariHarnessInjected = claim;
    const reportIn = () => onMessage.fire({ __safariHarnessReady: 1, token: doc.world.__safariHarnessFrame }, { tab: { id: tab.id, windowId: tab.window ?? 1 }, frameId });
    let unsaid = report && doc.live && doc.late;
    const answer = async (m: Msg): Promise<Reply> => {
      if (m.op === "ping") return { id: m.id, value: true };
      if (m.frameToken && m.frameToken !== w.__safariHarnessFrame) return { id: m.id };
      doc.ran.push(m.op);
      if (unsaid) {
        unsaid = false;
        reportIn();
      }
      // content.js sends a failure it reports as { error } as an error,
      // with the failure a refusal before any event carries
      const value = await doc.does(m.op, m);
      return value && typeof value === "object" && "error" in value && typeof value.error === "string" ? { id: m.id, error: value.error, ...("failure" in value ? { failure: value.failure } : {}) } : { id: m.id, value, ...(m.frameToken && { frameToken: m.frameToken }) };
    };
    w.__safariHarnessRun = (m: Msg) => (w.__safariHarnessInjected === claim ? answer(m) : null);
    if (!doc.live) return;
    doc.listeners.push((m) => (m.__safariHarness === 1 && w.__safariHarnessInjected === claim ? answer(m) : undefined));
    if (report && !doc.late) reportIn();
  }

  // The tab loads doc; Safari skips putting the script in some pages.
  function load(tab: Tab, doc: Doc, script = true) {
    onUpdated.fire(tab.id, { status: "loading", url: doc.url }, { url: doc.url });
    tab.doc = doc;
    if (script) copyIn(tab, doc);
    onUpdated.fire(tab.id, { status: "complete" }, row(tab));
  }

  // start.js as Safari's manifest runs it in doc, the document in tab's
  // frame frameId. Safari runs it again in each open page as the extension
  // reloads (11-11), and its messaging reaches this load either way.
  // Answers what background.js answered its report, if it reported.
  function startIn(tab: Tab, doc: Doc, frameId = 0): Promise<unknown> {
    let reply: unknown;
    const sendMessage = (m: unknown) => {
      const sender = { tab: { id: tab.id, windowId: tab.window ?? 1 }, frameId };
      [reply] = [...onMessage.listeners].map((f) => f(m, sender)).filter((r) => r !== undefined);
      return Promise.resolve(reply);
    };
    const page = { addEventListener: () => {}, dispatchEvent: () => true };
    new Function("window", "browser", "document", "addEventListener", START)(doc.world, { runtime: { sendMessage } }, page,
      (type: string, listener: (event: { isTrusted: boolean }) => void, options?: { signal?: AbortSignal }) => {
        const event = type === "input" ? doc.input : type === "change" ? doc.change : null;
        if (!event) return;
        event.addListener(listener);
        options?.signal?.addEventListener("abort", () => event.removeListener(listener), { once: true });
      });
    return Promise.resolve(reply);
  }

  // When background.js asked Safari to reload the extension, by the clock.
  const reloadsAsked: number[] = [];
  const browser = {
    harness: webkit ? { async tabInventory() {
      inventoryReads++;
      const rows = [...tabs.values()].map((tab) => ({ id: tab.id, windowId: tab.window ?? 1, url: tab.doc.url, title: "", active: actives.get(tab.window ?? 1) === tab.id }));
      return { tabs: rows, windows: [...new Set(rows.map((tab) => tab.windowId))], last: focused };
    }, async show(tab: number) { return { shown: true, tab }; } } : undefined,
    runtime: { onMessage, onInstalled: hook(), onStartup: hook(), onConnect: hook(), reload: () => { reloadsAsked.push(clock.now); } },
    alarms: { onAlarm: hook(), create: () => {}, clear: async () => true },
    tabs: {
      onUpdated,
      onActivated,
      onRemoved,
      onCreated: hook(),
      onAttached: hook(),
      onReplaced,
      get: async (id: number) => {
        if (!tabs.has(id)) throw new Error(`No tab with id: ${id}.`);
        return row(tabOf(id));
      },
      // what Safari finds for a filter on active and windowId
      query: async (q: { active?: boolean; windowId?: number } = {}) => [...tabs.values()].map(row).filter((t) => t.active === (q.active ?? t.active) && t.windowId === (q.windowId ?? t.windowId)),
      // A tab the harness opens. Safari may tell of a tab before the call
      // that made it answers; here it always does, makeMs on.
      create: async ({ url, windowId = 1 }: { url: string; windowId?: number }) => {
        await made();
        // Safari may put a tab made in one window into the window focused
        // last (work Mac, 11-18).
        const window = misplace ? focused : windowId;
        misplace = false;
        const tab = { id: nextTab++, doc: pages.get(url) ?? new Doc(url), window };
        tabs.set(tab.id, tab);
        browser.tabs.onCreated.fire({ id: tab.id, windowId: window });
        if (!tab.doc.shut) copyIn(tab, tab.doc);
        const early = heldStart;
        if (early) {
          heldStart = undefined;
          early.entered({ report: startIn(tab, tab.doc) });
          await early.wait;
        }
        return row(tab);
      },
      // goto: Safari loads the address in the tab.
      update: async (id: number, { url, active }: { url?: string; active?: boolean }) => {
        const tab = tabOf(id);
        if (url !== undefined) load(tab, pages.get(url) ?? new Doc(url));
        if (active && actives.get(tab.window ?? 1) !== id) {
          actives.set(tab.window ?? 1, id);
          onActivated.fire({ tabId: id, windowId: tab.window ?? 1 });
        }
        return row(tab);
      },
      // A tab goes to the end of another window, in front of none.
      move: async (id: number, { windowId }: { windowId: number }) => {
        const tab = tabOf(id);
        const oldWindow = tab.window ?? 1;
        if (actives.get(tab.window ?? 1) === id) actives.delete(tab.window ?? 1);
        tab.window = windowId;
        if (windowId !== oldWindow) browser.tabs.onAttached.fire(id, { newWindowId: windowId });
        return row(tab);
      },
      remove: async (id: number) => {
        if (heldCloses.has(id)) return never();
        tabs.delete(tabOf(id).id);
        onRemoved.fire(id);
      },
      // A message no copy took settles undefined; one to a held page, never.
      sendMessage: (id: number, m: Msg, { frameId = 0 }: { frameId?: number } = {}) => {
        const tab = tabOf(id);
        const doc = frameId === 0 ? tab.doc : tab.frames?.get(frameId);
        trips.push(frameId === 0 ? `message ${m.op}` : `message ${m.op} to frame ${frameId}`);
        if (!doc) return Promise.resolve(undefined);
        if (doc.held) return never();
        if (doc.missingClick && m.op === "click") {
          doc.missingClick = false;
          return Promise.reject(new Error("Could not establish connection. Receiving end does not exist."));
        }
        for (const listener of doc.listeners) {
          const reply = listener(m);
          if (reply) return reply;
        }
        return Promise.resolve(undefined);
      },
      // The picture of what the tab's window shows.
      captureVisibleTab: async () => {
        trips.push("capture");
        return picture();
      },
    },
    scripting: {
      // In frame 0 unless the target names frames; allFrames, in each frame
      // the extension may enter.
      executeScript: async ({ target, func, args = [], files }: Inject) => {
        const refused = "Invalid call to scripting.executeScript(). This extension does not have access to this tab.";
        const tab = tabOf(target.tabId);
        if (tab.doc.shut && tab.doc.url === "about:blank") trips.push("script on about:blank");
        if (tab.doc.shut) throw new Error(refused);
        const frameOf = (frameId: number) => (frameId === 0 ? tab.doc : tab.frames?.get(frameId));
        const frameIds = target.allFrames ? [0, ...(tab.frames?.keys() ?? [])] : (target.frameIds ?? [0]);
        const results: { frameId: number; result: unknown }[] = [];
        for (const frameId of frameIds) {
          const doc = frameOf(frameId);
          if (!doc || (doc.shut && target.allFrames)) continue;
          if (doc.shut) throw new Error(refused);
          if (doc.stuck) return never();
          if (doc.slowMs > 0) {
            const { promise, resolve } = Promise.withResolvers<void>();
            clock.setTimeout(resolve, doc.slowMs);
            await promise;
          }
          if (files) {
            if (files.includes("dialogs.js")) doc.putPageWrapper?.();
            copyIn(tab, doc, true, frameId);
            results.push({ frameId, result: null });
            continue;
          }
          const m = args[1] as Msg | undefined;
          if (m?.__safariHarness === 1) {
            trips.push(`script ${m.op}`);
            if (doc.held) return never();
          }
          doc.world.length = frameId === 0 ? (tab.frames?.size ?? 0) : 0;
          const result = doc.unreadable ? undefined : await new Function("window", "location", "innerWidth", "innerHeight", "Function", "document", "trustedTypes", `return (${func})`)(
            doc.world, new URL(doc.url), doc.world.innerWidth, doc.world.innerHeight, doc.evaluator?.Function ?? Function, doc.evaluator?.document, doc.evaluator?.trustedTypes,
          )(...args);
          // Safari may fail a script whose document went away while it ran.
          if (frameOf(frameId) !== doc) throw new Error("the frame's document went away");
          results.push({ frameId, result: result ?? null });
        }
        return results;
      },
    },
    storage: { local: storage, session },
    cookies: {
      getAll: async ({ domain }: { domain: string }) => jar.filter((c) => c.domain === domain || c.domain.endsWith(`.${domain}`)).map((c) => ({ ...c })),
      set: async ({ domain, url, name, value = "", path, secure = false, expirationDate }: { domain?: string; url: string; name: string; value?: string; path: string; secure?: boolean; expirationDate?: number }) => {
        const at = domain ?? new URL(url).hostname;
        const i = jar.findIndex(c => c.domain === at && c.name === name && c.path === path);
        if (expirationDate !== undefined && expirationDate <= 1) return i < 0 ? null : jar.splice(i, 1)[0];
        const stored = { name, value, path, secure, domain: at, hostOnly: domain === undefined, expirationDate };
        if (i < 0) jar.push(stored);
        else jar[i] = stored;
        return { ...stored };
      },
    },
    windows: {
      onFocusChanged: hook(),
      onCreated: hook(),
      onRemoved: hook(),
      WINDOW_ID_NONE: -1,
      // A window the harness opens on a page, told of as tabs.create's is,
      // or one a tab moves out to.
      create: async ({ url, tabId, width, height }: { url?: string; tabId?: number; width?: number; height?: number }) => {
        await made();
        if (tabId !== undefined) {
          const moved = tabOf(tabId);
          moved.window = nextWindow++;
          if (width !== undefined && height !== undefined) sizes.set(moved.window, { width, height });
          return { id: moved.window, tabs: [row(moved)] };
        }
        const tab = { id: nextTab++, doc: new Doc(url ?? ""), window: nextWindow++ };
        tabs.set(tab.id, tab);
        if (openedAt) sizes.set(tab.window, { ...openedAt });
        else if (width !== undefined && height !== undefined) sizes.set(tab.window, { width, height });
        if (openedAt && width !== undefined && height !== undefined) reported.set(tab.window, { width, height });
        browser.tabs.onCreated.fire({ id: tab.id, windowId: tab.window });
        copyIn(tab, tab.doc);
        return { id: tab.window, tabs: [row(tab)] };
      },
      update: async (id: number, { width, height, focused: focus, left, top }: { width?: number; height?: number; focused?: boolean; left?: number; top?: number } = {}) => {
        if (width !== undefined && height !== undefined) {
          sizes.set(id, { width, height });
          const changed = afterResize;
          afterResize = undefined;
          changed?.(id);
        }
        if (left !== undefined && top !== undefined) positions.set(id, { left, top });
        reported.delete(id);
        if (focus && focused !== id) {
          focused = id;
          browser.windows.onFocusChanged.fire(id);
        }
        return { id, ...sizes.get(id), ...positions.get(id), state: "normal" };
      },
      get: async (id: number) => ({ id, focused: id === focused, ...(reported.get(id) ?? sizes.get(id)), ...positions.get(id), state: "normal" }),
      getAll: async () => {
        windowReads.all++;
        return windowsStalled ? never() : [...new Set([...tabs.values()].map((t) => t.window ?? 1))].map((id) => ({ id, ...sizes.get(id) }));
      },
      getLastFocused: async () => {
        windowReads.last++;
        const held = focusRead;
        focusRead = undefined;
        if (held) { held.entered(); await held.wait; }
        return { id: focused, focused: focused >= 0 };
      },
    },
  };

  let seq = 0;
  const waiting = new Map<string, (answer: Answer) => void>();
  // What background.js tells the daemon unasked.
  const told: { op: string; [key: string]: unknown }[] = [];
  const sockets: Socket[] = [];
  const fixtureKey = randomBytes(32);
  let heartbeat: (() => void) | undefined;
  class Socket {
    static CONNECTING = 0;
    static OPEN = 1;
    readyState = Socket.CONNECTING;
    onopen = () => {};
    onmessage = (_ev: { data: string }) => {};
    onclose = (_ev: { code: number }) => {};
    private readonly accepted = Promise.withResolvers<void>();
    private readonly clientNonce: string;
    private readonly serverNonce = pairNonce();
    constructor(url: string) {
      this.clientNonce = new URL(url).searchParams.get("pair") ?? "";
      sockets.push(this);
      void this.accepted.promise.catch(() => {});
    }
    async accept() {
      this.readyState = Socket.OPEN;
      this.onopen();
      this.onmessage({ data: JSON.stringify({
        op: "pair", nonce: this.serverNonce,
        proof: pairingProof(fixtureKey, "daemon", "webkit", this.clientNonce, this.serverNonce),
      }) });
      await this.accepted.promise;
    }
    send(data: string) {
      const m = JSON.parse(data) as { id?: string; op: string; proof?: string; value?: unknown; error?: string; failure?: unknown };
      if (m.op === "pair") {
        if (m.proof !== pairingProof(fixtureKey, "browser", "webkit", this.clientNonce, this.serverNonce)) {
          this.accepted.reject(new Error("background did not prove the installed key"));
          return;
        }
        this.onmessage({ data: JSON.stringify({ op: "paired" }) });
        this.accepted.resolve();
      } else if (m.id !== undefined) waiting.get(m.id)?.({ value: m.value, error: m.error, ...(m.failure === undefined ? {} : { failure: m.failure }) });
      else told.push(m);
    }
    close(code = 1006) {
      this.readyState = 3;
      this.onclose({ code });
      this.accepted.reject(new Error(`background refused the fixture connection (${code})`));
    }
  }

  new Function("browser", "WebSocket", "setTimeout", "clearTimeout", "setInterval", "Date", "console", "OffscreenCanvas", "FileReader", "fetch", "createImageBitmap", "getBridgeKey", SOURCE)(
    browser, Socket, clock.setTimeout, clock.clearTimeout, (beat: () => void) => { heartbeat = beat; return 0; }, class extends Date { constructor(value = clock.now) { super(value); } static now() { return clock.now; } }, { log: () => {} },
    RasterCanvas, RasterReader, async (url: string, init?: RequestInit) => {
      fetched.push(url);
      const response = responses.get(url);
      if (response) return response(init);
      return served.has(url) ? { ok: true, url, headers: served.get(url) } : { blob: async () => new Blob([Buffer.from(url.split(",")[1], "base64")]) };
    },
    async (blob: Blob) => ({ ...rasterOf(Buffer.from(await blob.arrayBuffer())), close() {} }),
    () => fixtureKey,
  );
  await settle();
  let open = sockets[0];
  if (!open) throw new Error("background.js opened no socket to the daemon");
  await open.accept();

  let nextTab = 10;
  let nextWindow = 100;
  // How long Safari takes to make a tab or window the harness asks for.
  let makeMs = 0;
  const made = () => new Promise<void>((resolve) => (makeMs ? clock.setTimeout(resolve, makeMs) : resolve()));
  // Whether Safari puts the next tab made elsewhere than asked.
  let misplace = false;
  let heldStart: { entered: (value: { report: Promise<unknown> }) => void; wait: Promise<void> } | undefined;
  // A request as the daemon sends it (bridge.request).
  const request = (op: string, args: unknown[]): Promise<Answer> => {
    const id = `d${++seq}`;
    const answer = Promise.withResolvers<Answer>();
    waiting.set(id, answer.resolve);
    open.onmessage({ data: JSON.stringify({ id, op, args }) });
    return answer.promise;
  };
  return {
    clock,
    trips,
    windowReads,
    inventoryReads: () => inventoryReads,
    nextResize(callback: (windowId: number) => void) { afterResize = callback; },
    told,
    localReads,
    jar,
    fetched,
    sockets,
    beat() { heartbeat?.(); },
    async message(tab: Tab, frameId: number, packet: unknown) {
      const sender = { tab: { id: tab.id, windowId: tab.window ?? 1 }, frameId };
      for (const listener of onMessage.listeners) {
        const result = listener(packet, sender);
        if (result !== undefined) return await result;
      }
    },
    tickPort(tab: Tab, name: "ticks" | "deadline") {
      const received: number[] = [];
      const onDisconnect = hook();
      browser.runtime.onConnect.fire({ name, sender: { tab }, onDisconnect, postMessage: (value: number) => received.push(value) });
      return { received, close() { onDisconnect.fire(); } };
    },
    pulse() { open.onmessage({ data: JSON.stringify({ op: "tick" }) }); },
    // Safari takes ms to make each tab or window the harness asks for.
    slowMakes(ms: number) {
      makeMs = ms;
    },
    holdStartDuringOpen() {
      const entered = Promise.withResolvers<{ report: Promise<unknown> }>();
      const release = Promise.withResolvers<void>();
      heldStart = { entered: entered.resolve, wait: release.promise };
      return { entered: entered.promise, release: release.resolve };
    },
    // Safari puts the next tab the harness makes in the window focused last.
    misplaceNext() {
      misplace = true;
    },
    // A window the harness made for an agent (windows.open), by its id.
    async agentWindow(): Promise<number> {
      const { value, error } = await request("windows.open", ["http://127.0.0.1:37334/space?id=1&name=agent", { width: 1001, height: 777 }]);
      if (!value || typeof value !== "object" || !("windowId" in value) || typeof value.windowId !== "number") throw new Error(`windows.open made no window: ${error}`);
      return value.windowId;
    },
    // A tab showing a page whose script reported in to this background page,
    // or, reported false, to an earlier run of it (Safari stops an idle one).
    open(url: string, reported = true, window = 1): Tab {
      const tab = { id: nextTab++, doc: new Doc(url), window };
      tabs.set(tab.id, tab);
      copyIn(tab, tab.doc, reported);
      return tab;
    },
    // A tab whose page was open since before the extension reloaded:
    // start.js ran in it then, as in every page, and in a tab agents worked
    // in (copy) so did content.js, whose copy holds the claim and answers no
    // one. was is the id Safari gave the tab before the reload, which its
    // page keeps from when it reported in.
    openFromBefore(url: string, was?: number, copy = true): Tab {
      const tab = { id: nextTab++, doc: new Doc(url, false) };
      tab.doc.world.__safariHarnessStart = true;
      if (copy) tab.doc.world.__safariHarnessInjected = {};
      if (was !== undefined) Object.assign(tab.doc.world, { __safariHarnessTab: was, __safariHarnessWindow: 1 });
      tabs.set(tab.id, tab);
      return tab;
    },
    // The tab loads doc; Safari skips putting the script in some pages.
    navigate: load,
    // Safari shows doc at its address when the harness opens or loads it.
    serve(doc: Doc) {
      pages.set(doc.url, doc);
    },
    // url serves a file with these headers: Safari downloads it, or shows
    // it as no page, and the tab opened on it keeps no address or script.
    serveFile(url: string, headers: Record<string, string>) {
      const blank = new Doc("");
      blank.shut = true;
      pages.set(url, blank);
      served.set(url, new Headers(headers));
      return blank;
    },
    respond(url: string, response: (init?: RequestInit) => Response) { responses.set(url, response); },
    // The tab that shows doc.
    showing(doc: Doc): Tab {
      const tab = [...tabs.values()].find((t) => t.doc === doc);
      if (!tab) throw new Error(`no tab shows ${doc.url}`);
      return tab;
    },
    // Safari also reports URL changes within one document, and may repeat
    // a URL or load-complete update without a new visit.
    update(tab: Tab, info: { status?: string; url?: string }) {
      onUpdated.fire(tab.id, info, row(tab));
    },
    move(tab: Tab, windowId: number) {
      return browser.tabs.move(tab.id, { windowId });
    },
    // The page changes, and Safari puts start.js in it, which reports in,
    // before the tab's new load is seen; in a tab agents work in,
    // background.js puts content.js in then.
    swap(tab: Tab, doc: Doc) {
      tab.doc = doc;
      startIn(tab, doc);
    },
    replace(tab: Tab, next: Tab) {
      tabs.delete(tab.id);
      if (actives.get(tab.window ?? 1) === tab.id) actives.set(tab.window ?? 1, next.id);
      onReplaced.fire(next.id, tab.id);
    },
    // A page request as the daemon sends it (bridge.tab).
    ask(tab: Tab, op: string, args: unknown[] = []): Promise<Answer> {
      return request("relay", [tab.id, op, args, 30000, 0]);
    },
    request,
    captureWith(next: () => string | Promise<string>) { picture = next; },
    active(window = 1) { return actives.get(window); },
    tabListenerCounts() { return { updated: onUpdated.listeners.size, activated: onActivated.listeners.size }; },
    // Safari makes a tab: one a page opened, or one of its own making, with
    // its opener when Safari says it; its page reports in.
    // A blank one loads nothing and takes no script; Safari's Start Page is
    // one at a favorites: address.
    create(opener?: Tab, blank = false, window = 1, url?: string): Tab {
      const tab = { id: nextTab++, doc: new Doc(url ?? (blank ? "" : "https://example.com/popup")), window };
      tab.doc.shut = blank;
      tabs.set(tab.id, tab);
      browser.tabs.onCreated.fire({ id: tab.id, windowId: window, url, ...(opener ? { openerTabId: opener.id } : {}) });
      if (!blank) copyIn(tab, tab.doc);
      return tab;
    },
    popupWindow(url: string): Tab {
      const window = nextWindow++;
      browser.windows.onCreated.fire({ id: window });
      return this.create(undefined, false, window, url);
    },
    // The page in tab says a tab it opens is coming (content.js).
    announce(tab: Tab, url?: string) {
      onMessage.fire({ __safariHarnessPopup: 1, url }, { tab: { id: tab.id, windowId: tab.window ?? 1 }, frameId: 0 });
    },
    // A tab the harness opened, whose dialogs and popups are its own.
    own(tab: Tab) {
      return session.set({ [`dialogs:${tab.id}`]: { accept: false, text: null } });
    },
    holdClose(tab: Tab) { heldCloses.add(tab.id); },
    // He closes tab, or its window, which takes the tab with it.
    close(tab: Tab, withWindow = false) {
      tabs.delete(tab.id);
      onRemoved.fire(tab.id, { windowId: tab.window ?? 1, isWindowClosing: withWindow });
      if (withWindow) browser.windows.onRemoved.fire(tab.window ?? 1);
    },
    stallWindows() { windowsStalled = true; },
    openWindowsAt(width: number, height: number) { openedAt = { width, height }; },
    holdFocusRead() {
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      focusRead = { entered: entered.resolve, wait: release.promise };
      return { entered: entered.promise, release: release.resolve };
    },
    stallStorage() { storageStalled = true; },
    refuseWrites() { writesRefused = true; },
    // An embedded frame in tab's page, as frameId, showing url; its script
    // reports in.
    frame(tab: Tab, frameId: number, url: string): Doc {
      const doc = new Doc(url);
      (tab.frames ??= new Map()).set(frameId, doc);
      copyIn(tab, doc, true, frameId);
      return doc;
    },
    removeFrame(tab: Tab, frameId: number) { tab.frames?.delete(frameId); },
    waitState(tab: Tab, frameId: number, monitor: { wait: string; token: string }, id: string, sample: unknown, initial = false) {
      onMessage.fire({ __safariHarnessWaitState: 1, ...monitor, id, sample, initial }, { tab: { id: tab.id, windowId: tab.window ?? 1 }, frameId });
    },
    // A tab whose page holds no script yet.
    bare(url: string): Tab {
      const tab = { id: nextTab++, doc: new Doc(url) };
      tabs.set(tab.id, tab);
      return tab;
    },
    // doc, shown in tab's top page or its embedded frame frameId, holds
    // start.js alone, as Safari's manifest leaves a page, and reports in.
    // Answers what background.js answered it.
    report(tab: Tab, doc: Doc, frameId = 0): Promise<unknown> {
      if (frameId === 0) tab.doc = doc;
      else (tab.frames ??= new Map()).set(frameId, doc);
      return startIn(tab, doc, frameId);
    },
    // He sizes window.
    size(window: number, width: number, height: number) {
      sizes.set(window, { width, height });
    },
    sizeOf: (window: number) => sizes.get(window),
    // He brings tab's window to the front, tab showing in it.
    focus(tab: Tab) {
      const window = tab.window ?? 1;
      if (actives.get(window) !== tab.id) {
        actives.set(window, tab.id);
        onActivated.fire({ tabId: tab.id, windowId: window });
      }
      focused = window;
      browser.windows.onFocusChanged.fire(window);
    },
    unfocus() {
      focused = -1;
      browser.windows.onFocusChanged.fire(-1);
    },
    disconnect() {
      open.readyState = 3;
      open.onclose({ code: 1006 });
    },
    // The daemon goes away, and comes back.
    drop() { open.readyState = 3; },
    async reconnect() {
      browser.alarms.onAlarm.fire({ name: "sh-keepalive" });
      await settle();
      const next = sockets.at(-1);
      if (!next || next === open) throw new Error("background.js did not reopen the socket");
      open = next;
      await open.accept();
    },
    // The keepalive alarm wakes the extension, which connects unless it is.
    wake() { browser.alarms.onAlarm.fire({ name: "sh-keepalive" }); },
    // Safari loads the extension again (a deploy), its tabs still open,
    // empties session storage, and runs start.js again in each page, whose
    // report background.js answers before it reads the pages' ids (11-11);
    // the background page's variables stay here.
    async reloaded() {
      kept.clear();
      for (const tab of tabs.values()) for (const [frameId, doc] of [[0, tab.doc] as const, ...(tab.frames ?? [])]) if (!doc.shut) startIn(tab, doc, frameId);
      await settle();
      browser.runtime.onInstalled.fire();
    },
    reloadsAsked,
  };
}

test("only the borrowed deadlines that are still open receive daemon clock pulses", async () => {
  const b = await start();
  const tab = b.bare("https://fixture.invalid/borrowed");
  const ownedTicks = b.tickPort(tab, "ticks");
  const first = b.tickPort(tab, "deadline");
  const second = b.tickPort(tab, "deadline");
  const subscriptions = () => b.told.filter((m) => m.op === "ticks").map((m) => m.on);
  expect(subscriptions()).toEqual([true]);
  b.pulse();
  first.close();
  b.pulse();
  expect([ownedTicks.received, first.received, second.received]).toEqual([[], [1], [1, 1]]);
  expect(subscriptions()).toEqual([true]);
  second.close();
  expect(subscriptions()).toEqual([true, false]);
});

test("WebKit needs neither owned-tab nor borrowed-deadline clock pulses from Safari", async () => {
  const b = await start(undefined, undefined, undefined, true);
  const tab = b.open("https://fixture.invalid/quiet");
  await b.own(tab);
  const ticks = b.tickPort(tab, "ticks");
  expect((await b.ask(tab, "tabInfo")).value).toEqual({ url: tab.doc.url });
  b.pulse();
  expect(ticks.received).toEqual([]);
  expect(b.told.filter((event) => event.op === "ticks" && event.on)).toEqual([]);
  const deadline = b.tickPort(tab, "deadline");
  b.pulse();
  deadline.close();
  expect(deadline.received).toEqual([]);
  expect(ticks.received).toEqual([]);
  expect(b.told.filter((event) => event.op === "ticks")).toEqual([]);
});

test("WebKit records focus in the host session, not in the durable extension store", async () => {
  const local = new Map<string, unknown>([["focusOrder", [90]]]);
  const session = new Map<string, unknown>();
  const b = await start(local, undefined, session, true);
  b.focus(b.open("https://fixture.invalid/", true, 5));
  await b.clock.advance(0);
  expect(session.get("focusOrder")).toEqual([5]);
  expect(local.get("focusOrder")).toEqual([90]);
});

test("overlapping actions in one tab are refused before delivery; a later action can run", async () => {
  const b = await start();
  const tab = b.open("https://fixture.invalid/");
  const entered = Promise.withResolvers<void>();
  const first = Promise.withResolvers<{ ok: boolean }>();
  let clicks = 0;
  tab.doc.does = (op) => {
    if (op !== "click") return { url: tab.doc.url };
    if (++clicks > 1) return { ok: true };
    entered.resolve();
    return first.promise;
  };
  const pending = b.ask(tab, "click", ["first"]);
  await entered.promise;
  expect((await b.ask(tab, "click", ["second"])).failure).toEqual({ code: "unavailable", effect: "none" });
  first.resolve({ ok: true });
  expect((await pending).value).toEqual({ ok: true });
  expect((await b.ask(tab, "click", ["third"])).value).toEqual({ ok: true });
  expect(clicks).toBe(2);
});

test("a refused browser waits its full retry interval and abandons a stuck connection", async () => {
  const b = await start();
  b.sockets[0]!.close(4003);
  b.beat();
  b.wake();
  await settle();
  expect(b.sockets).toHaveLength(1);
  await b.clock.advance(10_000);
  expect(b.sockets).toHaveLength(2);
  await b.clock.advance(10_000);
  expect(b.sockets[1]!.readyState).toBe(3);
  await b.clock.advance(500);
  expect(b.sockets).toHaveLength(3);
});

test("only a daemon that negotiated heartbeats has to answer them", async () => {
  const b = await start();
  const open = b.sockets[0]!;
  b.beat();
  b.beat();
  expect(open.readyState).toBe(1);
  open.onmessage({ data: JSON.stringify({ op: "limit", bytes: 1024, pong: true }) });
  b.beat();
  open.onmessage({ data: JSON.stringify({ op: "pong" }) });
  b.beat();
  expect(open.readyState).toBe(1);
  b.beat();
  expect(open.readyState).toBe(3);
});

test("a page that answered once takes each next request in one trip", async () => {
  const b = await start();
  const tab = b.open("https://example.com/", false);
  await b.ask(tab, "tabInfo");
  b.trips.length = 0;
  expect((await b.ask(tab, "tabInfo")).value).toEqual({ url: "https://example.com/" });
  expect(b.trips).toEqual(["message tabInfo"]);
});

test("a click that lost its reply after reaching the page is never replayed", async () => {
  const b = await start();
  const tab = b.open("https://example.com/");
  await b.ask(tab, "tabInfo");
  let clicks = 0;
  tab.doc.does = () => {
    if (++clicks === 1) throw new Error("The message port closed before a response was received.");
    return { ok: true };
  };
  expect((await b.ask(tab, "click", ["1"])).error).toContain("message port closed");
  expect(clicks).toBe(1);
});

test("a click can be sent once after a missing receiver confirms nothing took it", async () => {
  const b = await start();
  const tab = b.open("https://example.com/");
  await b.ask(tab, "tabInfo");
  tab.doc.missingClick = true;
  tab.doc.does = () => ({ ok: true });
  expect((await b.ask(tab, "click", ["1"])).value).toMatchObject({ ok: true });
  expect(tab.doc.ran.filter((op) => op === "click")).toEqual(["click"]);
});

// A tab closed before an action was asked reached no page: the answer says
// nothing ran, as a read's does (MineSessionC-6).
test("an action asked of a tab already closed is answered as never sent", async () => {
  const b = await start();
  const tab = b.open("https://example.com/", false);
  b.close(tab);
  const answer = await b.ask(tab, "click", ["1"]);
  expect(answer.error).toStartWith("that tab is gone");
  expect(answer.failure).toMatchObject({ code: "stale_view", effect: "none" });
});

test("a new page that reported in takes its first request in one trip", async () => {
  const b = await start();
  const tab = b.open("https://example.com/");
  await b.ask(tab, "tabInfo");
  b.navigate(tab, new Doc("https://example.org/"));
  b.trips.length = 0;
  expect((await b.ask(tab, "tabInfo")).value).toEqual({ url: "https://example.org/" });
  expect(b.trips).toEqual(["message tabInfo"]);
});

// 11-29: Ladybird blocked the popup an agent's click opened (claude.ai's
// "Continue with Google"); its bridge delivers a message marked as a gesture
// as a user's. A read, or an eval, is no gesture.
test("a click or a key goes to the page marked as a gesture, and a read or an eval does not", async () => {
  const b = await start();
  const tab = b.open("https://example.com/");
  const marks: Record<string, unknown> = {};
  const does = tab.doc.does;
  tab.doc.does = (op, msg) => {
    marks[op] = msg.act;
    return op === "click" || op === "press" || op === "eval" ? { ok: true } : does(op, msg);
  };
  await b.ask(tab, "tabInfo");
  await b.ask(tab, "eval", ["document.title"]);
  await b.ask(tab, "click", ["1"]);
  await b.ask(tab, "press", ["1", "Enter"]);
  expect(marks).toEqual({ tabInfo: undefined, eval: undefined, click: true, press: true });
});

test("after a new load, a page Safari put no script in still answers its first request", async () => {
  const b = await start();
  const tab = b.open("https://example.com/");
  await b.ask(tab, "tabInfo");
  b.navigate(tab, new Doc("https://example.org/"), false);
  expect((await b.ask(tab, "tabInfo")).value).toEqual({ url: "https://example.org/" });
});

// Safari's manifest puts start.js, not content.js, in every frame of every
// page (11-11): content.js costs each frame 0.4 MB, and goes only into
// tabs agents work in.
test("a page in a tab no agent works in gets no content.js, and a request puts a copy in each frame that reported in", async () => {
  const b = await start();
  const tab = b.bare("https://example.com/");
  expect(await b.report(tab, tab.doc)).toEqual({ content: false, dialogs: null, tab: tab.id, window: 1 });
  const ad = new Doc("https://ads.example.net/slot");
  expect(await b.report(tab, ad, 5)).toEqual({ content: false, dialogs: null, tab: tab.id, window: 1 });
  // Safari's manifest leaves an about:blank frame out; its parent reads it.
  const blank = new Doc("about:blank");
  tab.frames?.set(6, blank);
  await b.clock.advance(1000);
  expect([tab.doc, ad].map((d) => d.world.__safariHarnessInjected)).toEqual([undefined, undefined]);

  expect((await b.ask(tab, "tabInfo")).value).toEqual({ url: "https://example.com/" });
  expect(tab.doc.ran).toEqual(["tabInfo"]);
  expect(ad.world.__safariHarnessInjected).toBeDefined();
  expect(blank.world.__safariHarnessInjected).toBeUndefined();
  expect(b.told.filter((m) => m.op === "note")).toEqual([]);
});

test("a new page in a tab agents work in, or one the harness owns, gets content.js as it reports in, and takes its first request in one trip", async () => {
  const b = await start();
  const driven = b.bare("https://example.com/");
  await b.report(driven, driven.doc);
  await b.ask(driven, "tabInfo");
  const next = new Doc("https://example.org/");
  b.navigate(driven, next, false);
  expect(await b.report(driven, next)).toMatchObject({ content: true });
  const owned = b.bare("https://example.net/");
  await b.own(owned);
  expect(await b.report(owned, owned.doc)).toMatchObject({ content: true, dialogs: { accept: false, text: null } });
  await settle();
  expect([next, owned.doc].map((d) => d.world.__safariHarnessInjected)).toEqual([expect.any(Object), expect.any(Object)]);

  b.trips.length = 0;
  expect((await b.ask(driven, "tabInfo")).value).toEqual({ url: "https://example.org/" });
  expect(b.trips).toEqual(["message tabInfo"]);
});

test("a new harness tab reporting before Safari returns its ID keeps the early network log", async () => {
  const b = await start();
  const window = await b.agentWindow();
  const gate = b.holdStartDuringOpen();
  const opening = b.request("tabs.open", ["https://fixture.invalid/early-stream", true, window, true]);
  const { report } = await gate.entered;
  await b.clock.advance(2501);
  gate.release();
  expect(await report).toMatchObject({ content: true });
  await b.clock.advance(1500);
  expect(await opening).toMatchObject({ value: { windowId: window } });
});

test("a blank owned tab opens and resizes before navigation without asking for content", async () => {
  const b = await start();
  const window = await b.agentWindow();
  const blank = new Doc("about:blank");
  blank.shut = true;
  b.serve(blank);
  let opened: Answer | undefined;
  void b.request("tabs.open", [blank.url, true, window, true]).then((answer) => { opened = answer; });
  await b.clock.advance(0);
  expect(b.trips).not.toContain("script on about:blank");
  const tab = b.showing(blank);
  expect(opened).toMatchObject({ value: { id: tab.id, url: blank.url } });
  let sized: Answer | undefined;
  const rows = (await b.request("tabs.list", [])).value as { id: number; windowId: number }[];
  const claim = { windowId: window, tabs: rows.filter((row) => row.windowId === window).map((row) => row.id) };
  void b.request("window.resizeOwned", [tab.id, { width: 390, height: 844 }, claim, null, true]).then((answer) => { sized = answer; });
  await b.clock.advance(0);
  expect(sized).toMatchObject({ value: { ok: true, size: { width: 390, height: 844 } } });
  expect(b.trips).not.toContain("script on about:blank");
  const page = new Doc("https://example.com/shot");
  b.navigate(tab, page, false);
  expect(await b.report(tab, page)).toMatchObject({ content: true, dialogs: { accept: false, text: null } });
});

// The daemon gives a probe 2 s (challenge.ts) and says so in its fourth argument.
test("an embedded frame stuck loading as it reports in holds a probe of its tab no longer than the caller's time", async () => {
  const b = await start();
  const tab = b.bare("https://example.com/");
  await b.report(tab, tab.doc);
  await b.ask(tab, "tabInfo");
  tab.doc.world.__safariHarnessProbe = { login: () => ({ origin: "https://example.com" }) };
  const ad = new Doc("https://ads.example.net/slot");
  ad.stuck = true;
  await b.report(tab, ad, 5);
  let answer: Answer | undefined;
  b.request("probe", [tab.id, "login", null, 2000]).then((a) => { answer = a; });
  await b.clock.advance(999);
  expect(answer).toBeUndefined();
  await b.clock.advance(1);
  expect(answer?.value).toEqual([{ frame: 0, origin: "https://example.com" }]);
});

// Until 12-09 a probe gave embedded frames 500 ms in all, and a payment frame answering later was left out.
test("an embedded frame that answers a probe late, within the caller's time, is in the answer", async () => {
  const b = await start();
  const tab = b.bare("https://example.com/");
  await b.report(tab, tab.doc);
  await b.ask(tab, "tabInfo");
  tab.doc.world.__safariHarnessProbe = { card: () => ({ origin: "https://example.com", fields: [] }) };
  const pay = new Doc("https://pay.example.net/card");
  pay.world.__safariHarnessProbe = { card: () => ({ origin: "https://pay.example.net", fields: ["cc-number"] }) };
  await b.report(tab, pay, 5);
  pay.slowMs = 800;
  let answer: Answer | undefined;
  b.request("probe", [tab.id, "card", null, 30000]).then((a) => { answer = a; });
  await b.clock.advance(800);
  expect(answer?.value).toEqual([{ frame: 0, origin: "https://example.com", fields: [] }, { frame: 5, origin: "https://pay.example.net", fields: ["cc-number"] }]);
});

// Safari may fail a script whose document went away while it ran, and
// with it the script in every other frame.
test("copies Safari refused a tab's embedded frames as an agent came go in with the tab's next request", async () => {
  const b = await start();
  const tab = b.bare("https://shop.example/checkout");
  await b.report(tab, tab.doc);
  const card = new Doc("https://pay.example/card");
  await b.report(tab, card, 6);
  const ad = new Doc("https://ads.example.net/slot?1");
  await b.report(tab, ad, 5);
  // the ad frame goes on to its next ad as the script runs in it
  Object.defineProperty(ad.world, "__safariHarnessStart", {
    get() {
      tab.frames?.set(5, new Doc("https://ads.example.net/slot?2"));
      return true;
    },
  });
  await b.ask(tab, "tabInfo");
  expect(card.world.__safariHarnessInjected).toBeUndefined();
  await b.ask(tab, "tabInfo");
  expect(card.world.__safariHarnessInjected).toBeDefined();
});

test("a request the page no longer takes goes to its new document, once", async () => {
  const b = await start();
  const tab = b.open("https://example.com/");
  const next = new Doc("https://example.org/");
  // no load seen, and no copy of the script in the new document yet
  tab.doc = next;
  expect((await b.ask(tab, "click", ["5"])).value).toEqual({ url: "https://example.org/" });
  expect(next.ran).toEqual(["click"]);
});

test("an action whose page navigates while it runs is not sent again", async () => {
  const b = await start();
  const tab = b.open("https://example.com/");
  const first = tab.doc;
  const next = new Doc("https://example.org/");
  // Safari never settles a message whose page unloads mid-request.
  first.does = () => {
    b.navigate(tab, next);
    return never();
  };
  expect(await b.ask(tab, "click", ["5"])).toMatchObject({ failure: { code: "effect_unknown", effect: "possibly_effected" } });
  expect(first.ran).toEqual(["click"]);
  expect(next.ran).toEqual([]);
});

test("navigation before a draft-capable request answers does not confirm input", async () => {
  const b = await start();
  const tab = b.open("https://forms.fixture.invalid/start");
  const before = tab.doc;
  const next = new Doc("https://forms.fixture.invalid/redirected");
  before.does = () => {
    b.navigate(tab, next);
    return never();
  };
  const answer = await b.ask(tab, "draftClick", ["#send"]);
  expect(answer.value).toMatchObject({ draftUnconfirmed: true, navigated: { url: next.url } });
  expect(before.ran).toEqual(["draftClick"]);
  expect(next.ran).toEqual([]);
});

test.each(["click", "type"])("routed %s does not run on the next origin", async (op) => {
  const b = await start();
  const tab = b.open("https://plain.example/");
  const before = tab.doc;
  const next = new Doc("https://marked.example/form");
  b.navigate(tab, next);
  const options = { routeOrigin: "https://plain.example" };
  const answer = await b.ask(tab, op, op === "type" ? ["5", "fixture", options] : ["5", options]);
  expect(answer.failure).toMatchObject({ code: "stale_view", effect: "none" });
  expect(before.ran).not.toContain(op);
  expect(next.ran).not.toContain(op);
});

test("an eval interrupted by navigation fails without running again", async () => {
  const b = await start();
  const tab = b.open("https://example.com/");
  const first = tab.doc;
  const next = new Doc("https://example.org/");
  first.does = () => {
    b.navigate(tab, next);
    return never();
  };
  const answer = await b.ask(tab, "eval", ["work()"]);
  expect(answer.error).toContain("navigated while eval");
  expect(answer.value).toBeUndefined();
  expect(next.ran).toEqual([]);
});

test("a tab replacement interrupts an unanswered eval without replaying it in the replacement", async () => {
  const b = await start();
  const old = b.open("https://fixture.invalid/old");
  const next = b.open("https://fixture.invalid/new");
  const entered = Promise.withResolvers<void>();
  old.doc.does = () => { entered.resolve(); return never(); };
  const pending = b.ask(old, "eval", ["work()"]);
  await entered.promise;
  b.replace(old, next);
  const answer = await pending;
  expect(answer.error).toContain("navigated while eval");
  expect(next.doc.ran).toEqual([]);
});

test("two tab replacements preserve both persisted aliases, and closing one removes only its alias", async () => {
  const keep = new Map<string, unknown>();
  const b = await start(keep);
  const a = b.open("https://fixture.invalid/a");
  const b1 = b.open("https://fixture.invalid/b");
  const nextA = b.open("https://fixture.invalid/aa");
  const nextB = b.open("https://fixture.invalid/bb");
  b.replace(a, nextA);
  b.replace(b1, nextB);
  await b.clock.advance(0);
  expect(keep.get("tabAliases")).toEqual({ [a.id]: nextA.id, [b1.id]: nextB.id });
  expect((await b.ask(a, "tabInfo")).value).toEqual({ url: nextA.doc.url });
  expect((await b.ask(b1, "tabInfo")).value).toEqual({ url: nextB.doc.url });
  b.close(nextA);
  await b.clock.advance(0);
  expect(keep.get("tabAliases")).toEqual({ [b1.id]: nextB.id });
});

test("one stalled storage read does not block subsequent replacement aliases", async () => {
  const keep = new Map<string, unknown>();
  const b = await start(keep, { key: "tabAliases" });
  const closed = b.open("https://fixture.invalid/closed");
  const old = b.open("https://fixture.invalid/old");
  const next = b.open("https://fixture.invalid/new");
  b.close(closed);
  await b.clock.advance(0);
  b.replace(old, next);
  await b.clock.advance(2_500);
  expect(keep.get("tabAliases")).toEqual({ [old.id]: next.id });
});

test("adoption does not erase a replacement behind its older tab inventory", async () => {
  const keep = new Map<string, unknown>();
  const b = await start(keep);
  const old = b.openFromBefore("https://fixture.invalid/old", 8);
  old.doc.slowMs = 1_000;
  const next = b.open("https://fixture.invalid/new");
  await b.reloaded();
  await b.clock.advance(0);
  b.replace(old, next);
  await b.clock.advance(1_000);
  expect(keep.get("tabAliases")).toEqual(expect.objectContaining({ [old.id]: next.id }));
});

test("a mapped eval reports its document separately from its scalar result", async () => {
  const b = await start();
  const tab = b.open("https://example.com/current");
  tab.doc.does = (op) => op === "tabInfo" ? { url: tab.doc.url, title: "Document title" } : { ok: true, result: 42 };
  const answer = await b.ask(tab, "eval", ["42", "https://example.com/old"]);
  expect(answer.value).toEqual({ ok: true, result: 42, source: { url: tab.doc.url, title: "Document title" } });
});

test("a mapped eval on the previous document is refused before the script runs", async () => {
  const b = await start();
  const tab = b.open("https://example.com/old");
  tab.doc.does = (op) => op === "tabInfo" ? { url: tab.doc.url, title: "Old document" } : { ok: true, result: 42 };
  const answer = await b.ask(tab, "eval", ["42", tab.doc.url]);
  expect(answer.failure).toMatchObject({ code: "not_content", effect: "none" });
  expect(tab.doc.ran).not.toContain("eval");
});

// In the 11-16 work sessions 9 shots right after an eval that reloaded
// its page failed, the page reloading under them.
test("an eval whose code starts a load answers once that page is in, as navigated", async () => {
  const b = await start();
  const tab = b.open("https://example.com/");
  const next = new Doc("https://example.com/");
  tab.doc.does = () => ({ ok: true, result: "ok", expect: "load" });
  const answer = b.ask(tab, "eval", ["(location.reload(), 'ok')"]);
  await b.clock.advance(100);
  b.navigate(tab, next);
  expect((await answer).value).toEqual({ ok: true, result: "ok", navigated: { url: "https://example.com/", title: "" } });
});

// A gather clicks Load more and scrolls as it reads: asked again of the
// page it went to, it would gather that page too, and harvest's answer
// would come back as an action's.
test.each([
  ["harvest", "expand"],
  ["extract", "expand"],
  ["extract", "scroll"],
] as const)("%s with %s, whose page navigates while it gathers, is not sent again and names where the page went", async (op, how) => {
  const b = await start();
  const tab = b.open("https://example.com/");
  const first = tab.doc;
  const next = new Doc("https://example.org/");
  first.does = () => {
    b.navigate(tab, next);
    return never();
  };
  expect((await b.ask(tab, op, [{ [how]: true }])).error).toContain("https://example.org/");
  expect(first.ran).toEqual([op]);
  expect(next.ran).toEqual([]);
});

// 10-28 to 10-29 the link dropped 533 times, it seems at one answer over
// what the daemon reads, each drop failing every request on it (MESSAGE_MAX
// in bridge.ts).
test("an answer over what the daemon reads fails its own request alone, and the link carries the next", async () => {
  const b = await start();
  const [link] = b.sockets;
  link.onmessage({ data: JSON.stringify({ op: "limit", bytes: 4000 }) });
  const frames: number[] = [];
  const send = link.send.bind(link);
  link.send = (data: string) => {
    frames.push(Buffer.byteLength(data));
    send(data);
  };
  const tab = b.open("https://example.com/");
  // 2 bytes a character in UTF-8: 6 KB in 3,000 characters
  tab.doc.does = (op) => (op === "extract" ? { text: "é".repeat(3000) } : { url: tab.doc.url });
  const big = await b.ask(tab, "extract", [{}]);
  expect(big.value).toBeUndefined();
  expect(big.error).toContain("answer too large");
  expect((await b.ask(tab, "tabInfo")).value).toEqual({ url: "https://example.com/" });
  expect(Math.max(...frames)).toBeLessThanOrEqual(4000);
  expect(b.sockets).toHaveLength(1);
});

// open loads an address in a tab it makes, and goto in the tab it is given.
type Loader = { request(op: string, args: unknown[]): Promise<Answer>; open(url: string): Tab; agentWindow(): Promise<number> };
const loads: [string, (b: Loader, url: string) => Promise<Answer>, number][] = [
  ["open", async (b, url) => b.request("tabs.open", [url, false, await b.agentWindow()]), 15000],
  ["goto", (b, url) => b.request("tabs.navigate", [b.open("https://example.com/").id, url]), 20000],
];

// On 10-05 open and goto of an AWS event's address answered Cvent's
// sign-on page ("Login"), a spinner whose script then sent the tab on to
// AWS's sign-in.
test.each(loads)("%s of a page that sends the tab on while it is checked answers with the page the tab lands on, and its title", async (_tool, load) => {
  const b = await start();
  const signOn = new Doc("https://login.example.com/sign-on");
  signOn.title = "Login";
  // still turning its spinner when it goes, so asked whether it is still
  // loading, it never answers
  signOn.does = never;
  b.serve(signOn);
  const signIn = new Doc("https://signin.example.com/login");
  signIn.title = "Sign in";
  let answer: Answer | undefined;
  load(b, signOn.url).then((a) => { answer = a; });
  await b.clock.advance(0);
  const tab = b.showing(signOn);
  // the load begins while the tab still shows the sign-on page
  b.update(tab, { status: "loading" });
  await b.clock.advance(300);
  b.swap(tab, signIn);
  await b.clock.advance(0);
  expect(answer?.value).toMatchObject({ url: signIn.url, title: "Sign in" });
});

// A page's own script that sends the tab on reaches it as one update,
// already "complete" (10-06), and the new page reports in before its copy
// of content.js is in.
test.each(loads)("%s of a page whose own script sends the tab on asks the page it lands on whether it still loads", async (_tool, load) => {
  const b = await start();
  const first = new Doc("https://example.com/redirect");
  first.does = never;
  b.serve(first);
  let answer: Answer | undefined;
  load(b, first.url).then((a) => { answer = a; });
  await b.clock.advance(0);
  const tab = b.showing(first);
  await b.clock.advance(300);
  const landed = new Doc("https://example.com/landed");
  landed.title = "Landed";
  landed.does = (op) => (op === "loaded" ? { loading: true } : { url: landed.url });
  b.swap(tab, landed);
  b.update(tab, { status: "complete", url: landed.url });
  await b.clock.advance(0);
  expect(answer?.value).toMatchObject({ url: landed.url, title: "Landed", loading: true });
});

test.each(loads)("%s follows a load that begins after the loaded reply while it still waits for a title", async (_tool, load) => {
  const b = await start();
  const first = new Doc("https://example.com/redirect");
  b.serve(first);
  let answer: Answer | undefined;
  load(b, first.url).then((a) => { answer = a; });
  await b.clock.advance(0);
  const tab = b.showing(first);
  b.update(tab, { status: "loading" });
  await b.clock.advance(1600);
  const last = new Doc("https://example.com/sign-in");
  last.title = "Sign in";
  b.swap(tab, last);
  await b.clock.advance(0);
  expect(answer?.value).toMatchObject({ url: last.url, title: "Sign in" });
});

test.each(loads)("%s of a ready page that stays put answers without moving the clock", async (_tool, load) => {
  const b = await start();
  const page = new Doc("https://example.com/account");
  page.title = "Account";
  b.serve(page);
  let answer: Answer | undefined;
  load(b, page.url).then((a) => { answer = a; });
  await b.clock.advance(0);
  expect(answer?.value).toMatchObject({ url: page.url, title: "Account" });
});

test("plain GET fallback stops reading a binary response after the requested prefix", async () => {
  const b = await start();
  const url = "https://fixture.invalid/file";
  let chunks = 0;
  let cancelled = false;
  let credentials: RequestCredentials | undefined;
  b.respond(url, (init) => {
    credentials = init?.credentials;
    return new Response(new ReadableStream({
      pull(controller) {
        controller.enqueue(Uint8Array.of(65 + chunks++));
        if (chunks === 64) controller.close();
      },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 }), { headers: { "Content-Type": "application/octet-stream", "Content-Length": "64" } });
  });
  const answer = await b.request("fetchLimited", [url, 3, true]);
  expect(answer).toEqual({ value: {
    status: 200, url, type: "application/octet-stream", data: "QUJD", truncated: true, total: 64,
  }, error: undefined });
  expect({ chunks, cancelled, credentials }).toEqual({ chunks: 4, cancelled: true, credentials: "omit" });
});

test("plain GET fallback preserves split UTF-8, exact totals at EOF and unknown totals when cut", async () => {
  const b = await start();
  const url = "https://fixture.invalid/text";
  b.respond(url, () => {
    const bytes = [...new TextEncoder().encode("Aé\u{1F642}B")];
    return new Response(new ReadableStream({
      pull(controller) { if (bytes.length) controller.enqueue(Uint8Array.of(bytes.shift()!)); else controller.close(); },
    }), { headers: { "Content-Type": "text/plain" } });
  });
  for (const [limit, rest] of [[2, { text: "Aé", truncated: true }], [3, { text: "Aé", truncated: true }], [5, { text: "Aé\u{1F642}B", truncated: false, total: 5 }]] as const) {
    const answer = await b.request("fetchLimited", [url, limit, false]);
    expect(answer).toEqual({ value: { status: 200, url, type: "text/plain", ...rest }, error: undefined });
  }
  expect((await b.request("fetchLimited", [url, 3, true])).value).toEqual({
    status: 200, url, type: "text/plain", data: "QcOp", truncated: true,
  });
  b.respond(url, () => new Response(null, { status: 429 }));
  expect((await b.request("fetchLimited", [url, 2, false])).value).toEqual({ status: 429, url, type: null, text: "", truncated: false });
  expect((await b.request("fetchLimited", [url, 2, true])).value).toEqual({ status: 429, url, type: null, data: "", truncated: false });
});

test("goto does not return the previous page's title before its new title arrives", async () => {
  const b = await start();
  const tab = b.open("https://example.com/old");
  tab.doc.title = "Old title";
  const page = new Doc("https://example.com/new");
  page.title = "Old title";
  b.serve(page);
  let answer: Answer | undefined;
  b.request("tabs.navigate", [tab.id, page.url]).then((a) => { answer = a; });
  await b.clock.advance(0);
  page.title = "New title";
  await b.clock.advance(1500);
  expect(answer?.value).toMatchObject({ url: page.url, title: "New title" });
});

// On 10-29 an open of a .pkg made Safari ask whether the site may download;
// that alert, in a hidden agent window, held Safari's main thread for over
// 20 min, and every request to the extension hung. Addresses that download
// by their query alone reached a tab still (10-30).
const downloads = [
  "https://example.com/dist/setup-3.13.pkg",
  "https://drive.google.com/uc?export=download&id=1AbCdEf",
  "https://www.dropbox.com/scl/fi/k2x9/slides.key?rlkey=r8&dl=1",
  "https://example.com/files/42?download=true",
  "https://bucket.s3.amazonaws.com/build?X-Amz-Signature=5f&response-content-disposition=attachment%3B%20filename%3Dbuild.tar",
];
test.each(loads.flatMap(([tool, load]) => downloads.map((url) => [tool, url, load] as const)))("%s of %s answers the file without loading it in any tab", async (_tool, url, load) => {
  const b = await start();
  const file = b.serveFile(url, { "content-type": "application/octet-stream", "content-length": "70239759" });
  let answer: Answer | undefined;
  load(b, url).then((a) => { answer = a; });
  await b.clock.advance(6000);
  expect(answer?.value).toMatchObject({ url, file: "download", fileBytes: 70239759 });
  expect(() => b.showing(file)).toThrow();
});

test.each([403, 405])("a possible download whose HEAD is refused with %s is not fetched or navigated", async (status) => {
  const b = await start();
  const url = "https://example.test/backup.zip";
  const file = b.serveFile(url, {});
  const methods: unknown[] = [];
  b.respond(url, (options) => {
    methods.push(options?.method);
    return new Response(null, { status });
  });
  const window = await b.agentWindow();
  expect((await b.request("tabs.open", [url, true, window])).value).toMatchObject({ url, file: "download" });
  expect(methods).toEqual(["HEAD"]);
  expect(() => b.showing(file)).toThrow();
});

// A page asked for first loads only once that fetch answers, and one whose
// server does not answer it within FILE_PROBE_MS never loads.
const ordinary = ["https://www.dropbox.com/home", "https://drive.google.com/drive/my-drive", "https://github.com/org/repo/releases", "https://example.com/search?q=download"];
test.each(loads.flatMap(([tool, load]) => ordinary.map((url) => [tool, url, load] as const)))("%s of the page %s loads it without asking for it first", async (_tool, url, load) => {
  const b = await start();
  const page = new Doc(url);
  page.title = "Page";
  b.serve(page);
  let answer: Answer | undefined;
  load(b, url).then((a) => { answer = a; });
  await b.clock.advance(0);
  expect(answer?.value).toMatchObject({ url, title: "Page" });
  expect(b.fetched).not.toContain(url);
});

test.each(loads)("%s ends by its original deadline when the next page never becomes ready or gets a title", async (_tool, load, limit) => {
  const b = await start();
  const first = new Doc("https://example.com/sign-on");
  first.title = "Login";
  first.does = never;
  b.serve(first);
  let answer: Answer | undefined;
  load(b, first.url).then((a) => { answer = a; });
  await b.clock.advance(1000);
  const tab = b.showing(first);
  b.update(tab, { status: "loading" });
  // The address committed, but its document has not reported in.
  tab.doc = new Doc("https://example.com/pending");
  await b.clock.advance(limit - 1000);
  expect(answer?.value).toMatchObject({ url: tab.doc.url });
});

test.each(loads)("%s ends by its original deadline when the last page's loading check never answers", async (_tool, load, limit) => {
  const b = await start();
  const first = new Doc("https://example.com/sign-on");
  first.title = "Login";
  first.does = never;
  b.serve(first);
  let answer: Answer | undefined;
  load(b, first.url).then((a) => { answer = a; });
  await b.clock.advance(1000);
  const tab = b.showing(first);
  b.update(tab, { status: "loading" });
  await b.clock.advance(limit - 2000);
  const last = new Doc("https://example.com/last");
  last.does = never;
  b.swap(tab, last);
  await b.clock.advance(1000);
  expect(answer?.value).toMatchObject({ url: last.url });
});

test("a page open since before the reload takes reads through executeScript in one trip once reached", async () => {
  const b = await start();
  const tab = b.openFromBefore("https://example.com/");
  expect((await b.ask(tab, "tabInfo")).value).toEqual({ url: "https://example.com/" });
  b.trips.length = 0;
  expect((await b.ask(tab, "tabInfo")).value).toEqual({ url: "https://example.com/" });
  expect(b.trips).toEqual(["script tabInfo"]);
});

test("an action on a page open since before the reload runs once when the page goes away under it", async () => {
  const b = await start();
  const tab = b.openFromBefore("https://example.com/");
  await b.ask(tab, "tabInfo");
  const first = tab.doc;
  const next = new Doc("https://example.org/");
  first.does = () => {
    b.swap(tab, next);
    return { ok: true };
  };
  await b.ask(tab, "click", ["5"]);
  expect([...first.ran, ...next.ran].filter((op) => op === "click")).toEqual(["click"]);
});

test("a known page that stops answering fails at the ping time, not at the request's limit", async () => {
  const b = await start();
  const tab = b.open("https://example.com/");
  tab.doc.held = true;
  let answer: Answer | undefined;
  b.ask(tab, "tabInfo").then((a) => { answer = a; });
  await b.clock.advance(10000);
  expect(answer?.error).toStartWith("the page at https://example.com/ did not answer in 10 s");
  expect(answer?.failure).toEqual({ code: "timeout", effect: "none" });
});

test("finishing a page request cancels the diagnostic ping still awaiting a reply", async () => {
  const b = await start();
  const tab = b.open("https://example.com/");
  const reading = Promise.withResolvers<{ title: string }>();
  tab.doc.does = () => reading.promise;
  const pending = b.ask(tab, "tabInfo");
  await b.clock.advance(0);
  tab.doc.held = true;
  await b.clock.advance(5000);
  reading.resolve({ title: "Page" });
  expect((await pending).value).toEqual({ title: "Page" });
  await b.clock.advance(5000);
  expect(b.told).not.toContainEqual(expect.objectContaining({ op: "note", kind: "silent", tab: tab.id }));
});

// On 09-30 an eval that scrolled and slept in a loop ran past its 30 s on a
// page that answered all along, and was told the page did not answer
// (01a0f039). A page a dialog holds still fails at the ping.
test("an eval past its limit blames the code on a page that answers, and the page on one that is held", async () => {
  const b = await start();
  const busy = b.open("https://example.com/");
  busy.doc.does = () => never();
  const held = b.open("https://example.org/");
  held.doc.held = true;
  let ran: Answer | undefined;
  let stuck: Answer | undefined;
  b.ask(busy, "eval", ["1"]).then((a) => { ran = a; });
  b.ask(held, "eval", ["1"]).then((a) => { stuck = a; });
  await b.clock.advance(31_000);
  expect(ran?.error).toMatch(/ran past 30 s/);
  expect(ran?.error).not.toMatch(/did not answer/);
  expect(stuck?.error).toMatch(/did not answer in 10 s/);
  expect(stuck?.failure).toEqual({ code: "timeout", effect: "possibly_effected" });
});

// On 10-23 a map's eval that awaited fetch() ran past its limit and was
// told a video or animation in a tab behind another never settles (HD-10).
test("an eval past its limit that awaited a fetch is told to bound the fetch, not about video", async () => {
  const b = await start();
  const busy = b.open("https://example.com/");
  busy.doc.does = () => never();
  let ran: Answer | undefined;
  b.ask(busy, "eval", ["const r = await fetch('/api/items'); return r.json()"]).then((a) => { ran = a; });
  await b.clock.advance(31_000);
  expect(ran?.error).toMatch(/ran past 30 s.*A fetch you awaited never answered: bound it with AbortSignal\.timeout/);
  expect(ran?.failure).toEqual({ code: "timeout", effect: "possibly_effected" });
  expect(ran?.error).not.toMatch(/video/);
});

// On 10-23 an open with a snapshot answered Safari's own words, "This
// extension does not have access to this tab", and the agent left the
// address unexplained (SONA-13).
test("a request Safari refuses the extension's script names the tab's address and what to check", async () => {
  const b = await start();
  const tab = b.open("https://nas.tail1234.ts.net/");
  tab.doc.shut = true;
  const answer = await b.request("evalPage", [tab.id, "1", 0, 30000]);
  expect(answer.error).toStartWith("Safari would not let the extension into the tab at https://nas.tail1234.ts.net/: it shows a page no extension may read, most often Safari's own page for a site that did not load");
});

// On 10-22 and 10-23 open answered tabs whose address downloaded a file,
// and each read of one then waited 36 s to fail with "Safari lets no
// extension into :" or "this tab is blank" (K3, K13, SR-7).
test.each([
  ["a PDF", { "content-type": "application/octet-stream", "content-disposition": 'attachment; filename="leaflet.pdf"' }, "pdf", 'this address is a PDF, which Safari does not show as a page: read its text with pdf {do: "read", url: "https://example.com/leaflet/latest"}'],
  ["another file", { "content-type": "application/zip" }, "download", 'this address downloads a file (application/zip), which Safari does not show as a page: save it with download {url: "https://example.com/leaflet/latest"}'],
])("open of an address that downloads %s answers once the tab shows no page, and a read of the tab says what to use at once", async (_name, headers, file, told) => {
  const b = await start();
  const url = "https://example.com/leaflet/latest";
  b.serveFile(url, headers);
  let opened: Answer | undefined;
  const window = await b.agentWindow();
  b.request("tabs.open", [url, true, window]).then((a) => { opened = a; });
  // an owned tab first waits out its dialog setting (5 s), then FILE_WAIT_MS
  await b.clock.advance(7000);
  expect(opened?.value).toMatchObject({ url, file });
  const tab = opened?.value;
  if (!tab || typeof tab !== "object" || !("id" in tab)) throw new Error("open answered no tab");
  let read: Answer | undefined;
  b.request("relay", [tab.id, "extract", [{}], 30000, 0]).then((a) => { read = a; });
  await b.clock.advance(0);
  expect(read?.error).toBe(told);
});

test("open of a page slow to load is not taken for a file", async () => {
  const b = await start();
  const url = "https://example.com/guide";
  b.serveFile(url, { "content-type": "text/html; charset=utf-8" });
  let opened: Answer | undefined;
  const window = await b.agentWindow();
  b.request("tabs.open", [url, true, window]).then((a) => { opened = a; });
  await b.clock.advance(15_000);
  expect(opened?.value).not.toHaveProperty("file");
});

// eval with page: true runs by executeScript, which has no limit of its
// own: on 09-30 page-world code past 30 s got only the daemon's time-out.
test("a page-world eval answers its value, and past its limit blames the code on a page that answers and the page on one that is held", async () => {
  const b = await start();
  const busy = b.open("https://example.com/");
  const held = b.open("https://example.org/");
  held.doc.held = true;
  const endless = "new Promise(() => {})";
  let ran: Answer | undefined;
  let stuck: Answer | undefined;
  b.request("evalPage", [busy.id, endless, 0, 30000]).then((a) => { ran = a; });
  b.request("evalPage", [held.id, endless, 0, 30000]).then((a) => { stuck = a; });
  expect((await b.request("evalPage", [busy.id, "1 + 1", 0, 30000])).value).toEqual({ ok: true, result: 2 });
  await b.clock.advance(31_000);
  expect(ran?.error).toMatch(/ran past 30 s/);
  expect(ran?.error).not.toMatch(/did not answer/);
  expect(stuck?.error).toMatch(/did not answer in 10 s/);
  expect(stuck?.failure).toEqual({ code: "timeout", effect: "possibly_effected" });
});

test("a policy that refuses TrustedScript reports evaluation did not run", async () => {
  const b = await start();
  const tab = b.open("https://fixture.invalid/policy");
  tab.doc.evaluator = {
    Function: function () { throw new TypeError("Trusted Types requires TrustedScript"); },
    trustedTypes: { createPolicy() { throw new TypeError("this page refuses this Trusted Types policy"); } },
  };
  expect(await b.request("evalPage", [tab.id, "42", 0, 30_000])).toMatchObject({
    error: "this page refuses this Trusted Types policy",
    failure: { code: "eval_compile_refused", effect: "none" },
  });
});

test.each([false, true])("an allowed script tag returns a pending value without adding a window property (Trusted Types: %s)", async (requireTrusted) => {
  const b = await start();
  const tab = b.open("https://fixture.invalid/script");
  const { promise, resolve } = Promise.withResolvers<number>();
  const entered = Promise.withResolvers<void>();
  tab.doc.world.pendingAnswer = promise;
  const before = Object.keys(tab.doc.world);
  type FakeTag = { textContent: string; remove(): void };
  const document = {
    currentScript: null as FakeTag | null,
    querySelectorAll: () => [{ nonce: "fixture-nonce" }],
    createElement: () => ({ textContent: "", remove() {} }),
    documentElement: {
      append(tag: FakeTag) {
        document.currentScript = tag;
        try { new Function("window", "document", tag.textContent)(tab.doc.world, document); }
        finally { document.currentScript = null; }
        entered.resolve();
      },
    },
  };
  tab.doc.evaluator = {
    document,
    Function: function (source: string | object) {
      if (requireTrusted && typeof source === "string") throw new TypeError("Trusted Types requires TrustedScript");
      throw new EvalError("unsafe-eval refused by Content Security Policy");
    },
    trustedTypes: requireTrusted ? { createPolicy: () => ({ createScript: (source: string) => ({ toString: () => source }) }) } : undefined,
  };
  const pending = b.request("evalPage", [tab.id, "window.pendingAnswer // a trailing comment", 0, 30_000]);
  await Promise.race([entered.promise, pending.then((answer) => { throw new Error(`evaluation ended early: ${answer.error}`); })]);
  expect(Object.keys(tab.doc.world).filter((key) => !before.includes(key) && key !== "length")).toEqual([]);
  resolve(42);
  expect((await pending).value).toEqual({ ok: true, result: 42 });
});

test("page-world evaluation enforces the current document's draft-approval rule", async () => {
  const b = await start();
  const ordinary = b.open("https://fixture.invalid/");
  const protectedPage = b.open("https://app.slack.com/");
  const code = "'texty_send_button'";
  expect(await b.request("evalPage", [ordinary.id, code, 0, 30_000])).toMatchObject({ value: { result: "texty_send_button" } });
  expect(await b.request("evalPage", [protectedPage.id, code, 0, 30_000])).toMatchObject({ failure: { code: "blocked", effect: "none" } });
  expect(await b.request("evalPage", [protectedPage.id, "1 + 1", 0, 30_000])).toMatchObject({ value: { result: 2 } });
});

test("a stale ref, a cover's close controls, or a heal in an embedded frame name the ref as the agent sent it, with the frame's prefix", async () => {
  const b = await start();
  const tab = b.open("https://example.com/");
  const frame = b.frame(tab, 5, "https://example.com/embedded");
  const healed = { ref: "3", now: "9" };
  frame.does = (op) => op === "clickProbe" ? { frame: frame.world.__safariHarnessFrameLink, x: 10, y: 20, healed } : { ok: true, healed };
  tab.doc.does = (op) => op === "assertFrameClickable" ? { found: true, frame: tab.doc.world.__safariHarnessFrameLink, x: 10, y: 20 } : { url: tab.doc.url };
  expect((await b.ask(tab, "click", ["f5:3"])).value).toEqual({ ok: true, healed: { ref: "f5:3", now: "f5:9" } });
  frame.does = () => ({ error: "stale ref 3; re-run snapshot" });
  expect((await b.ask(tab, "click", ["f5:3"])).error).toBe("stale ref f5:3; re-run snapshot");
  frame.does = () => ({ error: 'that target is covered by dialog "Offer"; its close controls are [7] button "Close", [8] link "No thanks"', failure: { code: "stale_view", effect: "none" } });
  expect((await b.ask(tab, "click", ["f5:3"])).error).toBe('that target is covered by dialog "Offer"; its close controls are [f5:7] button "Close", [f5:8] link "No thanks"');
});

test("a draft offer found in an embedded frame names that frame for the exact follow-up", async () => {
  const b = await start();
  const tab = b.open("https://form.fixture.invalid/");
  tab.doc.does = () => ({ error: "nothing on the page matches the requested field" });
  const child = b.frame(tab, 5, "https://embedded.fixture.invalid/");
  const draft = { form: "contact", fields: [] };
  let submitted = 0;
  child.does = (_op, msg) => {
    const opts = msg.args?.[1] as { draftToken?: string } | undefined;
    if (opts?.draftToken !== "fixture-stage") return { draftOffer: { token: "fixture-stage", draft }, healed: { ref: "2", now: "3" } };
    submitted++;
    return { ok: true };
  };
  const offer = (await b.ask(tab, "draftEnter", ["#input"])).value;
  expect(offer).toEqual({ draftOffer: { token: "fixture-stage", draft, frame: 5 }, healed: { ref: "f5:2", now: "f5:3" } });
  expect(submitted).toBe(0);
  expect((await b.request("relay", [tab.id, "draftEnter", ["#input", { draftToken: "fixture-stage" }], 30_000, 5])).value).toEqual({ ok: true });
  expect(submitted).toBe(1);
  expect(tab.doc.ran).toEqual(["draftEnter"]);
  expect(child.ran).toEqual(["draftEnter", "draftEnter"]);
});

test("a stitched snapshot uses one line budget and keeps only the printed refs across a reload", async () => {
  const b = await start();
  const tab = b.open("https://example.com/");
  const frame = b.frame(tab, 5, "https://example.net/embedded");
  const token = frame.world.__safariHarnessFrameLink;
  tab.doc.does = () => ({ snapshot: `[1] iframe "Embed" @@frame:${token}@@\n[2] button "End"`, nodes: 2, truncated: false, url: tab.doc.url, last: 2, fingerprints: { 1: {}, 2: {} }, refLines: { 0: 1, 1: 2 } });
  frame.does = (op, msg) => op === "snapshot"
    ? { snapshot: '[f5:1] button "First child"\n[f5:2] button "Second child"', nodes: 2, truncated: false, url: frame.url, last: 2, fingerprints: { 1: {}, 2: {} }, refLines: { 0: 1, 1: 2 } }
    : msg.kept ? { ok: true } : { error: `stale ref ${msg.args?.[0]}; re-run snapshot` };
  expect((await b.ask(tab, "snapshot", [{ maxNodes: 2 }])).value).toMatchObject({
    snapshot: '[1] iframe "Embed"\n  [f5:1] button "First child"', nodes: 2, truncated: true,
  });
  expect((await b.ask(tab, "element", ["f5:1", "text"])).value).toEqual({ ok: true });
  expect((await b.ask(tab, "element", ["f5:2", "text"])).error).toContain("stale ref f5:2");
});

// Until 12-09 a stitched snapshot stopped at 600 lines unless maxNodes was set.
test("a stitched snapshot without maxNodes prints every line of the page and its frames, past 600", async () => {
  const b = await start();
  const tab = b.open("https://example.com/");
  const frame = b.frame(tab, 5, "https://example.net/embedded");
  const token = frame.world.__safariHarnessFrameLink;
  const children = Array.from({ length: 700 }, (_, i) => `[f5:${i + 1}] button "Child ${i + 1}"`);
  tab.doc.does = () => ({ snapshot: `[1] iframe "Embed" @@frame:${token}@@`, nodes: 1, truncated: false, url: tab.doc.url, last: 1, fingerprints: { 1: {} }, refLines: { 0: 1 } });
  frame.does = () => ({ snapshot: children.join("\n"), nodes: 700, truncated: false, url: frame.url, last: 700, fingerprints: Object.fromEntries(children.map((_, i) => [i + 1, {}])), refLines: Object.fromEntries(children.map((_, i) => [i, i + 1])) });
  expect((await b.ask(tab, "snapshot", [{}])).value).toMatchObject({
    snapshot: `[1] iframe "Embed"\n${children.map((line) => `  ${line}`).join("\n")}`, nodes: 701, truncated: false,
  });
});

test.each(["snapshot", "extract"] as const)("%s reads healthy siblings before a held frame exhausts the shared deadline", async (op) => {
  const b = await start();
  const tab = b.open("https://fixture.invalid/top");
  const first = b.frame(tab, 5, "https://fixture.invalid/held");
  const second = b.frame(tab, 6, "https://fixture.invalid/healthy");
  const third = b.frame(tab, 7, "https://fixture.invalid/last");
  const frames = [first, second, third];
  first.does = action => action === op ? never() : { url: first.url };
  tab.doc.does = () => op === "snapshot"
    ? { snapshot: frames.map((doc, i) => `iframe "${i}" @@frame:${doc.world.__safariHarnessFrameLink}@@`).join("\n"), nodes: 3, truncated: false }
    : { text: "Top", truncated: false, frames: frames.map((doc, i) => ({ token: doc.world.__safariHarnessFrameLink, name: String(i) })) };
  for (const [label, doc] of [["Second", second], ["Third", third]] as const) {
    doc.does = () => op === "snapshot" ? { snapshot: label, nodes: 1, truncated: false } : { text: label, truncated: false };
  }
  const answer = b.request("relay", [tab.id, op, [{}], 400, 0]);
  await b.clock.advance(0);
  expect([first, second, third].map(doc => doc.ran.filter(action => action === op).length)).toEqual([1, 1, 1]);
  let done: Answer | undefined;
  void answer.then(value => { done = value; });
  await b.clock.advance(400);
  expect(done).toMatchObject({ value: op === "snapshot"
    ? { snapshot: 'iframe "0"\niframe "1"\n  Second\niframe "2"\n  Third', truncated: false, hint: expect.stringContaining("embedded frames could not be read") }
    : { text: "Top\n\n1:\nSecond\n\n2:\nThird", truncated: false, incomplete: { reason: "some embedded frames could not be read" } } });
  expect([first, second, third].map(doc => doc.ran.filter(action => action === op).length)).toEqual([1, 1, 1]);
});

test.each(["snapshot", "extract"] as const)("%s keeps deeply nested documents and a healthy sibling, and marks a replaced child unread", async (op) => {
  const b = await start();
  const tab = b.open("https://fixture.invalid/top");
  const levels = [tab.doc, ...Array.from({ length: 6 }, (_, i) => b.frame(tab, i + 1, `https://fixture.invalid/level/${i + 1}`))];
  const gone = b.frame(tab, 50, "https://fixture.invalid/gone");
  const sibling = b.frame(tab, 51, "https://fixture.invalid/sibling");
  const answer = (label: string, children: Doc[] = []) => op === "snapshot"
    ? { snapshot: [label, ...children.map((d) => `iframe "Embedded" @@frame:${d.world.__safariHarnessFrameLink}@@`)].join("\n") }
    : { text: label, ...(children.length && { frames: children.map((d) => ({ name: "Embedded", token: d.world.__safariHarnessFrameLink })) }) };
  for (const [i, doc] of levels.entries()) {
    const child = levels[i + 1];
    doc.does = () => answer(`Level ${i}`, i === 0 ? [gone, child, sibling] : child ? [child] : []);
  }
  sibling.does = () => answer("Healthy sibling");
  b.removeFrame(tab, 50);
  b.frame(tab, 50, "https://fixture.invalid/replacement").does = () => answer("Unrelated replacement");
  const result = (await b.ask(tab, op, [{}])).value;
  const text = (result as Record<string, string>)[op === "snapshot" ? "snapshot" : "text"];
  expect(text).toContain("Level 6");
  expect(text).toContain("Healthy sibling");
  expect(text).not.toContain("Unrelated replacement");
  expect(result).toMatchObject(op === "snapshot"
    ? { hint: expect.stringContaining("embedded frames could not be read") }
    : { incomplete: { reason: "some embedded frames could not be read" } });
});

test("a frame that fills the snapshot limit stops reads after one speculative sibling", async () => {
  const b = await start();
  const tab = b.open("https://fixture.invalid/top");
  const frames = Array.from({ length: 10 }, (_, i) => b.frame(tab, i + 1, `https://fixture.invalid/frame/${i}`));
  tab.doc.does = () => ({ snapshot: frames.map((doc, i) => `iframe "${i}" @@frame:${doc.world.__safariHarnessFrameLink}@@`).join("\n"), nodes: frames.length, truncated: false });
  for (const frame of frames) frame.does = (_op, message) => {
    const n = (message.args?.[0] as { maxNodes: number }).maxNodes;
    return { snapshot: Array.from({ length: n }, (_, i) => `Child ${i}`).join("\n"), nodes: n, truncated: true };
  };
  expect((await b.ask(tab, "snapshot", [{ maxNodes: 12 }])).value).toMatchObject({
    nodes: 12, truncated: true, snapshot: ['iframe "0"', ...Array.from({ length: 11 }, (_, i) => `  Child ${i}`)].join("\n"),
  });
  expect(frames.map(doc => doc.ran.includes("snapshot"))).toEqual([true, true, false, false, false, false, false, false, false, false]);
});

test("an eval that never reached a held page does not blame the script", async () => {
  const b = await start();
  const tab = b.bare("https://fixture.invalid/held");
  tab.doc.held = true;
  const answer = b.request("relay", [tab.id, "eval", ["1"], 400, 0]);
  await b.clock.advance(400);
  expect((await answer).error).toMatch(/the page did not answer .*a dialog open on it/);
  expect(b.trips).not.toContain("message eval");
});

test("a frame click its parent page refuses before any event says nothing was sent", async () => {
  const b = await start();
  const tab = b.open("https://example.com/");
  const frame = b.frame(tab, 5, "https://example.com/embedded");
  frame.does = (op) => op === "clickProbe" ? { frame: frame.world.__safariHarnessFrameLink, x: 10, y: 20 } : { ok: true };
  tab.doc.does = (op) => op === "assertFrameClickable" ? { found: true, blocker: "that frame is covered by dialog \"Offer\"" } : { url: tab.doc.url };
  expect(await b.ask(tab, "click", ["f5:3"])).toMatchObject({ error: 'that frame is covered by dialog "Offer"', failure: { code: "stale_view", effect: "none" } });
  expect(frame.ran).toEqual(["clickProbe"]);
});

test("a complete challenge probe identifies the snapshot document set, but a partial probe does not", async () => {
  const browser = await start();
  const tab = browser.open("https://example.com/report");
  const frame = browser.frame(tab, 5, "https://example.com/embed");
  tab.doc.does = () => ({ url: tab.doc.url, snapshot: "Fixture", nodes: 1, truncated: false });
  for (const doc of [tab.doc, frame]) doc.world.__safariHarnessProbe = { challenge: () => ({
    document: doc.world.__safariHarnessFrame, url: doc.url, title: "Fixture", text: "", markers: [], answered: [], frames: [],
  }) };
  const { value: snapshot } = await browser.ask(tab, "snapshot", [{ identifyDocument: true }]);
  if (!snapshot || typeof snapshot !== "object" || !("documentId" in snapshot) || typeof snapshot.documentId !== "string") {
    throw new Error("the fixture snapshot did not identify its document set");
  }
  const { documentId } = snapshot;
  const probe = () => browser.request("probe", [tab.id, "challenge", { identifyDocument: true }, 2000]);
  expect((await probe()).value).toMatchObject([{ frame: 0, documentId }, { frame: 5 }]);
  frame.stuck = true;
  const waiting = probe();
  await browser.clock.advance(1000);
  const partial = (await waiting).value as object[];
  expect(partial[0]).toMatchObject({ frame: 0, url: tab.doc.url });
  expect(partial[0]).not.toHaveProperty("documentId");
});

test("a snapshot identifies the same browser document and withholds identity during a same-URL frame reload", async () => {
  const browser = await start();
  const tab = browser.open("https://example.com/report");
  const url = "https://example.com/embed";
  const frame = new Doc(url);
  tab.frames = new Map([[5, frame]]);
  const body = { url: tab.doc.url, snapshot: "Fixture report", nodes: 1, truncated: false };
  tab.doc.does = () => ({ ...body });
  const read = () => browser.ask(tab, "snapshot", [{ identifyDocument: true }]);
  const first = (await read()).value as { documentId: string };
  expect(first).toMatchObject({ ...body, documentId: expect.any(String) });
  expect((await read()).value).toMatchObject({ documentId: first.documentId });
  const fresh = new Doc(url);
  tab.doc.does = () => {
    tab.frames?.set(5, fresh);
    return { ...body };
  };
  const during = (await read()).value;
  expect(during).toMatchObject(body);
  expect(during).not.toHaveProperty("documentId");
  const after = (await read()).value as { documentId: string };
  expect(after).toMatchObject({ ...body, documentId: expect.any(String) });
  expect(after.documentId).not.toBe(first.documentId);
});

test("a retained response is read and redacted only in its selected frame", async () => {
  const browser = await start();
  const tab = browser.open("https://example.com/report");
  const child = new Doc("https://fixture.example/frame");
  tab.frames = new Map([[5, child]]);
  const page = Symbol.for("browser-harness.page");
  Object.defineProperty(tab.doc.world, page, { value: { readNetBody: () => ({ text: "parent response" }) } });
  const response = { text: "child response", truncated: false, arriving: false };
  Object.defineProperty(child.world, page, { value: { readNetBody: () => response } });
  child.does = (op, msg) => {
    if (op !== "redactNetBody") return null;
    if (msg.args?.length === 0) return child.world.__safariHarnessFrame;
    if ((msg.args?.[0] as { text?: string } | undefined)?.text !== response.text) return null;
    return { body: { ...response, text: "child response with private text removed" } };
  };
  await expect(browser.request("relay", [tab.id, "netBody", [{ request: "fixture" }], 30_000, 5]))
    .resolves.toMatchObject({ value: { ...response, text: "child response with private text removed" } });
});

test("navigation discards a retained response still being read from the prior document", async () => {
  const browser = await start();
  const tab = browser.open("https://example.com/report");
  Object.defineProperty(tab.doc.world, Symbol.for("browser-harness.page"), { value: {
    readNetBody: () => {
      browser.update(tab, { status: "loading" });
      return { text: "old body", truncated: false, arriving: false };
    },
  } });
  tab.doc.does = (op, msg) => op === "redactNetBody" && msg.args?.length === 0 ? tab.doc.world.__safariHarnessFrame : { body: msg.args?.[0] };
  await expect(browser.ask(tab, "netBody", [{ request: "fixture" }]))
    .resolves.toMatchObject({ error: expect.stringContaining("document changed") });
});

test("failed page-world access does not return raw exception text in a network read", async () => {
  const browser = await start();
  const tab = browser.open("https://example.com/report");
  Object.defineProperty(tab.doc.world, Symbol.for("browser-harness.page"), { value: {
    readNetBody: () => { throw new Error("fixture private exception"); },
  } });
  tab.doc.does = () => tab.doc.world.__safariHarnessFrame;
  await expect(browser.ask(tab, "netBody", [{ request: "fixture" }]))
    .resolves.toMatchObject({ error: expect.stringContaining("reload it") });
});

test("console reads keep earlier uncaught errors and refuse to claim capture on an older page", async () => {
  const browser = await start();
  const tab = browser.open("https://example.test/");
  Object.defineProperty(tab.doc.world, Symbol.for("browser-harness.page"), { value: { errors: [{ message: "earlier fixture error", t: 10 }] } });
  await expect(browser.ask(tab, "consoleRead", [])).resolves.toMatchObject({
    value: { entries: [{ level: "error", text: "earlier fixture error", t: 10, uncaught: true }] },
  });
  await expect(browser.ask(tab, "console", [true])).resolves.toMatchObject({ error: expect.stringContaining("reload it") });
  await expect(browser.ask(tab, "console", [false])).resolves.toMatchObject({ error: expect.stringContaining("stop capture") });
});

test("reading a missing console does not install a wrapper, but starting console capture does", async () => {
  const browser = await start();
  const tab = browser.open("https://example.test/");
  let installed = 0;
  let started = false;
  tab.doc.putPageWrapper = () => {
    installed++;
    Object.defineProperty(tab.doc.world, Symbol.for("browser-harness.page"), { value: {
      captureConsole(cmd: string) {
        if (cmd === "read") return { entries: started ? [{ level: "warn", text: "fixture warning", t: 10 }] : [] };
        started = cmd === "start";
        return { ok: true };
      },
    } });
  };
  await expect(browser.ask(tab, "consoleRead", [])).resolves.toMatchObject({ value: { entries: [] } });
  expect(installed).toBe(0);
  await expect(browser.ask(tab, "console", [true])).resolves.toMatchObject({ value: { ok: true } });
  await expect(browser.ask(tab, "consoleRead", [])).resolves.toMatchObject({ value: { entries: [{ text: "fixture warning" }] } });
  expect(installed).toBe(1);
});

// On 10-07 Akyl's audit agents reloaded a page with goto and clicked a ref
// from their snapshot of it, and each click failed as a stale ref
// (partners, calendar, inbox).
test("an action whose ref went stale with a load goes again with that ref's fingerprint from the tab's latest snapshot, which the daemon never sees", async () => {
  const b = await start();
  const url = "https://example.com/inbox";
  const tab = b.open(url);
  const button = (name: string) => ({ role: "button", name, tag: "button", near: "", path: "button:nth-of-type(1)", index: 0, count: 1 });
  // the page drew another button at ref 2 between two snapshots
  for (const [name, last] of [["Archive", 4], ["Save", 6]] as const) {
    tab.doc.does = () => ({ url, snapshot: `[2] button "${name}"`, fingerprints: { 2: button(name) }, last });
    expect((await b.ask(tab, "snapshot", [{}])).value).toEqual({ url, snapshot: `[2] button "${name}"` });
  }
  const fresh = new Doc(url);
  const kept: unknown[] = [];
  fresh.does = (_op, m) => {
    kept.push(m.kept);
    return m.kept ? { ok: true, healed: { ref: "2", now: "7" } } : { error: "stale ref 2; re-run snapshot" };
  };
  b.navigate(tab, fresh);
  expect((await b.ask(tab, "click", ["2"])).value).toEqual({ ok: true, healed: { ref: "2", now: "7" } });
  expect(kept).toEqual([undefined, { url, last: 6, fingerprints: { 2: button("Save") } }]);
});

test.each([false, true])("a framed target can be placed only while its browser-reported document remains in the same place (changed: %s)", async (changed) => {
  const b = await start();
  const tab = b.open("https://fixture.invalid/top");
  const child = b.frame(tab, 5, "https://embedded.invalid/form");
  tab.doc.world.__safariHarnessFrameLayout = () => ({ path: [], children: [1] });
  child.world.__safariHarnessFrameLayout = () => ({ path: [0], children: [] });
  const placed = { x: 40, y: 80, width: 30, height: 24, innerWidth: 800, innerHeight: 600 };
  tab.doc.does = (op) => {
    if (op !== "frameBox") return null;
    if (changed) child.world.__safariHarnessFrameLayout = () => ({ path: [1], children: [] });
    return placed;
  };
  expect(await b.message(tab, 5, {
    __safariHarnessOffset: 1, token: child.world.__safariHarnessFrame,
    box: { x: 5, y: 6, width: 30, height: 24 },
  })).toEqual(changed ? null : placed);
});

test.each(["query", "root"] as const)("a narrowed snapshot by %s keeps the earlier full ref available after a reload", async (by) => {
  const b = await start();
  const url = "https://example.com/inbox";
  const tab = b.open(url);
  const button = (name: string) => ({ role: "button", name, tag: "button", near: "", count: 1 });
  tab.doc.does = () => ({ url, snapshot: '[1] button "Archive"\n[2] button "Save"', last: 2, fingerprints: { 1: button("Archive"), 2: button("Save") } });
  await b.ask(tab, "snapshot", [{}]);
  tab.doc.does = () => ({ url, snapshot: '[2] button "Save"', last: 2, fingerprints: { 2: button("Save") } });
  await b.ask(tab, "snapshot", [{ [by]: "Save" }]);
  const fresh = new Doc(url);
  fresh.does = (_op, m) => (m.kept as { fingerprints?: Record<string, { name: string }> } | undefined)?.fingerprints?.[1]?.name === "Archive"
    ? { ok: true, clicked: "Archive" } : { error: "stale ref 1; re-run snapshot" };
  b.navigate(tab, fresh);
  expect((await b.ask(tab, "click", ["1"])).value).toEqual({ ok: true, clicked: "Archive" });
});

test("a tab that appears while a click runs is not the click's unless its page says one is coming", async () => {
  const b = await start();
  const tab = b.open("https://example.com/");
  // Safari makes a tab of its own mid-click
  tab.doc.does = (op) => (op === "click" ? (b.create(), { ok: true }) : {});
  const answer = b.ask(tab, "click", ["1"]);
  await b.clock.advance(5000);
  expect(await answer).toEqual({ value: { ok: true } });
});

test("Harness Browser uses the browser's opener, not the page's report, for popup ownership", async () => {
  const b = await start(undefined, undefined, undefined, true);
  const opener = b.open("https://example.com/");
  await b.own(opener);
  const url = "https://example.com/report";
  b.announce(opener, url);
  const ordinary = b.create(undefined, false, opener.window, url);
  await b.clock.advance(5000);
  expect(b.told.filter((m) => m.kind === "popup")).toEqual([]);
  const native = b.create(opener, false, opener.window, url);
  await b.clock.advance(5000);
  expect(b.told.filter((m) => m.kind === "popup")).toEqual([
    { op: "tab", kind: "popup", tab: native.id, opener: opener.id, url },
  ]);
  expect((await b.ask(ordinary, "tabInfo")).error).toBeUndefined();
});

test("a click whose page opens a tab reports it, whether Safari makes the tab before or after the page says so", async () => {
  const b = await start();
  const tab = b.open("https://example.com/");
  const opened: Tab[] = [];
  const clicks = [
    () => { b.announce(tab, "https://example.com/popup"); opened.push(b.create(undefined, false, 1, "https://example.com/popup")); },
    () => { opened.push(b.create(undefined, false, 1, "https://example.com/popup")); b.announce(tab, "https://example.com/popup"); },
  ];
  for (const click of clicks) {
    tab.doc.does = (op) => (op === "click" ? (click(), { ok: true, expect: "tab" }) : {});
    const answer = b.ask(tab, "click", ["1"]);
    await b.clock.advance(5000);
    expect(await answer).toEqual({ value: { ok: true, newTab: { id: opened.at(-1)!.id, url: "https://example.com/popup", title: "" } } });
  }
});

test("an announced popup with a different first address cannot claim a tab from the same window", async () => {
  const b = await start();
  const opener = b.open("https://example.com/");
  await b.own(opener);
  opener.doc.does = (op) => {
    if (op !== "click") return {};
    b.announce(opener, "https://example.com/expected");
    const other = b.create(undefined, false, 1, "https://example.com/unrelated");
    b.update(other, { url: "https://example.com/expected" });
    return { ok: true, expect: "tab" };
  };
  const click = b.ask(opener, "click", ["1"]);
  await b.clock.advance(5000);
  expect(await click).toEqual({ value: { ok: true, next: expect.stringContaining("before repeating") } });
  expect(b.told.filter((m) => m.kind === "popup")).toEqual([]);
});

test.each([true, false])("a known popup waits for its first address without claiming its neighbor (URL after popup grace: %s)", async (late) => {
  const b = await start();
  const opener = b.open("https://example.com/");
  await b.own(opener);
  b.create(undefined, false, 1, "https://example.com/unrelated");
  const popup = b.create(undefined, true);
  b.announce(opener, "https://EXAMPLE.com:443/a/../popup");
  await b.clock.advance(late ? 1600 : 0);
  expect(b.told.filter((m) => m.kind === "popup")).toEqual([]);
  b.navigate(popup, new Doc("https://example.com/popup"));
  await b.clock.advance(5000);
  expect(b.told.filter((m) => m.kind === "popup")).toEqual([
    { op: "tab", kind: "popup", tab: popup.id, opener: opener.id, url: "https://example.com/popup" },
  ]);
});

test("a redirected popup in a newly opened one-tab window belongs to the acting agent", async () => {
  const b = await start();
  const window = await b.agentWindow();
  const opener = b.open("https://example.com/", true, window);
  await b.own(opener);
  opener.doc.does = (op) => {
    if (op !== "click") return {};
    b.announce(opener, "https://example.com/start");
    b.popupWindow("https://example.net/redirected");
    return { ok: true, expect: "tab" };
  };
  const click = b.ask(opener, "click", ["1"]);
  await b.clock.advance(5000);
  expect((await click).value).toMatchObject({ newTab: { url: "https://example.net/redirected" } });
});

test("a redirected target-blank link can be paired in the opener's owned window", async () => {
  const b = await start();
  const window = await b.agentWindow();
  const opener = b.open("https://example.com/", true, window);
  await b.own(opener);
  opener.doc.does = (op) => {
    if (op !== "click") return {};
    b.announce(opener, "https://example.com/start");
    b.create(undefined, false, window, "https://example.net/redirected");
    return { ok: true, expect: "tab" };
  };
  const click = b.ask(opener, "click", ["1"]);
  await b.clock.advance(5000);
  expect((await click).value).toMatchObject({ newTab: { url: "https://example.net/redirected" } });
});

test.each([
  ["hint before creation", false, true],
  ["hint after creation", false, false],
  ["browser reports the opener", true, true],
] as const)("an exact address in another existing window needs the browser's opener: %s", async (_case, native, announceFirst) => {
  const b = await start();
  const source = await b.agentWindow();
  const opener = b.open("https://example.test/", true, source);
  await b.own(opener);
  b.open("https://other.example.test/", true, 2);
  const url = "https://example.test/popup";
  let created: Tab | undefined;
  opener.doc.does = () => {
    if (announceFirst) b.announce(opener, url);
    created = b.create(native ? opener : undefined, false, 2, url);
    if (!announceFirst) b.announce(opener, url);
    return { ok: true, expect: "tab" };
  };
  const answer = b.ask(opener, "click", ["1"]);
  await b.clock.advance(5000);
  expect(await answer).toEqual({ value: native
    ? { ok: true, newTab: { id: created!.id, url, title: "" } }
    : { ok: true, next: expect.stringContaining("before repeating") } });
  const { value } = await b.request("tabs.list", []);
  expect(value).toContainEqual(expect.objectContaining({ id: created!.id, windowId: 2 }));
});

test("moving a tab before its first address leaves it outside popup ownership", async () => {
  const b = await start();
  const window = await b.agentWindow();
  const opener = b.open("https://example.test/", true, window);
  await b.own(opener);
  b.open("https://other.example.test/", true, 2);
  const url = "https://example.test/popup";
  const tab = b.create(undefined, true, window);
  await b.move(tab, 2);
  b.announce(opener, url);
  b.navigate(tab, new Doc(url));
  await b.clock.advance(5000);
  expect(b.told.filter((m) => m.kind === "popup")).toEqual([]);
  const { value } = await b.request("tabs.list", []);
  expect(value).toContainEqual(expect.objectContaining({ id: tab.id, windowId: 2 }));
});

test("a popup that was born in a new window can still be identified when its address arrives late", async () => {
  const b = await start();
  const opener = b.open("https://example.test/", true, await b.agentWindow());
  await b.own(opener);
  const destination = "https://example.test/popup";
  b.announce(opener, destination);
  const popup = b.popupWindow("");
  b.popupWindow("https://unrelated.example.test/first");
  await b.clock.advance(2500);
  expect(b.told.filter((m) => m.kind === "popup")).toEqual([]);
  b.popupWindow("https://unrelated.example.test/second");
  b.navigate(popup, new Doc(destination));
  await b.clock.advance(5000);
  expect(b.told.filter((m) => m.kind === "popup")).toEqual([
    { op: "tab", kind: "popup", tab: popup.id, opener: opener.id, url: destination },
  ]);
});

test("a redirect is not inferred if another tab in the agent window is unowned", async () => {
  const b = await start();
  const window = await b.agentWindow();
  const opener = b.open("https://example.com/", true, window);
  const unrelated = b.open("https://example.net/already-there", true, window);
  await b.own(opener);
  opener.doc.does = (op) => {
    if (op !== "click") return {};
    b.announce(opener, "https://example.com/start");
    b.create(undefined, false, window, "https://example.net/other");
    return { ok: true, expect: "tab" };
  };
  const click = b.ask(opener, "click", ["1"]);
  await b.clock.advance(5000);
  expect((await click).value).toEqual({ ok: true, next: expect.stringContaining("before repeating") });
  expect(b.told.filter((m) => m.kind === "popup")).toEqual([]);
  const { value } = await b.request("tabs.list", []);
  expect(value).toContainEqual(expect.objectContaining({ id: unrelated.id, windowId: window }));
});

test.each([false, true])("an unconfirmed popup does not suggest repeating the click (Harness Browser: %s)", async (webkit) => {
  const b = await start(undefined, undefined, undefined, webkit);
  const tab = b.open("https://example.com/");
  tab.doc.does = (op) => (op === "click" ? { ok: true, expect: "tab" } : {});
  const answer = b.ask(tab, "click", ["1"]);
  await b.clock.advance(5000);
  expect(await answer).toEqual({ value: { ok: true, next: "No new tab was confirmed. Check the current page before repeating the action." } });
});

test("a click the page refused before any event reaches the daemon with its failure", async () => {
  const b = await start();
  const tab = b.open("https://example.com/");
  const refusal = { error: "that target is covered by div \"Cookies\"", failure: { code: "stale_view", effect: "none" } };
  tab.doc.does = (op) => (op === "click" ? refusal : {});
  expect(await b.ask(tab, "click", ["1"])).toEqual(refusal);
});

test("a popup an owned page opens on its own goes to the agent, and one the user's page opens stays his", async () => {
  const b = await start();
  const window = await b.agentWindow();
  const owned = b.open("https://example.com/", true, window);
  const his = b.open("https://example.org/");
  await b.own(owned);
  b.announce(owned);
  const first = b.create(undefined, false, window);
  await b.clock.advance(2000);
  const second = b.create(undefined, false, window);
  b.announce(owned);
  await b.clock.advance(2000);
  b.announce(his);
  b.create();
  await b.clock.advance(2000);
  expect(b.told.filter((m) => m.kind === "popup")).toEqual([
    { op: "tab", kind: "popup", tab: first.id, opener: owned.id, url: "https://example.com/popup" },
    { op: "tab", kind: "popup", tab: second.id, opener: owned.id, url: "https://example.com/popup" },
  ]);
});

// A tab the browser puts in an agent window unasked stays there, as a
// popup an agent's page opens there does: agent windows hold no tab of the
// user's (Safari opens none since 11-30).
test("a tab the browser puts in an agent window unasked stays there, as a popup an agent's page opens there does", async () => {
  const b = await start();
  const window = await b.agentWindow();
  const agents = b.open("https://example.com/", true, window);
  await b.own(agents);
  const link = b.create(undefined, false, window);
  await b.clock.advance(2000);
  b.announce(agents);
  const popup = b.create(undefined, false, window);
  await b.clock.advance(2000);
  const { value } = await b.request("tabs.list", []);
  const listed = new Map((value as { id: number; windowId: number }[]).map((t) => [t.id, t.windowId]));
  expect([listed.get(link.id), listed.get(popup.id), listed.get(agents.id)]).toEqual([window, window, window]);
});

// A window whose last page closes may keep a tab of Safari's own, blank or
// its Start Page, which is no link of his. On 11-20 a Start Page left in
// check-live's ended window went to his window.
test.each(["", "favorites://"])("a tab Safari makes in an agent window at %p stays there", async (url) => {
  const b = await start();
  const his = b.open("https://x.com/home");
  b.focus(his);
  const window = await b.agentWindow();
  const blank = b.create(undefined, true, window, url);
  await b.clock.advance(2000);
  const { value } = await b.request("tabs.list", []);
  expect((value as { id: number; windowId: number }[]).find((t) => t.id === blank.id)?.windowId).toBe(window);
});

test("a blank tab Safari made in an agent window stays there when a page loads in it a minute later", async () => {
  const b = await start();
  const his = b.open("https://x.com/home");
  b.focus(his);
  const window = await b.agentWindow();
  const blank = b.create(undefined, true, window);
  await b.clock.advance(60_000);
  b.navigate(blank, new Doc("https://example.com/later"));
  await b.clock.advance(100);
  const { value } = await b.request("tabs.list", []);
  expect((value as { id: number; windowId: number }[]).find((t) => t.id === blank.id)?.windowId).toBe(window);
});

// 09-30: a blank tab taken as an owned page's popup never reported in, and
// each request to it waited 15 s for a page before failing (01a0f14c).
test("a blank tab a click opens answers a request at once once the click has taken it", async () => {
  const b = await start();
  const window = await b.agentWindow();
  const opener = b.open("https://example.com/", true, window);
  await b.own(opener);
  const made: Tab[] = [];
  opener.doc.does = (op) => (op === "click" ? (b.announce(opener), made.push(b.create(undefined, true, window)), { ok: true, expect: "tab" }) : {});
  const click = b.ask(opener, "click", ["1"]);
  await b.clock.advance(30_000);
  const [blank] = made;
  if (!blank) throw new Error("the click opened no tab");
  expect((await click).value).toMatchObject({ newTab: { id: blank.id } });
  let answer: Answer | undefined;
  b.ask(blank, "tabInfo").then((a) => { answer = a; });
  await b.clock.advance(0);
  // said to be blank, not held: a reload of a blank tab brings nothing back
  expect(answer?.error).toMatch(/\bblank\b/);
  expect(answer?.error).not.toMatch(/reload it with goto/);
});

test("a blank tab an owned page opens on its own answers a request at once once taken", async () => {
  const b = await start();
  const window = await b.agentWindow();
  const opener = b.open("https://example.com/", true, window);
  await b.own(opener);
  b.announce(opener);
  const blank = b.create(undefined, true, window);
  await b.clock.advance(10_000);
  let answer: Answer | undefined;
  b.ask(blank, "tabInfo").then((a) => { answer = a; });
  await b.clock.advance(0);
  expect(answer?.error).toMatch(/\bblank\b/);
  expect(answer?.error).not.toMatch(/reload it with goto/);
});

// 09-30: a tab the harness made itself was taken for an owned page's popup
// when the page said one was coming in the same second, and the page's own
// tab then went to no one. A page's tab Safari tells of while the harness
// still waits on its own goes to the page, as of when Safari made it.
const harnessMakes: [string, string, (window: number) => unknown[], number][] = [
  ["open", "tabs.open", (window) => ["https://example.com/other", true, window], 0],
  ["an agent's window", "windows.open", () => ["http://127.0.0.1:37334/space?id=1&name=agent", { width: 1001, height: 777 }], 0],
  ["an agent's window Safari takes a while to open", "windows.open", () => ["http://127.0.0.1:37334/space?id=1&name=agent", { width: 1001, height: 777 }], 1500],
];

test.each(harnessMakes)("a tab the harness makes for %s is no page's popup, and the page's own tab still is", async (_what, op, args, ms) => {
  const b = await start();
  const window = await b.agentWindow();
  const opener = b.open("https://example.com/", true, window);
  await b.own(opener);
  b.slowMakes(ms);
  b.announce(opener);
  const made = b.request(op, args(window));
  await b.clock.advance(0);
  const popup = b.create(undefined, false, window);
  await b.clock.advance(10_000);
  expect((await made).error).toBeUndefined();
  expect(b.told.filter((m) => m.kind === "popup")).toEqual([{ op: "tab", kind: "popup", tab: popup.id, opener: opener.id, url: "https://example.com/popup" }]);
});

// The window of each tab Safari lists.
const windowsOf = async (b: { request(op: string, args: unknown[]): Promise<Answer> }) => {
  const { value } = await b.request("tabs.list", []);
  return Array.isArray(value) ? value.map((t: { windowId?: number }) => t.windowId) : value;
};

test("an open with no window or into one the harness did not make for an agent makes no tab", async () => {
  const b = await start();
  b.open("https://x.com/home");
  const refused = await Promise.all([undefined, 1, 999].map((window) => b.request("tabs.open", ["https://app.slack.com/", true, window])));
  expect(refused.map((a) => /is not an agent window/.test(a.error ?? ""))).toEqual([true, true, true]);
  expect(await windowsOf(b)).toEqual([1]);
});

test("a tab Safari puts in another window than the agent's is closed, and the open fails", async () => {
  const b = await start();
  b.open("https://x.com/home");
  const window = await b.agentWindow();
  b.misplaceNext();
  const open = b.request("tabs.open", ["https://app.slack.com/", true, window]);
  await b.clock.advance(15_000);
  expect((await open).error).toMatch(/^Safari put the new tab in window 1, not in agent window/);
  expect(await windowsOf(b)).toEqual([1, window]);
});

test("a kept-tab move needs browser proof and verifies the destination", async () => {
  const local = new Map<string, unknown>();
  const session = new Map<string, unknown>();
  const b = await start(local, undefined, session);
  b.open("https://example.test/home");
  const window = await b.agentWindow();
  const kept = b.open("https://example.test/kept", true, window);
  const other = b.open("https://example.test/other", true, window);
  await b.request("dialogs", [kept.id, { accept: false, text: null }]);
  const proof = (await b.request("tabs.keepProof", [kept.id])).value;
  expect(proof).toBeString();
  expect((await b.request("tabs.toHis", [other.id, proof])).value).toEqual({ unverified: true });
  expect(other.window).toBe(window);
  b.navigate(kept, new Doc("https://example.test/kept/next"));
  const resumed = await start(local, undefined, session);
  resumed.open("https://example.test/home");
  const resumedWindow = await resumed.agentWindow();
  const sameTab = resumed.open(kept.doc.url, true, resumedWindow);
  expect(sameTab.id).toBe(kept.id);
  expect((await resumed.request("tabs.toHis", [sameTab.id, proof])).value).toEqual({ windowId: 1 });
  expect(sameTab.window).toBe(1);
});

test("a retained page can be shown only with its own stored browser proof", async () => {
  const b = await start(undefined, undefined, undefined, true);
  const opened = (await b.request("tabs.restore", ["https://example.test/kept"])).value as { id: number; keptProof: string };
  const foreign = b.open("https://example.test/foreign");
  expect(opened.keptProof).toBeString();
  expect((await b.request("tabs.keepProof", [opened.id])).value).toBe(opened.keptProof);
  expect((await b.request("native.showKept", [foreign.id, "fixture", opened.keptProof])).value).toEqual({ shown: false, unverified: true });
  expect((await b.request("native.showKept", [opened.id, "fixture", opened.keptProof])).value).toEqual({ shown: true, tab: opened.id });
});

// 11-18: nothing recorded where the six Slack tabs were put, so the next
// such tab must leave the window asked for and the one it landed in.
test("each tab the harness makes is journaled with the window asked for, the one it landed in, and the tabs beside it it did not make", async () => {
  const b = await start();
  b.open("https://x.com/home");
  const window = await b.agentWindow();
  const fine = b.request("tabs.open", ["https://app.slack.com/a", true, window]);
  await b.clock.advance(15_000);
  await fine;
  b.misplaceNext();
  const lost = b.request("tabs.open", ["https://app.slack.com/b", true, window]);
  await b.clock.advance(15_000);
  await lost;
  const placed = b.told.filter((m) => m.kind === "tab placed").map(({ asked, landed, agentWindow, notMade }) => ({ asked, landed, agentWindow, notMade }));
  expect(placed).toEqual([
    { asked: "new window", landed: window, agentWindow: true, notMade: 0 },
    { asked: window, landed: window, agentWindow: true, notMade: 0 },
    { asked: window, landed: 1, agentWindow: false, notMade: 1 },
  ]);
});

// 09-30: a second page's word that a tab is coming, in the same second,
// replaced the first's, and the first page's tab went to the second page,
// which may be another agent's.
test("a page's tab goes to that page when another page, in its own window, says a tab is coming in the same second", async () => {
  const b = await start();
  const first = await b.agentWindow();
  const second = await b.agentWindow();
  const mine = b.open("https://example.com/", true, first);
  const theirs = b.open("https://example.org/", true, second);
  await b.own(mine);
  await b.own(theirs);
  const made: Tab[] = [];
  mine.doc.does = (op) => (op === "click" ? (b.announce(mine), b.announce(theirs), made.push(b.create(undefined, false, first), b.create(undefined, false, second)), { ok: true, expect: "tab" }) : {});
  const click = b.ask(mine, "click", ["1"]);
  await b.clock.advance(10_000);
  const [own, other] = made;
  if (!own || !other) throw new Error("the click opened no tabs");
  expect((await click).value).toMatchObject({ newTab: { id: own.id } });
  expect(b.told.filter((m) => m.kind === "popup")).toEqual([{ op: "tab", kind: "popup", tab: other.id, opener: theirs.id, url: "https://example.com/popup" }]);
});

// 09-30: tool-result logging missed loads an agent made through eval or
// real input, and a page's later redirects and refreshes.
test("an owned tab reports each load and same-document address change once, even outside a tool call", async () => {
  const b = await start();
  const tab = b.open("https://example.com/");
  await b.own(tab);
  await b.clock.advance(60_000);
  b.navigate(tab, new Doc("https://example.com/redirected"));
  b.update(tab, { url: tab.doc.url, status: "complete" });
  await b.clock.advance(20_000);
  // A reload may report no URL until complete, even on a page with no
  // content script. Keep the load's start time when completion is late.
  b.update(tab, { status: "loading" });
  await b.clock.advance(30_000);
  b.update(tab, { status: "complete" });
  await b.clock.advance(20_000);
  b.update(tab, { url: "https://example.com/route#result" });
  await b.clock.advance(0);
  expect(b.told.filter((m) => m.op === "load")).toEqual([
    { op: "load", url: "https://example.com/redirected", from: 60_000, to: 60_000 },
    { op: "load", url: "https://example.com/redirected", from: 80_000, to: 110_000 },
    { op: "load", url: "https://example.com/route#result", from: 130_000, to: 130_000 },
  ]);
});

test("reading the user's tab does not make its later visits the agent's", async () => {
  const b = await start();
  const his = b.open("https://example.com/");
  await b.ask(his, "snapshot");
  b.navigate(his, new Doc("https://example.com/private"));
  await b.clock.advance(20_000);
  b.update(his, { url: "https://example.com/private#later" });
  await b.clock.advance(0);
  expect(b.told.filter((m) => m.op === "load")).toEqual([]);
});

test("a popup that finished loading before the harness claimed it is recorded once, and later loads are recorded too", async () => {
  const b = await start();
  const window = await b.agentWindow();
  const opener = b.open("https://example.com/", true, window);
  await b.own(opener);
  await b.clock.advance(60_000);
  b.told.length = 0;
  b.announce(opener);
  const popup = b.create(undefined, false, window);
  b.navigate(popup, new Doc("https://example.com/signed-in"));
  await b.clock.advance(0);
  b.update(popup, { url: popup.doc.url, status: "complete" });
  await b.clock.advance(20_000);
  b.navigate(popup, new Doc("https://example.com/account"));
  await b.clock.advance(0);
  expect(b.told.filter((m) => m.op === "load")).toEqual([
    { op: "load", url: "https://example.com/signed-in", from: 60_000, to: 60_000 },
    { op: "load", url: "https://example.com/account", from: 80_000, to: 80_000 },
  ]);
});

// A deploy reloads the extension, and Safari gives every tab a new id; the
// daemon, and agents through it, still hold the old ones. An extension that
// kept the new ids to itself would leave the daemon behind, and a daemon
// the same deploy restarted would never hear them. On 11-11 Safari ran
// start.js again in each open page as the extension reloaded, and its
// report put the new ids in place of the old ones: a tab open from before
// was gone by the id it had.
test("a reloaded extension tells the daemon each tab's new id, and again each time it connects", async () => {
  const b = await start();
  const tab = b.openFromBefore("https://example.com/", 3);
  const untouched = b.openFromBefore("https://example.org/", 4, false);
  await b.reloaded();
  await b.clock.advance(0);
  b.drop();
  await b.reconnect();
  await b.clock.advance(0);
  const renumbered = { op: "tab", kind: "renumbered", tabs: { 3: tab.id, 4: untouched.id } };
  expect(b.told.filter((m) => m.kind === "renumbered")).toEqual([renumbered, renumbered]);
});

test("a daemon reconnect confirms unchanged owned tabs but never personal, closed, or unproven tabs", async () => {
  const b = await start();
  b.open("https://personal.example/");
  const owned = b.open("https://example.com/?token=fixture");
  await b.own(owned);
  const closed = b.open("https://closed.example/");
  await b.own(closed);
  b.close(closed);
  await b.clock.advance(0);
  b.told.length = 0;
  b.drop();
  await b.reconnect();
  await b.clock.advance(0);
  expect(b.told.filter(m => m.kind === "renumbered")).toEqual([{ op: "tab", kind: "renumbered", tabs: { [owned.id]: owned.id } }]);
  await b.reloaded();
  await b.clock.advance(0);
  b.told.length = 0;
  b.drop();
  await b.reconnect();
  await b.clock.advance(0);
  expect(b.told.filter(m => m.kind === "renumbered")).toEqual([]);
});

// 10-20 and 10-21: on a Mac nearly out of memory, Safari answered every
// write to the extension's local storage "Invalid call to
// browser.storage.local.set(). Disk I/O error." until it was quit. Each
// agent's first tab failed with it, and a Slack message the owner had
// approved was not sent.
test("an agent window opens while Safari refuses writes to the extension's local storage, and stays out of his front tab", async () => {
  const b = await start();
  b.refuseWrites();
  const his = b.open("https://example.org/");
  b.focus(his);
  const made = b.request("windows.open", ["http://127.0.0.1:37334/space?id=1&name=agent", { width: 1001, height: 777 }]);
  await b.clock.advance(0);
  const { windowId } = (await made).value as { windowId: number };
  const agents = b.open("https://example.com/", true, windowId);
  b.focus(agents);
  await b.clock.advance(0);
  const { value } = await b.request("tabs.list", []);
  expect((value as { active: boolean }[]).filter((t) => t.active)).toEqual([
    { id: his.id, url: "https://example.org/", title: "", active: true, windowId: 1, front: true },
    { id: agents.id, url: "https://example.com/", title: "", active: true, windowId, shown: true },
  ]);
});

test("a reloaded extension tells the daemon each tab's new id while Safari refuses writes to its local storage", async () => {
  const b = await start();
  const tab = b.openFromBefore("https://example.com/", 3);
  b.refuseWrites();
  await b.reloaded();
  await b.clock.advance(0);
  expect(b.told.filter((m) => m.kind === "renumbered")).toEqual([{ op: "tab", kind: "renumbered", tabs: { 3: tab.id } }]);
});

// 11-16 20:06: a reload while Safari answered slowly mapped 21 owned tabs;
// adopt gave up on the rest, whose marks its own late script then wrote
// over, and 33 s on the daemon let 45 of its agents' tabs go for good.
test("a page that answers the reload's id read late still gets its new id to the daemon", async () => {
  const b = await start();
  const quick = b.openFromBefore("https://example.com/", 3);
  const slow = b.openFromBefore("https://example.org/", 4);
  slow.doc.slowMs = 5000;
  await b.reloaded();
  await b.clock.advance(3000);
  expect(b.told.filter((m) => m.kind === "renumbered")).toEqual([{ op: "tab", kind: "renumbered", tabs: { 3: quick.id } }]);
  await b.clock.advance(3000);
  expect(b.told.filter((m) => m.kind === "renumbered").at(-1)).toEqual({ op: "tab", kind: "renumbered", tabs: { 4: slow.id } });
  b.told.length = 0;
  b.drop();
  await b.reconnect();
  await b.clock.advance(0);
  expect(b.told.filter((m) => m.kind === "renumbered")).toEqual([{ op: "tab", kind: "renumbered", tabs: { 3: quick.id, 4: slow.id } }]);
});

// 09-29: a closing socket's close event came after the extension had
// opened its replacement; it dropped the replacement and opened a third,
// and the daemon swapped sockets every 1.5 s, failing every request.
test("an old socket closing after its replacement opened leaves the replacement connected", async () => {
  const b = await start();
  b.drop();
  b.wake();
  await b.clock.advance(0);
  const [old, now] = b.sockets;
  if (!old || !now) throw new Error("the alarm opened no second socket");
  await now.accept();
  old.onclose({ code: 1006 });
  await b.clock.advance(60_000);
  expect(b.sockets.length).toBe(2);
});

// 10-13: the extension answered nothing for over two minutes, its page
// running all along, until it was turned off and on in Safari Settings, and
// turning it on made macOS ask the owner for his password. The daemon asks
// a stuck extension to reload itself instead (bridge.ts).
test("the daemon's reload frame has the extension ask Safari to reload it", async () => {
  const b = await start();
  b.sockets[0]?.onmessage({ data: JSON.stringify({ op: "reload" }) });
  expect(b.reloadsAsked).toHaveLength(1);
});

test("stopping a wait keeps the top page's change summary", async () => {
  const b = await start();
  const tab = b.open("https://example.com/");
  const waiting = Promise.withResolvers<unknown>();
  tab.doc.does = (op) => {
    if (op === "wait") return waiting.promise;
    if (op === "waitStop") waiting.resolve({ found: false, meanwhile: ["new: No case found"] });
    return { ok: true };
  };
  const answer = b.ask(tab, "wait", [null, { text: "Case details" }, "case-details"]);
  await b.clock.advance(0);
  await b.ask(tab, "waitStop", ["case-details"]);
  await b.clock.advance(0);
  expect(await answer).toEqual({ value: { found: false, meanwhile: ["new: No case found"] } });
});

test("a late stop from an older wait does not stop the next wait on the same tab", async () => {
  const b = await start();
  const tab = b.open("https://example.test/");
  const pending = new Map<unknown, PromiseWithResolvers<unknown>>();
  const started = new Map<string, unknown>();
  tab.doc.does = (op, msg) => {
    if (op === "wait") {
      const id = msg.args?.[2];
      const options = msg.args?.[1];
      if (!options || typeof options !== "object" || !("text" in options) || typeof options.text !== "string") throw new Error("wait request omitted its text");
      const text = options.text;
      const held = Promise.withResolvers<unknown>();
      started.set(text, id);
      pending.set(id, held);
      return held.promise;
    }
    if (op === "waitStop") pending.get(msg.args?.[0])?.resolve({ found: false, meanwhile: ["stopped"] });
    return { ok: true };
  };
  const old = b.ask(tab, "wait", [null, { text: "Old" }, "previous"]);
  await b.clock.advance(0);
  const next = b.ask(tab, "wait", [null, { text: "Next" }, "current"]);
  await b.clock.advance(0);
  pending.get(started.get("Old"))?.resolve({ found: false });
  expect(await old).toEqual({ value: { found: false } });
  await b.ask(tab, "waitStop", ["previous"]);
  await b.clock.advance(0);
  pending.get(started.get("Next"))?.resolve({ found: true, which: "Next" });
  expect(await next).toEqual({ value: { found: true, which: "Next" } });
});

// On 10-06 a page whose own script sent the tab on (location.href) reached
// the tab as one update, already "complete", with no "loading" before it;
// a wait sent to the page it left never answered.
test("a wait whose page's own script sends the tab on is answered by the page it lands on", async () => {
  const b = await start();
  const tab = b.open("https://example.com/slow");
  tab.doc.does = (op) => (op === "wait" ? never() : { ok: true });
  const landed = new Doc("https://example.com/landed");
  landed.does = (op) => (op === "wait" ? { found: true, already: true } : { ok: true });
  let answer: Answer | undefined;
  b.ask(tab, "wait", [null, { url: "landed" }]).then((a) => { answer = a; });
  await b.clock.advance(700);
  b.swap(tab, landed);
  b.update(tab, { status: "complete", url: landed.url });
  await b.clock.advance(0);
  expect(answer).toEqual({ value: { found: true, already: true } });
});

// Safari reports a change of the address's hash in the update a page's
// own redirect gets (10-06): the page is still there, and still answers.
test("an action whose page changes only its address's hash answers with that page's own receipt", async () => {
  const b = await start();
  const tab = b.open("https://example.com/app");
  const receipt = Promise.withResolvers<unknown>();
  tab.doc.does = () => receipt.promise;
  let answer: Answer | undefined;
  b.ask(tab, "click", ["5"]).then((a) => { answer = a; });
  await b.clock.advance(0);
  b.update(tab, { status: "complete", url: "https://example.com/app#step-2" });
  await b.clock.advance(0);
  receipt.resolve({ ok: true, effect: { added: 3 } });
  await b.clock.advance(0);
  expect(answer?.value).toMatchObject({ ok: true, effect: { added: 3 } });
  expect(tab.doc.ran).toEqual(["click"]);
});

test.each([false, true])("scripted navigation gets one full grace period (receipt already watched: %s)", async (watched) => {
  const b = await start();
  const tab = b.open("https://example.com/app");
  const receipt = Promise.withResolvers<unknown>();
  tab.doc.does = () => receipt.promise;
  let answer: Answer | undefined;
  b.ask(tab, "click", ["5"]).then((a) => { answer = a; });
  await b.clock.advance(watched ? 300 : 0);
  receipt.resolve({ ok: true, expect: "script", ...(watched ? { watchedFor: 300 } : {}) });
  await b.clock.advance(watched ? 99 : 399);
  expect(answer).toBeUndefined();
  await b.clock.advance(1);
  expect(answer?.value).toEqual({ ok: true });
});

// 11-11: a back answered in 5 ms with no page (check-live), and the next
// action reported the page the back went to as its own. The back's page had
// just loaded, and by the timings the copy of content.js put in it as it
// reported in reported in itself only as the back ran.
test("an action whose page's copy of content.js reports in as it runs answers with the page the action led to", async () => {
  const b = await start();
  const tab = b.open("https://example.com/");
  await b.ask(tab, "tabInfo");
  const next = new Doc("https://example.org/");
  next.late = true;
  next.does = (op) => (op === "history" ? { ok: true, expect: "script" } : { url: next.url });
  b.update(tab, { status: "loading", url: next.url });
  await b.report(tab, next);
  b.update(tab, { status: "complete" });
  let answer: Answer | undefined;
  b.ask(tab, "history", ["back"]).then((a) => { answer = a; });
  await b.clock.advance(100);
  b.navigate(tab, new Doc("https://example.com/"));
  await b.clock.advance(0);
  expect(answer?.value).toEqual({ ok: true, navigated: { url: "https://example.com/", title: "" } });
});

// What a page's origin keeps, as the page's own script sees it.
function stored(world: Record<string, unknown>, url: string, outcome = "success") {
  const local = new Map([["user", "1"]]);
  const session = new Map([["step", "phone"]]);
  const databases = new Set(["accounts"]);
  const caches = new Set(["static-v1"]);
  const workers = new Set(["/sw.js"]);
  Object.assign(world, {
    location: new URL(url),
    document: { cookie: "" },
    localStorage: { clear: () => local.clear() },
    sessionStorage: { clear: () => session.clear() },
    indexedDB: { databases: async () => [...databases].map((name) => ({ name, version: 1 })), deleteDatabase: (name: string) => {
      const request = new EventTarget();
      queueMicrotask(() => {
        if (outcome === "success") databases.delete(name);
        request.dispatchEvent(new Event(outcome));
      });
      return request;
    } },
    caches: { keys: async () => [...caches], delete: async (key: string) => caches.delete(key) },
    navigator: { serviceWorker: { getRegistrations: async () => [...workers].map((w) => ({ unregister: async () => workers.delete(w) })) } },
  });
  return () => [local, session, databases, caches, workers].map((s) => s.size);
}

test("clearing cookies removes only entries rooted at the requested hostname", async () => {
  const b = await start();
  const cookie = (domain: string, name: string, path = "/") => ({ name, value: "synthetic", domain, path, secure: true, hostOnly: !domain.startsWith(".") });
  b.jar.push(
    cookie(".example.test", "sid"),
    cookie("sub.example.test", "sid"),
    cookie(".sub.example.test", "prefs", "/settings"),
    cookie("one.sub.example.test", "sid"),
    cookie("two.example.test", "sid"),
  );
  expect(await b.request("cookies.count", ["sub.example.test"])).toEqual({ value: 2 });
  expect(await b.request("cookies.clear", ["sub.example.test"])).toEqual({ value: { left: 0 } });
  expect(b.jar.map(c => c.domain)).toEqual([".example.test", "one.sub.example.test", "two.example.test"]);
});

test("a page cookie write needs exact readback and distinguishes stored, deleted, and already absent", async () => {
  const b = await start();
  const tab = b.open("https://shop.example.test/account");
  const cookie = { url: tab.doc.url, name: "fixture", value: "synthetic", path: "/receipts", secure: true };
  const storage = { ...cookie, domain: "shop.example.test", hostOnly: true };
  b.jar.push({ ...storage, path: "/" });
  let accept = false;
  tab.doc.world.document = { set cookie(assignment: string) {
    if (!accept) return;
    const i = b.jar.findIndex((c) => c.path === cookie.path);
    const expiry = /(?:^|; )expires=([^;]+)/.exec(assignment)?.[1];
    if (expiry && Date.parse(expiry) <= b.clock.now) {
      if (i !== -1) b.jar.splice(i, 1);
    } else {
      const stored = expiry ? { ...storage, expirationDate: Math.min(Date.parse(expiry) / 1000, 7 * 86400) } : storage;
      if (i < 0) b.jar.push(stored);
      else b.jar[i] = stored;
    }
  } };
  const write = (expirationDate?: number) => b.request("cookies.writeVerified", [tab.id, { ...cookie, expirationDate }, true]);
  expect(await write()).toEqual({ value: { status: "unverified" } });
  accept = true;
  expect(await write()).toEqual({ value: { status: "stored" } });
  expect(await write(30 * 86400)).toEqual({ value: { status: "stored", expirationDate: 7 * 86400 } });
  await b.clock.advance(1_000);
  expect(await write(1)).toEqual({ value: { status: "deleted" } });
  expect(await write(1)).toEqual({ value: { status: "absent" } });
  expect(b.jar).toEqual([{ ...storage, path: "/" }]);
});

test("a cookie write to a page that already moved does not touch the new origin", async () => {
  const b = await start();
  const tab = b.open("https://other.example.test/");
  let wrote = false;
  tab.doc.world.document = { set cookie(_value: string) { wrote = true; } };
  expect(await b.request("cookies.writeVerified", [tab.id, { url: "https://shop.example.test/", name: "fixture", value: "synthetic", path: "/" }, true])).toEqual({ value: { status: "tab_changed" } });
  expect(wrote).toBe(false);
});

test("a cookie for an explicit different origin is verified in storage, never written to the current page", async () => {
  const b = await start();
  const tab = b.open("https://other.example.test/");
  const cookie = { url: "https://shop.example.test/", name: "fixture", value: "synthetic", path: "/", secure: true };
  expect(await b.request("cookies.writeVerified", [tab.id, cookie, false])).toEqual({ value: { status: "stored" } });
  expect(b.jar).toMatchObject([{ domain: "shop.example.test", name: "fixture", value: "synthetic", hostOnly: true }]);
  tab.incognito = true;
  expect(await b.request("cookies.writeVerified", [tab.id, { ...cookie, value: "private" }, false])).toEqual({ value: { status: "store_unavailable" } });
  expect(b.jar).toMatchObject([{ domain: "shop.example.test", name: "fixture", value: "synthetic", hostOnly: true }]);
});

test("the cookie store refuses to clear when a related tab has opened", async () => {
  const b = await start();
  b.jar.push({ domain: ".example.test", name: "sid", value: "synthetic", path: "/", secure: true });
  b.open("https://child.example.test/");

  const answer = await b.request("cookies.clear", ["example.test"]);

  expect(b.jar.map(cookie => cookie.name)).toEqual(["sid"]);
  expect(answer.error).toContain("still open");
});

test("clearing a page's storage empties its origin's local and session storage, databases, caches, and service workers", async () => {
  const b = await start();
  const tab = b.open("https://www.tiktok.com/signup");
  const sizes = stored(tab.doc.world, "https://www.tiktok.com");
  expect(await b.request("storage.clear", [tab.id, "https://www.tiktok.com"])).toEqual({ value: { origin: "https://www.tiktok.com", databases: ["deleted"] } });
  expect(sizes()).toEqual([0, 0, 0, 0, 0]);
});

test.each(["blocked", "error"])("storage clear reports a database that returns %s without claiming it was removed", async (outcome) => {
  const b = await start();
  const tab = b.open("https://store.example.test/");
  const sizes = stored(tab.doc.world, tab.doc.url, outcome);
  const result = await b.request("storage.clear", [tab.id, "https://store.example.test"]);
  expect(result.value).toBeUndefined();
  expect(result.error).toContain(outcome === "blocked" ? "1 blocked" : "1 failed");
  if (outcome === "blocked") expect(result.error).toContain("close the tab holding the database open");
  expect(sizes()).toEqual([0, 0, 1, 0, 0]);
});

test("a clear against an old origin leaves the current document's storage intact", async () => {
  const b = await start();
  const tab = b.open("https://other.example.test/");
  const sizes = stored(tab.doc.world, "https://other.example.test/");

  const answer = await b.request("storage.clear", [tab.id, "https://chosen.example.test"]);

  expect(sizes()).toEqual([1, 1, 1, 1, 1]);
  expect(answer.error).toContain("the tab is no longer on the requested origin");
});

// 10-05: an OAuth consent tab an agent raised in its own window closed as
// its turn ended, while he was authorizing in it (01a10ea8).
test.each(["idle", "owned"])("an %s close leaves an agent's tab he has in front, and takes it once he is in another window", async (only) => {
  const b = await start();
  const his = b.open("https://example.org/");
  b.focus(his);
  const made = b.request("windows.open", ["http://127.0.0.1:37334/space?id=1&name=agent", { width: 1001, height: 777 }]);
  await b.clock.advance(0);
  const { windowId } = (await made).value as { windowId: number };
  const consent = b.open("https://claude.ai/oauth/authorize", true, windowId);
  await b.own(consent);
  b.focus(consent);
  await b.clock.advance(0);
  expect(await b.request("tabs.close", [consent.id, only])).toEqual({ value: { ok: false, front: true } });
  b.focus(his);
  await b.clock.advance(0);
  expect(await b.request("tabs.close", [consent.id, only])).toEqual({ value: { ok: true } });
});

test.each([
  ["text", { tagName: "INPUT", value: "draft", defaultValue: "" }],
  ["textarea", { tagName: "TEXTAREA", value: "draft", defaultValue: "" }],
  ["checkbox", { tagName: "INPUT", type: "checkbox", checked: true, defaultChecked: false }],
  ["selection", { tagName: "SELECT", options: [{ selected: false, defaultSelected: true }, { selected: true, defaultSelected: false }] }],
  ["editable", { isContentEditable: true, textContent: "draft" }],
])("automatic cleanup preserves an unsent %s without returning its contents", async (_kind, field) => {
  const b = await start();
  const tab = b.open("https://fixture.example/form"); await b.own(tab);
  tab.doc.world.document = { querySelectorAll: () => [field] };
  const result = await b.request("tabs.close", [tab.id, "owned"]);
  const listing = await b.request("tabs.list", []);
  expect({ result, count: (listing.value as unknown[]).length }).toEqual({ result: { value: { ok: false, protected: "form" } }, count: 1 });
});

test("automatic cleanup closes an untouched select whose browser default is its first option", async () => {
  const b = await start();
  const tab = b.open("https://fixture.example/select"); await b.own(tab);
  tab.doc.world.document = { querySelectorAll: () => [{ tagName: "SELECT", options: [{ selected: true, defaultSelected: false }, { selected: false, defaultSelected: false }] }] };
  expect(await b.request("tabs.close", [tab.id, "idle"])).toEqual({ value: { ok: true } });
  expect(((await b.request("tabs.list", [])).value as unknown[]).length).toBe(0);
});

test("idle cleanup closes a clean top frame despite an unreadable third-party frame", async () => {
  const b = await start();
  const tab = b.open("https://fixture.example/"); await b.own(tab);
  b.frame(tab, 2, "https://other.example/frame").unreadable = true;
  expect(await b.request("tabs.close", [tab.id, "idle"])).toEqual({ value: { ok: true } });
  expect((await b.request("tabs.list", [])).value).toEqual([]);
});

test("idle cleanup still preserves a readable subframe's unsent form", async () => {
  const b = await start();
  const tab = b.open("https://fixture.example/"); await b.own(tab);
  b.frame(tab, 2, "https://other.example/frame").world.document = {
    querySelectorAll: () => [{ tagName: "INPUT", value: "draft", defaultValue: "" }],
  };
  expect(await b.request("tabs.close", [tab.id, "idle"])).toEqual({ value: { ok: false, protected: "form" } });
});

test("idle cleanup closes an untouched background tab whose site changed a form value", async () => {
  const b = await start();
  const tab = b.open("https://fixture.example/"); await b.own(tab);
  await b.report(tab, tab.doc);
  tab.doc.input.fire({ isTrusted: false });
  tab.doc.world.document = { querySelectorAll: () => [{ tagName: "INPUT", value: "prefilled", defaultValue: "" }] };
  expect(await b.request("tabs.close", [tab.id, "idle", false])).toEqual({ value: { ok: true } });
  expect((await b.request("tabs.list", [])).value).toEqual([]);
});

test("idle cleanup preserves a real form edit in a tab the agent did not touch", async () => {
  const b = await start();
  const tab = b.open("https://fixture.example/"); await b.own(tab);
  await b.report(tab, tab.doc);
  tab.doc.world.document = { querySelectorAll: () => [{ tagName: "INPUT", value: "draft", defaultValue: "" }] };
  tab.doc.input.fire({ isTrusted: true });
  expect(await b.request("tabs.close", [tab.id, "idle", false])).toEqual({ value: { ok: false, protected: "form" } });
});

test("idle cleanup preserves a tab whose unreadable embedded frame has focus", async () => {
  const b = await start();
  const tab = b.open("https://fixture.example/"); await b.own(tab);
  b.frame(tab, 2, "https://other.example/frame").unreadable = true;
  tab.doc.world.document = { querySelectorAll: () => [], activeElement: { localName: "iframe" } };
  expect(await b.request("tabs.close", [tab.id, "idle"])).toEqual({ value: { ok: false, protected: "unreadable" } });
});

test("an untouched idle tab still needs ownership and must not be in front", async () => {
  const b = await start();
  const tab = b.open("https://fixture.example/");
  expect(await b.request("tabs.close", [tab.id, "idle", false])).toEqual({ value: { ok: false } });
  await b.own(tab);
  b.focus(tab);
  expect(await b.request("tabs.close", [tab.id, "idle", false])).toEqual({ value: { ok: false, front: true } });
});

test("automatic cleanup preserves a page Safari will not let it inspect", async () => {
  const b = await start();
  const tab = b.open("https://fixture.example/blocked"); await b.own(tab);
  tab.doc.shut = true;
  expect(await b.request("tabs.close", [tab.id, "owned"])).toEqual({ value: { ok: false, protected: "unreadable" } });
  expect(((await b.request("tabs.list", [])).value as unknown[]).length).toBe(1);
});

test("automatic cleanup never replaces a page with a blank page when Safari refuses its close", async () => {
  const b = await start();
  const tab = b.open("https://fixture.example/result"); await b.own(tab); b.holdClose(tab);
  const result = b.request("tabs.close", [tab.id, "idle"]);
  await b.clock.advance(15000);
  expect(await result).toMatchObject({ error: expect.stringContaining("Safari did not close the tab") });
  expect(tab.doc.url).toBe("https://fixture.example/result");
});

// 10-07: each size an agent asked for split its tab out of its window into
// one that named no agent, and the user saw one agent's work in two
// windows.
test("sizing a tab in its agent's window sizes that window, and the tab stays in it", async () => {
  const b = await start();
  const his = b.open("https://example.org/");
  b.size(1, 390, 844);
  const made = b.request("windows.open", ["http://127.0.0.1:37334/space?id=1&name=agent", { width: 1001, height: 777 }]);
  await b.clock.advance(0);
  const { windowId, tabId: marker } = (await made).value as { windowId: number; tabId: number };
  const tab = b.open("https://example.com/", true, windowId);
  await b.own(tab);
  const sized = await b.request("window.resizeOwned", [tab.id, { width: 390, height: 844 }, { windowId, tabs: [marker, tab.id] }]);
  expect(tab.window).toBe(windowId);
  expect(sized.value).toMatchObject({ windowId, size: { width: 390, height: 844 } });
  expect([b.sizeOf(windowId), b.sizeOf(his.window ?? 1)]).toEqual([{ width: 390, height: 844 }, { width: 390, height: 844 }]);
});

test.each([false, true])("requesting an owned window's current size in WebKit=%s returns after one viewport sample", async (webkit) => {
  const b = await start(undefined, undefined, undefined, webkit);
  const windowId = await b.agentWindow();
  const marker = ((await b.request("tabs.list", [])).value as { id: number; windowId: number }[]).find((page) => page.windowId === windowId)!.id;
  const tab = b.open("https://fixture.example/", true, windowId);
  await b.own(tab);
  b.size(windowId, 390, 844);
  let samples = 0;
  const viewport = { w: 390, h: webkit ? 844 : 824 };
  tab.doc.does = () => (samples++, { url: tab.doc.url, viewport });
  const sized = b.request("window.resizeOwned", [tab.id, { width: 390, height: 844 }, { windowId, tabs: [marker, tab.id] }]);
  await b.clock.advance(1000);
  expect((await sized).value).toMatchObject({ ok: true, size: { width: 390, height: 844 }, viewport });
  expect(samples).toBe(1);
});

test("WebKit tab listing uses one inventory without asking the browser for windows again", async () => {
  const b = await start(undefined, undefined, undefined, true);
  const his = b.open("https://his.example/");
  b.focus(his);
  const agentWindow = await b.agentWindow();
  const working = b.open("https://fixture.example/", true, agentWindow);
  b.focus(working);
  const windows = { ...b.windowReads };
  const inventories = b.inventoryReads();
  const rows = (await b.request("tabs.list", [])).value as { id: number }[];
  expect(rows.find((tab) => tab.id === his.id)).toMatchObject({ url: his.doc.url, front: true });
  expect(rows.find((tab) => tab.id === working.id)).toMatchObject({ url: working.doc.url, shown: true });
  expect(b.inventoryReads() - inventories).toBe(1);
  expect(b.windowReads).toEqual(windows);
});

test("resizing a verified window refuses when an unrelated tab joined it", async () => {
  const b = await start();
  const made = b.request("windows.open", ["http://127.0.0.1:37334/space?id=1&name=agent", { width: 1001, height: 777 }]);
  await b.clock.advance(0);
  const { windowId, tabId: marker } = (await made).value as { windowId: number; tabId: number };
  const tab = b.open("https://example.test/", true, windowId);
  await b.own(tab);
  const claim = { windowId, tabs: [marker, tab.id] };
  const other = b.open("https://unrelated.example/", true, windowId);
  expect((await b.request("window.resizeOwned", [tab.id, { width: 390, height: 844 }, claim])).error).toContain("changed tabs");
  expect([tab.window, other.window, b.sizeOf(windowId)]).toEqual([windowId, windowId, { width: 1001, height: 777 }]);
});

test("resizing preserves the receipt if another tab joins between browser updates", async () => {
  const b = await start();
  const made = b.request("windows.open", ["http://127.0.0.1:37334/space?id=1&name=agent", { width: 1001, height: 777 }]);
  await b.clock.advance(0);
  const { windowId, tabId: marker } = (await made).value as { windowId: number; tabId: number };
  const tab = b.open("https://example.test/", true, windowId);
  await b.own(tab);
  const claim = { windowId, tabs: [marker, tab.id] };
  b.nextResize((id) => { b.open("https://another-task.example/", true, id); });
  const answer = await b.request("window.resizeOwned", [tab.id, { width: 390, height: 844 }, claim]);
  expect(answer.value).toMatchObject({ ok: false, windowId, size: { width: 390, height: 844 }, missed: expect.stringContaining("no further resize") });
  expect(b.sizeOf(windowId)).toEqual({ width: 390, height: 844 });
});

// 11-29: Safari opened every agent window on the Agents display at
// 2560 by 1410, 15 windows at once, and the real click that found its
// window by size found another.
test("an agent's window Safari opened at another size is set to the size asked", async () => {
  const b = await start();
  b.openWindowsAt(2560, 1410);
  const sizes: unknown[] = [];
  for (const id of [1, 2]) {
    const made = b.request("windows.open", [`http://127.0.0.1:37334/space?id=${id}&name=agent`, { width: 1001, height: 777 }]);
    await b.clock.advance(0);
    const { windowId, size } = (await made).value as { windowId: number; size: unknown };
    sizes.push([size, b.sizeOf(windowId)]);
  }
  expect(sizes).toEqual([
    [{ width: 1001, height: 777 }, { width: 1001, height: 777 }],
    [{ width: 1001, height: 777 }, { width: 1001, height: 777 }],
  ]);
});

// 11-29: check-live sized a tab beside its agent's page to 420 by 380, and
// the tab went to a window of its own.
test("a tab sized out of its agent's window gets a window of its own at the size asked", async () => {
  const b = await start();
  const made = b.request("windows.open", ["http://127.0.0.1:37334/space?id=1&name=agent", { width: 1001, height: 777 }]);
  await b.clock.advance(0);
  const { windowId } = (await made).value as { windowId: number };
  const tab = b.open("https://example.com/", true, windowId);
  await b.own(tab);
  const sized = b.request("window.resizeOwned", [tab.id, { width: 420, height: 380 }, { windowId }]);
  await b.clock.advance(1000);
  expect((await sized).value).toMatchObject({ size: { width: 420, height: 380 } });
  expect([tab.window === windowId, b.sizeOf(tab.window ?? 1)]).toEqual([false, { width: 420, height: 380 }]);
});

// Through 10-16 a page silent to a ping held each request to it for the
// ping's 5 s and more, 807 times, one tab 39 times.
test("a page that answered nothing fails the next request to it within a second and answers again once it is free", async () => {
  const b = await start();
  const tab = b.open("https://example.com/");
  tab.doc.held = true;
  let first: Answer | undefined;
  b.ask(tab, "tabInfo").then((a) => { first = a; });
  await b.clock.advance(10_000);
  let again: Answer | undefined;
  b.ask(tab, "tabInfo").then((a) => { again = a; });
  await b.clock.advance(1000);
  expect([first?.error, again?.error]).toEqual([
    expect.stringContaining("did not answer"),
    expect.stringContaining("did not answer"),
  ]);
  tab.doc.held = false;
  const free = b.ask(tab, "tabInfo");
  await b.clock.advance(0);
  expect((await free).value).toEqual({ url: "https://example.com/" });
});

// 10-13 and 10-16: tab lists came in storms, each waiting out the daemon's
// limit.
test("a tab list whose front window Safari will not tell answers within its limit, its tabs marked partial, and a close leaves the tab", async () => {
  const b = await start();
  const tab = b.open("https://example.com/");
  await b.own(tab);
  b.focus(tab);
  b.stallWindows();
  const listed = b.request("tabs.list", []);
  const closed = b.request("tabs.close", [tab.id, "idle"]);
  await b.clock.advance(2500);
  expect([await listed, await closed]).toEqual([
    { value: [{ id: tab.id, url: "https://example.com/", title: "", active: true, windowId: 1, partial: "windows.getAll" }] },
    { value: { ok: false, front: true } },
  ]);
});

// 10-20: Safari left the extension's local storage unanswered past 2.5 s,
// again and again for two minutes, and each tab list waited it out naming
// no front tab, so tab: "front" failed (journal: slow-phase
// storage.local.get).
test("a tab list names his front tab, not the agent window Safari shows, while Safari's local storage does not answer", async () => {
  const b = await start();
  const his = b.open("https://example.org/");
  b.focus(his);
  const made = b.request("windows.open", ["http://127.0.0.1:37334/space?id=1&name=agent", { width: 1001, height: 777 }]);
  await b.clock.advance(0);
  const { windowId } = (await made).value as { windowId: number };
  const agents = b.open("https://example.com/", true, windowId);
  b.focus(agents);
  b.stallStorage();
  b.windowReads.all = 0;
  b.windowReads.last = 0;
  const listed = b.request("tabs.list", []);
  await b.clock.advance(2500);
  const { value } = await listed;
  expect(b.windowReads).toEqual({ all: 1, last: 1 });
  expect((value as { active: boolean }[]).filter((t) => t.active)).toEqual([
    { id: his.id, url: "https://example.org/", title: "", active: true, windowId: 1, front: true },
    { id: agents.id, url: "https://example.com/", title: "", active: true, windowId, shown: true },
  ]);
});

// Safari may stop the extension's background page and start it again.
test("a new background page still leaves the agent windows the last one made out of his front tab", async () => {
  const local = new Map<string, unknown>();
  const before = await start(local);
  const made = before.request("windows.open", ["http://127.0.0.1:37334/space?id=1&name=agent", { width: 1001, height: 777 }]);
  await before.clock.advance(0);
  const { windowId } = (await made).value as { windowId: number };
  const b = await start(local);
  const his = b.open("https://example.org/");
  const agents = b.open("https://example.com/", true, windowId);
  b.focus(his);
  b.focus(agents);
  await b.clock.advance(0);
  const { value } = await b.request("tabs.list", []);
  expect((value as { active: boolean }[]).filter((t) => t.active)).toEqual([
    { id: his.id, url: "https://example.org/", title: "", active: true, windowId: 1, front: true },
    { id: agents.id, url: "https://example.com/", title: "", active: true, windowId, shown: true },
  ]);
});

test("a background page whose first read of the agent windows Safari leaves unanswered still leaves them out of his front tab", async () => {
  const local = new Map<string, unknown>();
  const before = await start(local);
  const made = before.request("windows.open", ["http://127.0.0.1:37334/space?id=1&name=agent", { width: 1001, height: 777 }]);
  await before.clock.advance(0);
  const { windowId } = (await made).value as { windowId: number };
  const b = await start(local, { key: "agentWindows" });
  const his = b.open("https://example.org/");
  const agents = b.open("https://example.com/", true, windowId);
  b.focus(his);
  b.focus(agents);
  await b.clock.advance(2500);
  const listed = b.request("tabs.list", []);
  await b.clock.advance(2500);
  const { value } = await listed;
  expect((value as { active: boolean }[]).filter((t) => t.active)).toEqual([
    { id: his.id, url: "https://example.org/", title: "", active: true, windowId: 1, front: true },
    { id: agents.id, url: "https://example.com/", title: "", active: true, windowId, shown: true },
  ]);
});

// A read Safari refuses is no answer either: lists taken as empty in its
// place would be written back by the next change.
test("a background page whose first read of the agent windows Safari refuses keeps them through its next change", async () => {
  const local = new Map<string, unknown>();
  const before = await start(local);
  const made = before.request("windows.open", ["http://127.0.0.1:37334/space?id=1&name=agent", { width: 1001, height: 777 }]);
  await before.clock.advance(0);
  const { windowId } = (await made).value as { windowId: number };
  const b = await start(local, { key: "agentWindows", refused: true });
  b.close(b.open("https://example.net/", true, 2), true);
  await b.clock.advance(2500);
  const c = await start(local);
  const his = c.open("https://example.org/");
  const agents = c.open("https://example.com/", true, windowId);
  c.focus(his);
  c.focus(agents);
  await c.clock.advance(0);
  const { value } = await c.request("tabs.list", []);
  expect((value as { active: boolean }[]).filter((t) => t.active)).toEqual([
    { id: his.id, url: "https://example.org/", title: "", active: true, windowId: 1, front: true },
    { id: agents.id, url: "https://example.com/", title: "", active: true, windowId, shown: true },
  ]);
});

test("a background page Safari never gives the window lists asks for them less and less often", async () => {
  const b = await start(new Map(), { key: "agentWindows", times: Infinity });
  await b.clock.advance(600_000);
  expect(b.localReads.filter((keys) => [keys].flat().includes("agentWindows")).length).toBeLessThanOrEqual(30);
});

// S99: seven window calls answered the viewport from before the resize,
// and the agent reloaded pages and measured innerWidth to be sure.
test("sizing a window answers the viewport the page lays out at once it has", async () => {
  const b = await start();
  const tab = b.open("https://example.com/");
  // the page lays out at the window's new size 300 ms after Safari sizes it
  let laidOut: number | undefined;
  tab.doc.does = () => {
    const size = b.sizeOf(tab.window ?? 1);
    if (size && laidOut === undefined) laidOut = b.clock.now + 300;
    return { url: "https://example.com/", viewport: { w: size && b.clock.now >= (laidOut ?? Infinity) ? size.width : 1440, h: 900 } };
  };
  await b.own(tab);
  const sized = b.request("window.resizeOwned", [tab.id, { width: 390, height: 844 }, { windowId: tab.window }]);
  await b.clock.advance(1000);
  expect((await sized).value).toMatchObject({ viewport: { w: 390, h: 900 } });
});

// S99PartA: a page's animations stalled in a tab behind another, and the
// agent worked around them by hand before its shots.
test("ordinary screenshots finish finite animations and live screenshots leave them running", async () => {
  const b = await start();
  const tab = b.open("https://example.com/");
  const page = shotPage(tab);
  b.focus(tab);
  await b.request("shot", [tab.id, {}]);
  const settled = page.finished;
  await b.request("shot", [tab.id, { live: true }]);
  expect([settled, page.finished]).toEqual([2, 2]);
});

// On 10-19 SheerID's verification form sat in a frame of its own over
// Adorama's page: a wait for its "Add documents" to go answered at once,
// and extract read the empty dialog around it.
async function sheerid() {
  const b = await start();
  const tab = b.open("https://www.adorama.com/");
  const form = b.frame(tab, 5, "https://services.sheerid.com/verify/");
  form.world.__safariHarnessFrame = "sheerid";
  return { b, tab, form };
}

type WaitSample = { local: { found: true; which?: string } | null; gone: boolean; gate: boolean; children: number; target?: boolean; required?: string[] };

type WaitStateSender = { waitState(tab: Tab, frameId: number, monitor: { wait: string; token: string }, id: string, sample: WaitSample, initial: boolean): void };

function watchPageWait(b: WaitStateSender, tab: Tab, doc: Doc, frameId: number, initial: WaitSample) {
  let sample = initial;
  let misses = 0;
  let watch: { id: string; monitor: { wait: string; token: string } } | undefined;
  const reply = Promise.withResolvers<unknown>();
  const publish = (first: boolean) => {
    if (watch) b.waitState(tab, frameId, watch.monitor, watch.id, sample, first);
  };
  doc.does = (op, msg) => {
    if (op === "waitStop") { reply.resolve({ found: false, meanwhile: ["the page did not change"] }); return { ok: true }; }
    if (op === "waitSample") return misses-- > 0 ? null : msg.args?.[0] === watch?.id ? sample : null;
    if (op !== "wait") return { url: doc.url };
    const monitor = msg.args?.[3] as { wait: string; token: string } | undefined;
    if (!monitor) return frameId === 0 ? { found: initial.gone, already: true } : reply.promise;
    watch = { id: String(msg.args?.[2]), monitor };
    publish(true);
    return reply.promise;
  };
  return {
    update(next: Partial<WaitSample>, announce = true) {
      sample = { ...sample, ...next };
      if (announce) publish(false);
    },
    missNextSample() { misses = 1; },
    fail() { reply.reject(new Error("the frame did not answer")); },
  };
}

test("a visibility wait uses the snapshot reference's frame, never the same ref in the top page", async () => {
  const { b, tab, form } = await sheerid();
  const targets: unknown[] = [];
  tab.doc.does = (op) => {
    if (op === "wait") throw new Error("a frame-pinned wait went to the top page");
    return { ok: true };
  };
  form.does = (op, message) => {
    if (op !== "wait") return { ok: true };
    targets.push(message.args?.[1]);
    return { found: true };
  };
  expect(await b.ask(tab, "wait", [null, { visible: "f5:12" }, "frame-ref"])).toEqual({ value: { found: true } });
  expect(targets).toEqual([{ visible: "12" }]);
});

test("unprefixed visibility waits prefer a hidden top match over an already visible frame match", async () => {
  const { b, tab, form } = await sheerid();
  const top = watchPageWait(b, tab, tab.doc, 0, { target: true, local: null, gone: true, gate: true, children: 1 });
  watchPageWait(b, tab, form, 5, { target: true, local: { found: true }, gone: true, gate: true, children: 0 });
  let answer: Answer | undefined;
  const pending = b.ask(tab, "wait", [null, { visible: "button.go" }]).then((value) => (answer = value));
  await b.clock.advance(0);
  expect(answer).toBeUndefined();
  top.update({ target: false });
  await b.clock.advance(0);
  expect(await pending).toEqual({ value: { found: true } });
});

test("a wait for text to go holds while an embedded frame still shows it, and ends once the frame no longer does", async () => {
  const { b, tab, form } = await sheerid();
  const initial: WaitSample = { local: { found: true }, gone: true, gate: true, children: 1 };
  watchPageWait(b, tab, tab.doc, 0, initial);
  const child = watchPageWait(b, tab, form, 5, { ...initial, gone: false, children: 0 });
  let answer: Answer | undefined;
  void b.ask(tab, "wait", [null, { gone: "Add documents" }]).then((a) => (answer = a));
  await b.clock.advance(0);
  expect(answer).toBeUndefined();
  child.update({ gone: true });
  await b.clock.advance(0);
  expect(answer).toEqual({ value: { found: true } });
});

test("absence checks again after a transient frame read misses without needing another page change", async () => {
  const { b, tab, form } = await sheerid();
  const initial: WaitSample = { local: { found: true }, gone: true, gate: true, children: 1 };
  watchPageWait(b, tab, tab.doc, 0, initial);
  const child = watchPageWait(b, tab, form, 5, { ...initial, children: 0 });
  child.missNextSample();
  let answer: Answer | undefined;
  void b.ask(tab, "wait", [null, { gone: "Loading" }]).then((a) => (answer = a));
  await b.clock.advance(0);
  expect(answer).toBeUndefined();
  await b.clock.advance(250);
  expect(answer?.value).toMatchObject({ found: true });
});

test("absence ignores a frame known to show nothing but still checks visible children", async () => {
  const { b, tab, form } = await sheerid();
  const read = { local: { found: true as const }, gone: true, gate: true, children: 1 };
  let required = ["0"];
  tab.doc.world.__safariHarnessWaitInventory = () => ({ path: "", required, token: tab.doc.world.__safariHarnessFrame });
  form.world.__safariHarnessWaitInventory = () => ({ path: "0", required: [], token: form.world.__safariHarnessFrame });
  const top = watchPageWait(b, tab, tab.doc, 0, { ...read, required });
  watchPageWait(b, tab, form, 5, { ...read, children: 0, required: [], gone: false });
  let answer: Answer | undefined;
  void b.ask(tab, "wait", [null, { gone: "Loading" }]).then((a) => (answer = a));
  await b.clock.advance(0);
  expect(answer).toBeUndefined();
  required = [];
  top.update({ required });
  await b.clock.advance(0);
  expect(answer?.value).toMatchObject({ found: true });
});

test("a look for a later wait still reaches the top page when a frame vanishes", async () => {
  const { b, tab, form } = await sheerid();
  tab.doc.does = () => ({ found: true });
  form.does = () => { throw new Error("the embedded frame left before recording the baseline"); };
  expect(await b.ask(tab, "wait", [null, { look: "baseline" }])).toMatchObject({ value: { found: true } });
});

test("an unreadable frame is not proof of absence; confirmed removal is", async () => {
  const { b, tab, form } = await sheerid();
  const initial: WaitSample = { local: { found: true }, gone: true, gate: true, children: 1 };
  const top = watchPageWait(b, tab, tab.doc, 0, initial);
  const child = watchPageWait(b, tab, form, 5, { ...initial, gone: false, children: 0 });
  let answer: Answer | undefined;
  void b.ask(tab, "wait", [null, { gone: "Add documents" }]).then((a) => (answer = a));
  await b.clock.advance(0);
  child.fail();
  await b.clock.advance(0);
  expect(answer).toBeUndefined();
  b.removeFrame(tab, 5);
  top.update({ children: 0 });
  await b.clock.advance(0);
  expect(answer).toEqual({ value: { found: true } });
});

test("a replaced frame cannot lend its previous evidence to the new document", async () => {
  const { b, tab, form } = await sheerid();
  const initial: WaitSample = { local: { found: true }, gone: true, gate: false, children: 1 };
  const top = watchPageWait(b, tab, tab.doc, 0, initial);
  const child = watchPageWait(b, tab, form, 5, { ...initial, gate: true, children: 0 });
  let answer: Answer | undefined;
  void b.ask(tab, "wait", [null, { gone: "Add documents", quiet: true }]).then((a) => (answer = a));
  await b.clock.advance(0);
  const replacement = b.frame(tab, 5, "https://fixture.test/new");
  const current = watchPageWait(b, tab, replacement, 5, { ...initial, gate: true, gone: false, children: 0 });
  child.update({ local: { found: true, which: "old" } });
  top.update({ gate: true });
  await b.clock.advance(0);
  expect(answer).toBeUndefined();
  current.update({ gone: true });
  await b.clock.advance(0);
  expect(answer).toEqual({ value: { found: true } });
});

test("frame-only text succeeds with a top URL and quiet only while the text still holds", async () => {
  const { b, tab, form } = await sheerid();
  const initial: WaitSample = { local: null, gone: true, gate: false, children: 1 };
  const top = watchPageWait(b, tab, tab.doc, 0, initial);
  const child = watchPageWait(b, tab, form, 5, { ...initial, gate: true, local: { found: true }, children: 0 });
  let answer: Answer | undefined;
  void b.ask(tab, "wait", ["#inside", { text: "Ready", url: "/confirmed", quiet: true }]).then((a) => (answer = a));
  await b.clock.advance(0);
  child.update({ local: null }, false);
  top.update({ gate: true });
  await b.clock.advance(0);
  expect(answer).toBeUndefined();
  child.update({ local: { found: true, which: "Ready" } });
  await b.clock.advance(0);
  expect(answer).toEqual({ value: { found: true, which: "Ready" } });
});

test("a stopped composite wait describes a top redirect by its address, without repeating its query", async () => {
  const b = await start();
  const tab = b.open("https://fixture.test/start?ticket=placeholder");
  const initial: WaitSample = { local: null, gone: true, gate: false, children: 0 };
  watchPageWait(b, tab, tab.doc, 0, initial);
  const reply = b.ask(tab, "wait", [null, { text: "Ready", url: "/finished" }, "redirect"]);
  await b.clock.advance(0);
  const next = new Doc("https://fixture.test/next");
  watchPageWait(b, tab, next, 0, initial);
  b.navigate(tab, next);
  await b.clock.advance(0);
  await b.ask(tab, "waitStop", ["redirect"]);
  await b.clock.advance(0);
  expect((await reply).value).toEqual({ found: false, meanwhile: ["url was: https://fixture.test/start"] });
});

test("a composite wait ends when its tab closes", async () => {
  const { b, tab, form } = await sheerid();
  const initial: WaitSample = { local: null, gone: false, gate: true, children: 1 };
  watchPageWait(b, tab, tab.doc, 0, initial);
  watchPageWait(b, tab, form, 5, { ...initial, children: 0 });
  const reply = b.ask(tab, "wait", [null, { gone: "Add documents" }]);
  await b.clock.advance(0);
  b.close(tab);
  expect((await reply).error).toContain("that tab is gone");
});

test("extract reads an embedded frame shown in what it read, which the page cannot read itself, after the page's own text", async () => {
  const { b, tab, form } = await sheerid();
  tab.doc.does = (op) => (op === "extract"
    ? { url: tab.doc.url, title: "Adorama", text: "", truncated: false, note: 'no line on the page contains "documents" (the page has 0 characters of text)', frames: [{ token: form.world.__safariHarnessFrameLink, name: 'iframe "SheerID Verification Form"' }] }
    : { url: tab.doc.url });
  form.does = () => ({ url: form.url, title: "SheerID", text: "Add documents", truncated: false });
  expect(await b.ask(tab, "extract", [{ query: "documents" }])).toEqual({
    value: { url: tab.doc.url, title: "Adorama", text: 'iframe "SheerID Verification Form":\nAdd documents', truncated: false },
  });
});

// A gather clicks and scrolls each frame it reads too, on the time the call
// gave the top page's gather (ms), not past it.
test("extract that gathers gathers in an embedded frame too, within the call's gather time", async () => {
  const { b, tab, form } = await sheerid();
  tab.doc.does = (op) => (op === "extract" ? { url: tab.doc.url, title: "Adorama", text: "Thread", truncated: false, frames: [{ token: form.world.__safariHarnessFrameLink, name: "frame" }] } : { url: tab.doc.url });
  const asked: { expand?: boolean; scroll?: boolean; ms?: number }[] = [];
  form.does = (op, m) => {
    if (op === "extract") asked.push(m.args?.[0] as { expand?: boolean; scroll?: boolean; ms?: number });
    return { url: form.url, title: "SheerID", text: "Add documents", truncated: false };
  };
  await b.ask(tab, "extract", [{ expand: true, scroll: true, ms: 5000 }]);
  expect(asked).toEqual([expect.objectContaining({ expand: true, scroll: true })]);
  expect(asked[0].ms).toBeGreaterThan(0);
  expect(asked[0].ms).toBeLessThanOrEqual(5000);
});

// The page takes a gather's ms from when it gets the request, and the
// daemon waits ms and 15 s from sending it: a tab that loaded 10 s first
// had the page answer as that wait ran out, losing what it gathered.
test("a gather sent to a tab still loading gets the page's time less the wait for the load", async () => {
  const b = await start();
  const tab = b.open("https://example.com/feed");
  const asked: { ms?: number }[] = [];
  tab.doc.does = (op, m) => {
    if (op === "extract") asked.push(m.args?.[0] as { ms?: number });
    return { url: tab.doc.url, title: "Feed", text: "Post 1", truncated: false };
  };
  b.update(tab, { status: "loading" });
  const answer = b.request("relay", [tab.id, "extract", [{ scroll: true, ms: 25_000 }], 40_000, 0]);
  await b.clock.advance(10_000);
  b.update(tab, { status: "complete" });
  await b.clock.advance(0);
  await answer;
  expect(asked).toHaveLength(1);
  expect(asked[0]?.ms).toBeLessThanOrEqual(15_000);
  expect(asked[0]?.ms).toBeGreaterThan(14_000);
});

// On 10-29 a javadoc frameset's read cut each frame at the limit on its
// own, and ended "â€¦truncated": the marker's UTF-8 read as Windows-1252.
test("extract of a page and its frames answers their text whole, and past a maxBytes cuts it once, sends it whole for the daemon to save, and counts the whole", async () => {
  const { b, tab, form } = await sheerid();
  const own = "a".repeat(15_000);
  const framed = "b".repeat(12_000);
  tab.doc.does = (op) => (op === "extract" ? { url: tab.doc.url, title: "Adorama", text: own, truncated: false, frames: [{ token: form.world.__safariHarnessFrameLink, name: "frame" }] } : { url: tab.doc.url });
  form.does = () => ({ url: form.url, title: "SheerID", text: framed, truncated: false });
  const whole = `${own}\n\nframe:\n${framed}`;
  expect(await b.ask(tab, "extract", [{}])).toEqual({ value: { url: tab.doc.url, title: "Adorama", text: whole, truncated: false } });
  expect(await b.ask(tab, "extract", [{ maxBytes: 20_000, whole: true }])).toEqual({ value: { url: tab.doc.url, title: "Adorama", text: whole, truncated: true, total: whole.length } });
  expect(await b.ask(tab, "extract", [{ maxBytes: 20_000 }])).toEqual({ value: { url: tab.doc.url, title: "Adorama", text: whole.slice(0, 20_000), truncated: true, total: whole.length } });
});

type ShotResult = {
  data: string;
  screens?: number;
  cut?: boolean;
  source: { url: string; title: string; capturedAt: string; width: number; height: number; viewport: { width: number; height: number; devicePixelRatio: number }; crop?: { x: number; y: number; width: number; height: number }; privacy: { masked: number } };
  tiles?: { data: string; region: { x: number; y: number; width: number; height: number } }[];
};

function shotPage(tab: Tab, viewport = { width: 8, height: 6, devicePixelRatio: 1 }, height = 10, regions = [{ x: 2, y: 1, width: 2, height: 2 }]) {
  let y = 0, savedY = 0;
  const page = { protected: false, annotated: false, finished: 0, refusePrepare: false, changeDuringCapture: false, stillsChange: false, still: false, get y() { return y; } };
  const geometry = { get height() { return height; }, set height(value: number) { height = value; }, rounding: 0 };
  tab.doc.title = "Private page";
  const state = () => ({
    ok: true,
    source: { url: tab.doc.url, title: tab.doc.title, viewport },
    page: { x: 0, y, height },
    regions,
    masked: regions.length,
  });
  tab.doc.does = (op, msg) => {
    if (op === "capturePrivacy") {
      const phase = msg.args?.[1];
      if (phase === "start") savedY = y;
      if (phase === "prepare") {
        page.protected = true;
        if (page.refusePrepare) return { error: "screenshot privacy: protected inspection unavailable" };
      }
      if (phase === "check" && page.changeDuringCapture) return { error: "screenshot privacy: the page changed during capture" };
      if (phase === "clear" || phase === "restore") page.protected = false;
      if (phase === "restore") y = savedY;
      return state();
    }
    if (op === "eval") {
      const top = /top:(\d+)/.exec(String(msg.args?.[0]));
      if (top) {
        const offset = Number(top[1]);
        y = Math.min(offset + (offset > 0 ? geometry.rounding : 0), Math.max(0, height - viewport.height));
      }
      return { ok: true, result: y };
    }
    if (op === "locate") return { x: 1, y: 1, width: 4, height: 3, innerWidth: viewport.width, innerHeight: viewport.height };
    if (op === "settle") { page.finished += 2; return { finished: 2 }; }
    if (op === "annotate") page.annotated = msg.args?.[0] === true;
    // the page stops changing once its video and animations are paused
    if (op === "stillPage") {
      page.still = msg.args?.[0] === true;
      if (page.still && page.stillsChange) page.changeDuringCapture = false;
    }
    return { ok: true };
  };
  return Object.assign(page, { geometry });
}

test.each([
  ["viewport", {}],
  ["live", { live: true }],
  ["crop", { ref: "#secret" }],
  ["annotated", { annotate: true }],
  ["full page", { fullPage: true }],
  ["live full page", { fullPage: true, live: true }],
] as const)("%s screenshots remove protected pixels before returning image bytes", async (_name, options) => {
  const b = await start();
  const tab = b.open("https://example.com/private");
  const page = shotPage(tab);
  b.focus(tab);
  b.captureWith(() => `data:image/png;base64,${rasterData(rasterImage(8, 6, (x, y) => x >= 2 && x < 4 && y >= 1 && y < 3 ? 249 : 9))}`);
  const answer = await b.request("shot", [tab.id, { ...options, secrets: ["sentinel"] }]);
  expect(answer.error).toBeUndefined();
  const result = answer.value as ShotResult;
  const image = readRaster(result.data);
  expect(Array.from(image.pixels)).not.toContain(249);
  expect(Array.from(image.pixels)).toContain(9);
  expect(result.source).toMatchObject({ url: tab.doc.url, title: "Private page", width: image.width, height: image.height, privacy: { masked: "fullPage" in options ? 2 : 1 } });
  expect(page.protected).toBe(false);
  expect(page.y).toBe(0);
});

test("a top-document crop still masks protected pixels when an unrelated frame cannot answer", async () => {
  const b = await start();
  const tab = b.open("https://fixture.invalid/");
  shotPage(tab);
  const other = b.frame(tab, 5, "https://embedded.invalid/no-body");
  other.does = () => ({ error: "screenshot privacy: no document body yet" });
  b.focus(tab);
  b.captureWith(() => `data:image/png;base64,${rasterData(rasterImage(8, 6, (x, y) => x >= 2 && x < 4 && y >= 1 && y < 3 ? 249 : 9))}`);
  const shot = await b.request("shot", [tab.id, { ref: "#part" }]);
  expect(shot.error).toBeUndefined();
  expect(Array.from(readRaster((shot.value as ShotResult).data).pixels)).not.toContain(249);
  expect(other.ran).not.toContain("capturePrivacy");
});

test("a failed privacy inspection returns no picture and restores the selected tab", async () => {
  const b = await start();
  const front = b.open("https://example.com/owner");
  const tab = b.open("https://example.com/private");
  const page = shotPage(tab);
  page.refusePrepare = true;
  b.focus(front);
  const answer = await b.request("shot", [tab.id, {}]);
  expect(answer).toEqual({ error: "screenshot privacy: protected inspection unavailable" });
  expect(b.trips).not.toContain("capture");
  expect(page.protected).toBe(false);
  expect(b.active()).toBe(front.id);
});

test("a raw capture exception restores protection and selection without disguising the capture error", async () => {
  const b = await start();
  const front = b.open("https://example.com/owner");
  const tab = b.open("https://example.com/private");
  const page = shotPage(tab);
  b.focus(front);
  b.captureWith(() => { throw new Error("capture refused"); });
  expect(await b.request("shot", [tab.id, { fullPage: true, annotate: true }])).toEqual({ error: "capture refused" });
  expect(page.protected).toBe(false);
  expect(page.y).toBe(0);
  expect(b.active()).toBe(front.id);
  b.captureWith(() => `data:image/png;base64,${rasterData(rasterImage(8, 6, () => 9))}`);
  expect((await b.request("shot", [tab.id, {}])).error).toBeUndefined();
  expect(page.protected).toBe(false);
  expect(b.active()).toBe(front.id);
});

test("a screen with nothing to mask comes back as the picture Safari took, never decoded and encoded again", async () => {
  const b = await start();
  const tab = b.open("https://example.com/plain");
  shotPage(tab, undefined, undefined, []);
  b.focus(tab);
  const taken = rasterData(rasterImage(8, 6, () => 9));
  b.captureWith(() => `data:image/png;base64,${taken}`);
  const answer = await b.request("shot", [tab.id, {}]);
  const result = answer.value as ShotResult;
  expect(result.data).toBe(taken);
  expect(result.source).toMatchObject({ width: 8, height: 6, privacy: { masked: 0 } });
  expect(b.fetched.filter((url) => url.startsWith("data:image/png"))).toEqual([]);
});

test("a page that keeps changing while Safari captures, its video and animations paused, returns no image bytes", async () => {
  const b = await start();
  const tab = b.open("https://example.com/private");
  const page = shotPage(tab);
  b.focus(tab);
  page.changeDuringCapture = true;
  const answer = await b.request("shot", [tab.id, { live: true }]);
  expect(answer.value).toBeUndefined();
  expect(answer.error).toStartWith("screenshot privacy: the page kept changing during capture, even with its video and animations paused");
  expect(page.protected).toBe(false);
  expect(page.still).toBe(false);
});

// SR-6: a shot of a page playing a video failed its check each time.
test("a page that changes while Safari captures is captured again with its video and animations paused, which play again after", async () => {
  const b = await start();
  const tab = b.open("https://example.com/private");
  const page = shotPage(tab);
  b.focus(tab);
  page.changeDuringCapture = true;
  page.stillsChange = true;
  const answer = await b.request("shot", [tab.id, { live: true }]);
  expect(answer.error).toBeUndefined();
  expect(answer.value).toMatchObject({ source: { privacy: { masked: 1 } } });
  expect(page.protected).toBe(false);
  expect(page.still).toBe(false);
});

test("a screenshot refuses another tab's pixels when selection switches away and back during capture", async () => {
  const b = await start();
  const tab = b.open("https://example.com/private");
  const other = b.open("https://example.com/other");
  const page = shotPage(tab);
  b.focus(tab);
  const listeners = b.tabListenerCounts();
  b.captureWith(() => {
    expect(b.active()).toBe(tab.id);
    expect(page.protected).toBe(true);
    expect(page.annotated).toBe(true);
    b.focus(other);
    const pixels = `data:image/png;base64,${rasterData(rasterImage(8, 6, () => 249))}`;
    b.focus(tab);
    return pixels;
  });
  const answer = await b.request("shot", [tab.id, { live: true, annotate: true }]);
  expect(answer.value).toBeUndefined();
  expect(answer.error).toBe("screenshot privacy: the protected tab changed during capture");
  expect(b.active()).toBe(tab.id);
  expect(page.protected).toBe(false);
  expect(page.annotated).toBe(false);
  expect(b.tabListenerCounts()).toEqual(listeners);
});

test("a failed screenshot leaves a newer tab selection alone and removes protection", async () => {
  const b = await start();
  const before = b.open("https://example.com/before");
  const target = b.open("https://example.com/shot");
  const chosen = b.open("https://example.com/chosen");
  const page = shotPage(target);
  b.focus(before);
  const listeners = b.tabListenerCounts();
  b.captureWith(() => {
    expect(b.active()).toBe(target.id);
    b.focus(chosen);
    return `data:image/png;base64,${rasterData(rasterImage(8, 6, () => 9))}`;
  });
  const answer = await b.request("shot", [target.id, { live: true, annotate: true }]);
  expect(answer.value).toBeUndefined();
  expect(answer.error).toBe("screenshot privacy: the protected tab changed during capture");
  expect(b.active()).toBe(chosen.id);
  expect(page.protected).toBe(false);
  expect(page.annotated).toBe(false);
  expect(b.tabListenerCounts()).toEqual(listeners);
});

test("a screenshot still returns protected pixels when another window switches tabs during capture", async () => {
  const b = await start();
  const tab = b.open("https://example.com/private");
  const other = b.open("https://example.com/other", true, 2);
  const next = b.open("https://example.com/next", true, 2);
  const page = shotPage(tab);
  b.focus(other);
  b.focus(tab);
  const listeners = b.tabListenerCounts();
  b.captureWith(() => {
    b.focus(next);
    return `data:image/png;base64,${rasterData(rasterImage(8, 6, () => 9))}`;
  });
  const answer = await b.request("shot", [tab.id, { live: true }]);
  expect(answer.error).toBeUndefined();
  const result = answer.value as ShotResult;
  expect(result.source).toMatchObject({ url: tab.doc.url, privacy: { masked: 1 } });
  expect(Array.from(readRaster(result.data).pixels)).toEqual(Array.from(rasterImage(8, 6, (x, y) => x >= 2 && x < 4 && y >= 1 && y < 3 ? 0 : 9).pixels));
  expect(b.active()).toBe(tab.id);
  expect(b.active(2)).toBe(next.id);
  expect(page.protected).toBe(false);
  expect(b.tabListenerCounts()).toEqual(listeners);
});

test("overlapping tiles preserve the original image and identify every retained raster row", async () => {
  const b = await start();
  const tab = b.open("https://example.com/private");
  shotPage(tab, { width: 4, height: 300, devicePixelRatio: 2 }, 300);
  b.focus(tab);
  b.captureWith(() => `data:image/png;base64,${rasterData(rasterImage(8, 600, (_x, y) => y % 180 + 1))}`);
  const answer = await b.request("shot", [tab.id, { live: true, tiles: true, tileHeight: 256 }]);
  expect(answer.error).toBeUndefined();
  const result = answer.value as ShotResult;
  const original = readRaster(result.data);
  expect(result.source).toMatchObject({ width: 8, height: 600, viewport: { width: 4, height: 300, devicePixelRatio: 2 } });
  expect(result.tiles?.map((tile) => tile.region)).toEqual([
    { x: 0, y: 0, width: 8, height: 256 },
    { x: 0, y: 192, width: 8, height: 256 },
    { x: 0, y: 384, width: 8, height: 216 },
  ]);
  expect(result.tiles?.map((tile) => {
    const image = readRaster(tile.data);
    return { width: image.width, height: image.height, pixels: Array.from(image.pixels) };
  })).toEqual(result.tiles?.map(({ region }) => ({
    width: region.width, height: region.height,
    pixels: Array.from(original.pixels).slice(region.y * original.width, (region.y + region.height) * original.width),
  })));
});

test("full-page captures retain overlapping viewport coverage without claiming extra rows", async () => {
  const b = await start();
  const tab = b.open("https://example.com/private");
  const page = shotPage(tab);
  b.focus(tab);
  b.captureWith(() => `data:image/png;base64,${rasterData(rasterImage(8, 6, (_x, y) => page.y + y + 10))}`);
  const answer = await b.request("shot", [tab.id, { fullPage: true }]);
  expect(answer.error).toBeUndefined();
  const result = answer.value as ShotResult;
  const image = readRaster(result.data);
  expect({ screens: result.screens, cut: result.cut, width: result.source.width, height: result.source.height }).toEqual({ screens: 2, cut: false, width: 8, height: 10 });
  expect(Array.from({ length: image.height }, (_, y) => image.pixels[y * image.width])).toEqual([10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
  expect(page.y).toBe(0);
});

// 11-29: Wikipedia loads images as it scrolls; once the first screen had
// paused the page, the second screen to change failed at once. Each retry
// pauses what plays then, which may have begun on that screen.
test("each screen of a full-page capture that changes once is paused and captured again", async () => {
  const b = await start();
  const tab = b.open("https://example.com/private");
  const page = shotPage(tab);
  const does = tab.doc.does;
  let checks = 0, stills = 0;
  tab.doc.does = (op, msg) => {
    if (op === "stillPage" && msg.args?.[0] === true) stills++;
    return op === "capturePrivacy" && msg.args?.[1] === "check" && ++checks % 2 === 1 ? { error: "screenshot privacy: the page changed during capture" } : does(op, msg);
  };
  b.focus(tab);
  b.captureWith(() => `data:image/png;base64,${rasterData(rasterImage(8, 6, (_x, y) => page.y + y + 10))}`);
  const answer = await b.request("shot", [tab.id, { fullPage: true }]);
  expect(answer.error).toBeUndefined();
  expect({ checks, stills, screens: (answer.value as ShotResult).screens, still: page.still }).toEqual({ checks: 4, stills: 2, screens: 2, still: false });
});

test("full-page capture stitches past scroll rounding without a missing raster row", async () => {
  const b = await start();
  const tab = b.open("https://example.com/rounded");
  const page = shotPage(tab, { width: 4, height: 20, devicePixelRatio: 2 }, 42);
  page.geometry.rounding = 0.5;
  b.focus(tab);
  b.captureWith(() => `data:image/png;base64,${rasterData(rasterImage(8, 40, (_x, y) => page.y * 2 + y + 1))}`);
  const answer = await b.request("shot", [tab.id, { fullPage: true, live: true }]);
  expect(answer.error).toBeUndefined();
  const result = answer.value as ShotResult;
  expect(result).toMatchObject({ cut: false, source: { width: 8, height: 84 } });
  const image = readRaster(result.data);
  expect(Array.from({ length: image.height }, (_, y) => image.pixels[y * image.width])).toEqual(Array.from({ length: 84 }, (_, y) => y + 1));
});

// Until 12-02 a full-page shot stopped at 12 screens and was cut.
test("a full-page capture of a page past 12 screens takes it whole", async () => {
  const b = await start();
  const tab = b.open("https://example.com/long");
  const page = shotPage(tab, undefined, 100);
  b.focus(tab);
  b.captureWith(() => `data:image/png;base64,${rasterData(rasterImage(8, 6, (_x, y) => page.y + y + 10))}`);
  const answer = await b.request("shot", [tab.id, { fullPage: true }]);
  expect(answer.error).toBeUndefined();
  const result = answer.value as ShotResult;
  expect({ cut: result.cut, height: result.source.height, more: (result.screens ?? 0) > 12 }).toEqual({ cut: false, height: 100, more: true });
});

// 11-29: Wikipedia, its tab just in front, went from 6478 to 6083 px tall
// after the first screen of a full shot, and every one failed in Ladybird.
test("a page that changes height during a full-page capture is captured again from its top at its new height", async () => {
  const b = await start();
  const tab = b.open("https://example.com/growing");
  const page = shotPage(tab, { width: 8, height: 20, devicePixelRatio: 1 }, 45);
  b.focus(tab);
  b.captureWith(() => {
    if (page.y > 0) page.geometry.height = 60;
    return `data:image/png;base64,${rasterData(rasterImage(8, 20, (_x, y) => page.y + y + 1))}`;
  });
  const answer = await b.request("shot", [tab.id, { fullPage: true, live: true }]);
  expect(answer.error).toBeUndefined();
  const image = readRaster((answer.value as ShotResult).data);
  expect(Array.from({ length: image.height }, (_, y) => image.pixels[y * image.width])).toEqual(Array.from({ length: 60 }, (_, y) => y + 1));
  expect(page.y).toBe(0);
});

// 11-29: Wikipedia's header is 5 px shorter once scrolled, which moves its
// content up across the first seam, and every full shot of it in Ladybird
// failed as a page that changed size.
test("a page whose content moves as it scrolls is stitched by where its content went", async () => {
  const b = await start();
  const tab = b.open("https://example.com/compact-header");
  const page = shotPage(tab, { width: 8, height: 20, devicePixelRatio: 1 }, 45);
  const shift = () => (page.y > 0 ? 5 : 0);
  const does = tab.doc.does;
  let held = 0;
  tab.doc.does = (op, msg) => {
    if (op === "seam") {
      const y = msg.args?.[0];
      if (typeof y === "number") held = y + shift();
      return { top: held - shift() };
    }
    const answer = does(op, msg);
    if (op === "eval") page.geometry.height = 45 - shift();
    return answer;
  };
  b.focus(tab);
  b.captureWith(() => `data:image/png;base64,${rasterData(rasterImage(8, 20, (_x, y) => page.y + y + shift() + 1))}`);
  const answer = await b.request("shot", [tab.id, { fullPage: true, live: true }]);
  expect(answer.error).toBeUndefined();
  const image = readRaster((answer.value as ShotResult).data);
  expect(Array.from({ length: image.height }, (_, y) => image.pixels[y * image.width])).toEqual(Array.from({ length: 45 }, (_, y) => y + 1));
});

test("full-page capture returns no image when the document keeps changing height", async () => {
  const b = await start();
  const tab = b.open("https://example.com/growing");
  const page = shotPage(tab, { width: 8, height: 20, devicePixelRatio: 1 }, 45);
  b.focus(tab);
  b.captureWith(() => {
    if (page.y > 0) page.geometry.height += 20;
    return `data:image/png;base64,${rasterData(rasterImage(8, 20, () => 9))}`;
  });
  expect(await b.request("shot", [tab.id, { fullPage: true, live: true }])).toEqual({ error: "the page kept changing size during full-page capture" });
  expect(page.y).toBe(0);
});

// 11-29: Safari lays a background tab out at another height until it shows
// it (1358 px hidden, 1320 px shown), and every full shot of a background
// tab failed as a page that changed size. A crop or annotation measured
// there would miss the same way.
function hiddenLayout(active: () => number | undefined, tab: Tab) {
  const does = tab.doc.does;
  tab.doc.does = (op, msg) => {
    const answer = does(op, msg);
    if (active() === tab.id) return answer;
    if (op === "capturePrivacy" && answer?.source) return { ...answer, source: { ...answer.source, viewport: { width: 8, height: 7, devicePixelRatio: 1 } }, page: { ...answer.page, height: 11 } };
    if (op === "locate") return { x: 1, y: 6, width: 4, height: 1, innerWidth: 8, innerHeight: 7 };
    return answer;
  };
}

test("a full-page capture of a background tab measures the page with its tab in front", async () => {
  const b = await start();
  const tab = b.open("https://example.com/private");
  const front = b.open("https://example.com/front");
  const page = shotPage(tab);
  hiddenLayout(() => b.active(), tab);
  b.focus(front);
  b.captureWith(() => `data:image/png;base64,${rasterData(rasterImage(8, 6, (_x, y) => page.y + y + 10))}`);
  const answer = await b.request("shot", [tab.id, { fullPage: true }]);
  expect(answer.error).toBeUndefined();
  const image = readRaster((answer.value as ShotResult).data);
  expect(Array.from({ length: image.height }, (_, y) => image.pixels[y * image.width])).toEqual([10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
  expect(b.active()).toBe(front.id);
});

test("a crop of a background tab locates its target with its tab in front", async () => {
  const b = await start();
  const tab = b.open("https://example.com/private");
  const front = b.open("https://example.com/front");
  shotPage(tab);
  hiddenLayout(() => b.active(), tab);
  b.focus(front);
  b.captureWith(() => `data:image/png;base64,${rasterData(rasterImage(8, 6, () => 9))}`);
  const answer = await b.request("shot", [tab.id, { ref: "#part" }]);
  expect(answer.error).toBeUndefined();
  expect((answer.value as ShotResult).source.crop).toEqual({ x: 1, y: 1, width: 4, height: 3 });
});

// Review, 11-29: a page that changes its address as its tab comes to the
// front (history.pushState) is no longer the page asked for.
test("a full-page capture of a background tab whose address changes as it comes to the front returns no image", async () => {
  const b = await start();
  const tab = b.open("https://example.com/private");
  const front = b.open("https://example.com/front");
  shotPage(tab);
  const does = tab.doc.does;
  tab.doc.does = (op, msg) => {
    const answer = does(op, msg);
    return op === "capturePrivacy" && msg.args?.[1] === "prepare" ? { ...answer, source: { ...answer.source, url: "https://example.com/private#/other" } } : answer;
  };
  b.focus(front);
  b.captureWith(() => `data:image/png;base64,${rasterData(rasterImage(8, 6, () => 9))}`);
  expect(await b.request("shot", [tab.id, { fullPage: true }])).toEqual({ error: "the page changed size or left a gap during full-page capture" });
});

test("a crop reports retained CSS coordinates and raster dimensions at the captured pixel scale", async () => {
  const b = await start();
  const tab = b.open("https://example.com/private");
  shotPage(tab, { width: 8, height: 6, devicePixelRatio: 2 }, 6);
  const does = tab.doc.does;
  tab.doc.does = (op, msg) => op === "locate" ? { x: -1, y: 2, width: 5, height: 8, innerWidth: 8, innerHeight: 6 } : does(op, msg);
  b.focus(tab);
  b.captureWith(() => `data:image/png;base64,${rasterData(rasterImage(16, 12, () => 9))}`);
  const answer = await b.request("shot", [tab.id, { ref: "#part", tiles: true }]);
  expect(answer.error).toBeUndefined();
  const result = answer.value as ShotResult;
  expect(result.source).toMatchObject({ width: 8, height: 8, crop: { x: 0, y: 2, width: 4, height: 4 }, viewport: { width: 8, height: 6, devicePixelRatio: 2 } });
  expect(result.tiles?.map((tile) => tile.region)).toEqual([{ x: 0, y: 0, width: 8, height: 8 }]);
  expect(readRaster(result.data)).toMatchObject({ width: 8, height: 8 });
});

test("a failed frame crop restores only the target frame and its scrolling ancestors", async () => {
  const b = await start();
  const front = b.open("https://fixture.invalid/owner");
  const tab = b.open("https://fixture.invalid/private");
  shotPage(tab);
  const parent = b.frame(tab, 3, "https://outer.invalid/");
  const target = b.frame(tab, 5, "https://inner.invalid/");
  const sibling = b.frame(tab, 8, "https://unrelated.invalid/");
  sibling.does = () => ({ error: "screenshot privacy: no document body yet" });
  tab.doc.world.__safariHarnessFrameLayout = () => ({ path: [], children: [13, 18] });
  parent.world.__safariHarnessFrameLayout = () => ({ path: [0], children: [35] });
  target.world.__safariHarnessFrameLayout = () => ({ path: [0, 0], children: [] });
  sibling.world.__safariHarnessFrameLayout = () => ({ path: [1], children: [] });
  const outside = shotPage({ id: tab.id, doc: parent });
  const inside = shotPage({ id: tab.id, doc: target });
  const box = { x: 1, y: 1, width: 4, height: 3, innerWidth: 8, innerHeight: 6 };
  const scroll = { id: "scroll", op: "eval", args: ["scrollTo({top:4})"] };
  const top = tab.doc.does, outer = parent.does, inner = target.does;
  tab.doc.does = (op, msg) => op === "frameBox" ? box : top(op, msg);
  parent.does = (op, msg) => {
    if (op !== "frameBox") return outer(op, msg);
    outer("eval", scroll);
    return box;
  };
  target.does = async (op, msg) => {
    if (op !== "locate") return inner(op, msg);
    const crop = (msg.args?.[1] as { crop: string }).crop;
    const token = target.world.__safariHarnessFrame;
    expect(await b.message(tab, 5, { __safariHarnessCropFrame: 1, crop, token })).toBe(true);
    inner("eval", scroll);
    outer("eval", scroll);
    return b.message(tab, 5, { __safariHarnessOffset: 1, crop, token, box });
  };
  b.focus(front);
  b.captureWith(() => {
    expect(inside.y).toBe(4);
    expect(outside.y).toBe(4);
    throw new Error("capture refused");
  });
  expect(await b.request("shot", [tab.id, { ref: "f5:1" }])).toEqual({ error: "capture refused" });
  expect(inside.y).toBe(0);
  expect(outside.y).toBe(0);
  expect(sibling.ran).not.toContain("capturePrivacy");
  expect(b.active()).toBe(front.id);
});

test("a screenshot without confirmed protected paint returns no image and restores page selection", async () => {
  const b = await start();
  const front = b.open("https://example.com/owner");
  const tab = b.open("https://example.com/private");
  const page = shotPage(tab);
  const does = tab.doc.does;
  tab.doc.does = (op, msg) => op === "painted" ? { ok: false } : does(op, msg);
  b.focus(front);
  const answer = await b.request("shot", [tab.id, { live: true }]);
  expect(answer).toEqual({ error: "screenshot privacy: the protected page did not paint" });
  expect(b.trips).not.toContain("capture");
  expect(page.protected).toBe(false);
  expect(b.active()).toBe(front.id);
});

test("a protected page that never paints fails closed at the paint deadline and removes its overlay", async () => {
  const b = await start();
  const front = b.open("https://example.com/owner");
  const tab = b.open("https://example.com/private");
  const page = shotPage(tab);
  const does = tab.doc.does;
  tab.doc.does = (op, msg) => op === "painted" ? never() : does(op, msg);
  b.focus(front);
  const pending = b.request("shot", [tab.id, { live: true }]);
  await b.clock.advance(7000);
  expect(await pending).toEqual({ error: "screenshot privacy: the protected page did not paint" });
  expect(b.trips).not.toContain("capture");
  expect(page.protected).toBe(false);
  expect(b.active()).toBe(front.id);
});

const memoryConfig = { enabled: true, sites: ["example.com"], excludedSites: [] };

test("memory waits for an opted-in foreground page and does not let hidden-tab updates cancel it", async () => {
  const b = await start();
  const page = b.open("https://example.com/article");
  const hidden = b.open("https://example.com/background");
  b.focus(page);
  await b.clock.advance(2000);
  expect(b.told.filter((event) => event.op === "memory")).toEqual([]);
  await b.request("memory.configure", [memoryConfig, 1]);
  await b.clock.advance(1000);
  b.update(hidden, { status: "complete" });
  await b.clock.advance(500);
  expect(b.told.filter((event) => event.op === "memory")).toEqual([{ op: "memory", tab: page.id, url: page.doc.url, revision: 1 }]);
  page.doc.does = (op) => op === "memoryPage" ? { url: page.doc.url, title: "Article", body: "The aurora research was published on Tuesday.", visible: true } : { url: page.doc.url };
  expect(await b.request("memory.capture", [page.id, page.doc.url, 1])).toEqual({ value: { url: page.doc.url, title: "Article", body: "The aurora research was published on Tuesday.", visible: true }, error: undefined });
});

test("memory never reads private, excluded, inactive, agent-owned, or agent-driven pages", async () => {
  const b = await start();
  const selected = b.open("https://example.com/article");
  const hidden = b.open("https://example.com/background");
  const privateTab = b.open("https://example.com/private");
  privateTab.incognito = true;
  const owned = b.open("https://example.com/agent");
  await b.own(owned);
  const driven = b.open("https://example.com/driven");
  await b.ask(driven, "tabInfo");
  await b.request("memory.configure", [memoryConfig, 1]);
  for (const tab of [privateTab, owned, driven]) {
    b.focus(tab);
    expect(await b.request("memory.capture", [tab.id, tab.doc.url, 1])).toEqual({ value: { skipped: true }, error: undefined });
    expect(tab.doc.ran).not.toContain("memoryPage");
  }
  b.focus(selected);
  expect(await b.request("memory.capture", [hidden.id, hidden.doc.url, 1])).toEqual({ value: { skipped: true }, error: undefined });
  await b.request("memory.configure", [{ ...memoryConfig, excludedSites: ["example.com"] }, 2]);
  expect(await b.request("memory.capture", [selected.id, selected.doc.url, 2])).toEqual({ value: { skipped: true }, error: undefined });
  expect(selected.doc.ran).not.toContain("memoryPage");
  expect(hidden.doc.ran).not.toContain("memoryPage");
});

test("memory refuses background Safari and changed URLs without reading the page", async () => {
  const b = await start();
  const tab = b.open("https://example.com/article");
  b.focus(tab);
  await b.request("memory.configure", [memoryConfig, 1]);
  b.unfocus();
  expect(await b.request("memory.capture", [tab.id, tab.doc.url, 1])).toEqual({ value: { skipped: true }, error: undefined });
  b.focus(tab);
  expect(await b.request("memory.capture", [tab.id, "https://example.com/before", 1])).toEqual({ value: { skipped: true }, error: undefined });
  expect(tab.doc.ran).not.toContain("memoryPage");
});

test("a pause while the page is being read discards its content and cancels collection", async () => {
  const b = await start();
  const tab = b.open("https://example.com/article");
  b.focus(tab);
  await b.request("memory.configure", [memoryConfig, 1]);
  const held = Promise.withResolvers<{ url: string; title: string; body: string; visible: boolean }>();
  tab.doc.does = (op) => op === "memoryPage" ? held.promise : { url: tab.doc.url };
  const reading = b.request("memory.capture", [tab.id, tab.doc.url, 1]);
  await settle();
  await b.request("memory.configure", [{ ...memoryConfig, enabled: false }, 2]);
  held.resolve({ url: tab.doc.url, title: "Article", body: "Discard this captured text.", visible: true });
  expect(await reading).toEqual({ value: { skipped: true }, error: undefined });
  await b.clock.advance(2000);
  expect(b.told.filter((event) => event.op === "memory")).toEqual([]);
});

test("forget resynchronization does not immediately recapture the page and disconnection clears consent", async () => {
  const b = await start();
  const tab = b.open("https://example.com/article");
  b.focus(tab);
  await b.request("memory.configure", [memoryConfig, 1]);
  await b.request("memory.configure", [memoryConfig, 2, false]);
  await b.clock.advance(2000);
  expect(b.told.filter((event) => event.op === "memory")).toEqual([]);
  b.disconnect();
  await b.clock.advance(500);
  await b.reconnect();
  b.focus(tab);
  b.update(tab, { status: "complete" });
  await b.clock.advance(2000);
  expect(await b.request("memory.capture", [tab.id, tab.doc.url, 2])).toEqual({ value: { skipped: true }, error: undefined });
  expect(tab.doc.ran).not.toContain("memoryPage");
});

test("memory does not collect a document that Safari reports as hidden", async () => {
  const b = await start();
  const tab = b.open("https://example.com/article");
  b.focus(tab);
  await b.request("memory.configure", [memoryConfig, 1]);
  tab.doc.does = (op) => op === "memoryPage" ? { url: tab.doc.url, title: "Article", body: "Hidden page content.", visible: false } : { url: tab.doc.url };
  expect(await b.request("memory.capture", [tab.id, tab.doc.url, 1])).toEqual({ value: { skipped: true }, error: undefined });
});

test("forget during the foreground eligibility check cannot send a stale memory notification", async () => {
  const b = await start();
  const tab = b.open("https://example.com/article");
  b.focus(tab);
  await b.request("memory.configure", [memoryConfig, 1]);
  const held = b.holdFocusRead();
  await b.clock.advance(1500);
  await held.entered;
  await b.request("memory.configure", [memoryConfig, 2, false]);
  held.release();
  await settle();
  expect(b.told.filter((event) => event.op === "memory")).toEqual([]);
  b.update(tab, { status: "complete" });
  await b.clock.advance(1500);
  expect(b.told.filter((event) => event.op === "memory")).toEqual([{ op: "memory", tab: tab.id, url: tab.doc.url, revision: 2 }]);
});

test("research reads do not enable personal capture and strip candidates when independent permission is off", async () => {
  const b = await start();
  const tab = b.open("https://example.com/research");
  const memorySource = { url: tab.doc.url, title: "Research", body: "A public research article contains useful scientific findings.", partial: false };
  tab.doc.does = () => ({ url: tab.doc.url, title: "Research", text: memorySource.body, memorySource });
  await b.request("memory.configure", [{ enabled: false, researchEnabled: false, sites: [], excludedSites: [] }, 1]);
  expect((await b.ask(tab, "extract", [{ memoryResearch: true }])).value).not.toHaveProperty("memorySource");
  await b.request("memory.configure", [{ enabled: false, researchEnabled: true, sites: [], excludedSites: [] }, 2]);
  expect((await b.ask(tab, "extract", [{}])).value).toHaveProperty("memorySource", memorySource);
  await b.clock.advance(2000);
  expect(b.told.filter((event) => event.op === "memory")).toEqual([]);
});

test.each(["private", "excluded", "account", "signed"] as const)("research rejects a %s source before it can reach daemon receipts", async (kind) => {
  const b = await start();
  const tab = b.open(kind === "account" ? "https://example.com/account" : kind === "signed" ? "https://example.com/research?X-Amz-Signature=fixture-grant" : "https://example.com/research");
  tab.incognito = kind === "private";
  const memorySource = { url: tab.doc.url, title: "Research", body: "A source that must not become a saved public research observation.", partial: false };
  tab.doc.does = () => ({ url: tab.doc.url, text: memorySource.body, memorySource });
  await b.request("memory.configure", [{ enabled: false, researchEnabled: true, sites: [], excludedSites: kind === "excluded" ? ["example.com"] : [] }, 1]);
  expect((await b.ask(tab, "extract", [{}])).value).not.toHaveProperty("memorySource");
});

test("forgetting while a research read is pending prevents the old source from reaching receipts", async () => {
  const b = await start();
  const tab = b.open("https://example.com/research");
  const held = Promise.withResolvers<unknown>();
  tab.doc.does = () => held.promise;
  await b.request("memory.configure", [{ enabled: false, researchEnabled: true, sites: [], excludedSites: [] }, 1]);
  const reading = b.ask(tab, "extract", [{}]);
  await settle();
  await b.request("memory.configure", [{ enabled: false, researchEnabled: true, sites: [], excludedSites: [] }, 2, false]);
  held.resolve({ url: tab.doc.url, text: "A previously read public source must not survive forgetting.", memorySource: {
    url: tab.doc.url, title: "Research", body: "A previously read public source must not survive forgetting.", partial: false,
  } });
  expect((await reading).value).not.toHaveProperty("memorySource");
});

test("a same-world extension reload handles a restored page and a popup once without losing its old IDs", async () => {
  const page = new EventTarget();
  const document = new EventTarget();
  const world: Record<string, unknown> = {};
  const messages: unknown[] = [];
  const startScript = new Function("window", "browser", "document", "addEventListener", START);
  const run = () => startScript(world, { runtime: { sendMessage: async (m: unknown) => { messages.push(m); return { tab: 7, window: 3 }; } } },
    document, page.addEventListener.bind(page));
  run();
  await settle();
  expect([world.__safariHarnessTab, world.__safariHarnessWindow]).toEqual([7, 3]);
  run();
  await settle();
  expect([world.__safariHarnessTab, world.__safariHarnessWindow, messages.length]).toEqual([7, 3, 1]);
  page.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
  document.dispatchEvent(new CustomEvent("__sh_popup", { detail: "https://fixture.invalid/popup" }));
  expect(messages).toEqual([
    { __safariHarnessStart: 1 },
    { __safariHarnessStart: 1 },
    { __safariHarnessPopup: 1, url: "https://fixture.invalid/popup" },
  ]);
});

test("wait with look bounds slow embedded frames to FRAMES_MS instead of waiting the full timeout", async () => {
  const { b, tab, form } = await sheerid();
  tab.doc.does = () => ({ found: true });
  form.does = () => never();
  let answer: Answer | undefined;
  void b.ask(tab, "wait", [null, { look: "baseline" }]).then((a) => (answer = a));
  await b.clock.advance(499);
  expect(answer).toBeUndefined();
  await b.clock.advance(1);
  expect(answer).toEqual({ value: { found: true } });
});

test("watchFrameConditions finish check is not starved when a refresh retry timer is already pending", async () => {
  const { b, tab, form } = await sheerid();
  const late = b.frame(tab, 6, "https://other.invalid/frame");
  const initial: WaitSample = { local: { found: true }, gone: true, gate: true, children: 2 };
  const top = watchPageWait(b, tab, tab.doc, 0, initial);
  const child = watchPageWait(b, tab, form, 5, { ...initial, gone: false, children: 0 });
  const failing = watchPageWait(b, tab, late, 6, { ...initial, gone: true, children: 0 });
  let answer: Answer | undefined;
  void b.ask(tab, "wait", [null, { gone: "Loading" }]).then((a) => (answer = a));
  await b.clock.advance(0);
  failing.fail();
  await b.clock.advance(0);
  b.removeFrame(tab, 6);
  top.update({ children: 1 });
  child.missNextSample();
  child.update({ gone: true });
  await b.clock.advance(0);
  expect(answer).toBeUndefined();
  await b.clock.advance(250);
  expect(answer?.value).toMatchObject({ found: true });
});

test("tabs.onReplaced migrates active waits and acting claims to the replacement tab", async () => {
  const b = await start();
  const tab = b.open("https://fixture.test/before");
  const initial: WaitSample = { local: null, gone: true, gate: false, children: 0 };
  watchPageWait(b, tab, tab.doc, 0, initial);
  const waiting = b.ask(tab, "wait", [null, { url: "https://fixture.test/after", text: "Done" }]);
  await b.clock.advance(0);
  const next = b.open("https://fixture.test/after");
  watchPageWait(b, next, next.doc, 0, { local: { found: true }, gone: true, gate: true, children: 0 });
  b.replace(tab, next);
  await b.clock.advance(0);
  expect((await waiting).value).toMatchObject({ found: true });

  const actingTab = b.open("https://fixture.test/acting");
  actingTab.doc.does = () => ({ ok: true, expect: "load" });
  const clicking = b.ask(actingTab, "click", ["1"]);
  await settle();
  const replaced = b.open("https://fixture.test/replaced");
  replaced.doc.does = () => ({ ok: true });
  b.replace(actingTab, replaced);
  await settle();
  expect(await b.ask(replaced, "click", ["2"])).toMatchObject({ error: expect.stringContaining("another action is still running") });
  await b.clock.advance(3000);
  expect((await clicking).value).toEqual({ ok: true });
  expect((await b.ask(replaced, "click", ["2"])).value).toEqual({ ok: true });
});

test("tabs.onRemoved waits for drivenRead before deleting and persisting drivenTabs", async () => {
  const gate = Promise.withResolvers<void>();
  const kept = new Map<string, unknown>([["driven", [10, 20]]]);
  const b = await start(new Map(), { key: "driven", wait: gate.promise, session: true }, kept);
  b.close({ id: 10, doc: new Doc("https://example.com/") });
  await settle();
  expect(kept.get("driven")).toEqual([10, 20]);
  gate.resolve();
  await settle();
  expect(kept.get("driven")).toEqual([20]);
});

test("pageEval maps Trusted Types URL assignment refusal in asTag to eval_compile_refused", async () => {
  const b = await start();
  const tab = b.open("https://fixture.invalid/tt-blob");
  tab.doc.evaluator = {
    Function: function () { throw new EvalError("unsafe-eval refused by Content Security Policy"); },
    trustedTypes: { createPolicy() { throw new TypeError("refused"); } },
    document: {
      querySelectorAll: () => [],
      createElement: () => ({
        set src(_v: unknown) { throw new TypeError("This document requires TrustedScriptURL assignment."); },
        remove() {},
      }),
      documentElement: { append() {} },
    },
  };
  expect(await b.request("evalPage", [tab.id, "42", 0, 30_000])).toMatchObject({
    error: "unsafe-eval refused by Content Security Policy",
    failure: { code: "eval_compile_refused", effect: "none" },
  });
});
