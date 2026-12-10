// The Safari extension, run against Harness Browser, the agents' own browser (webkit/host)
//
//   bun webkit/bridge.ts [--daemon-port 37335] [--state DIR]

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { readBridgeKey } from "../daemon/bridge-pairing.ts";
import { bridgeHash } from "../daemon/codehash.ts";
import { replacePrivateText } from "../daemon/flock.ts";
import { DAEMONS, WEBKIT_EXTENSION_ID as EXTENSION_ID } from "../daemon/front.ts";
import { receiveSafariCookies, recheckSafariCookies, type CookiePreparation, type SafariCookie } from "../daemon/safari-cookies.ts";
import { memSecretVault, type Login, type Vault } from "../daemon/vault.ts";
import { Host, type HostEvent } from "./host.ts";
import { createImageBitmap, FileReader, OffscreenCanvas } from "./raster.ts";

const EXT = new URL("../extension/", import.meta.url).pathname;
const MANIFEST = await Bun.file(join(EXT, "manifest.json")).json();
const ORIGIN = `safari-web-extension://${EXTENSION_ID}`;
// The window property each frame's shim lives under: fresh each run, so a
// page cannot have it ready.
const KEY = `__wkh_${crypto.randomUUID().slice(0, 8)}`;
const PAGE_KEY = `__wkhp_${crypto.randomUUID().replace(/-/g, "")}`;
const EVT_PREFIX = `__wkhe_${crypto.randomUUID().replace(/-/g, "")}_`;
// The BiDi sandbox realm the extension's isolated world is.
const SANDBOX = "browser-harness";

type Listener = (...args: never[]) => unknown;
class Ev {
  readonly fns = new Set<Listener>();
  addListener = (fn: Listener) => void this.fns.add(fn);
  removeListener = (fn: Listener) => void this.fns.delete(fn);
  hasListener = (fn: Listener) => this.fns.has(fn);
  emit(...args: unknown[]) {
    for (const fn of [...this.fns]) {
      try {
        (fn as (...a: unknown[]) => unknown)(...args);
      } catch (e) {
        console.error("[webkit] listener threw", e);
      }
    }
  }
}

type Tab = { id: number; context: string; windowId: number; url: string; title: string; status: "loading" | "complete"; openerTabId?: number };
type Frame = { context: string; tabId: number; frameId: number; url: string };
type Win = { id: number; bounds?: [number, number, number, number] };
type Info = { context: string; clientWindow?: string; parent?: string | null; url?: string; originalOpener?: string | null; children?: Info[] | null };
type Remote = { type: string; value?: unknown };
type CallResult = { type: "success"; result: Remote } | { type: "exception"; exceptionDetails: { text: string } };
type RegisteredScript = { script: string };
type Script = RegisteredScript | { functionDeclaration: string };

function scriptValue(result: Remote): unknown {
  if (result.type === "undefined") return undefined;
  if (result.type !== "string" || typeof result.value !== "string") throw new Error("Harness Browser returned a non-JSON script result");
  return JSON.parse(result.value);
}

// dialogs.js, in every frame's page world at document_start, isolated with lexical secrets.
function pagePreload(dialogs: string): string {
  return `() => {
  try {
    const __bhConfig = Object.freeze({
      pageKey: ${JSON.stringify(PAGE_KEY)},
      evtPrefix: ${JSON.stringify(EVT_PREFIX)},
      nativeDialogs: true,
      nativeTimers: true,
    });
${dialogs}
  } catch (e) { console.error("[webkit] dialogs.js", e); }
}`;
}

// Every frame's shim in the extension's world: browser.runtime for
// start.js and content.js, plus reports of the top frame's title.
function shimPreload(start: string): string {
  return `(send, rpc) => {
  const KEY = ${JSON.stringify(KEY)};
  if (Object.hasOwn(window, KEY)) return;
  const post = (m) => send(JSON.stringify(m));
  const event = (set) => ({ addListener: (f) => void set.add(f), removeListener: (f) => void set.delete(f), hasListener: (f) => set.has(f) });
  const listeners = new Set();
  const pending = new Map();
  let seq = 0;
  // A runtime.connect port: background.js hears of it through
  // runtime.onConnect, and each side's messages reach the other's onMessage.
  // Ids are this document's own, so a message for the page before it in
  // the frame finds no port here and the bridge closes that one.
  const ports = new Map();
  const portBase = crypto.randomUUID();
  let portSeq = 0;
  const port = (name) => {
    const id = portBase + ":" + ++portSeq;
    const heard = new Set();
    const closed = new Set();
    const p = {
      name, onMessage: event(heard), onDisconnect: event(closed),
      postMessage(msg) { if (ports.has(id)) post({ k: "portMsg", port: id, msg }); },
      disconnect() { if (ports.delete(id)) post({ k: "portClose", port: id }); },
    };
    ports.set(id, { p, heard, closed });
    post({ k: "connect", port: id, name });
    return p;
  };
  const runtime = {
    id: ${JSON.stringify(EXTENSION_ID)},
    harnessConfig: Object.freeze({ evtPrefix: ${JSON.stringify(EVT_PREFIX)}, nativeDialogs: true, nativeTimers: true }),
    sendMessage(msg) {
      if (typeof rpc === "function") {
        return rpc(JSON.stringify({ k: "msg", msg })).then((json) => (json === undefined || json === null ? undefined : JSON.parse(json)));
      }
      const id = ++seq;
      return new Promise((resolve, reject) => { pending.set(id, { resolve, reject }); post({ k: "msg", id, msg }); });
    },
    onMessage: event(listeners),
    connect: (info) => port(info && info.name || ""),
  };
  const api = Object.freeze({ runtime: Object.freeze(runtime) });
  Object.defineProperty(window, KEY, { value: Object.freeze({
    api,
    reply(id, ok, json) {
      const p = pending.get(id);
      if (!p) return;
      pending.delete(id);
      if (ok) p.resolve(JSON.parse(json) ?? undefined); else p.reject(new Error(json));
    },
    deliver(json) {
      const msg = JSON.parse(json);
      for (const f of listeners) {
        const out = f(msg, { id: runtime.id });
        if (out !== undefined) return Promise.resolve(out).then((v) => JSON.stringify(v === undefined ? null : v));
      }
      return Promise.reject(new Error("Could not establish connection. Receiving end does not exist."));
    },
    portMessage(id, json) {
      const entry = ports.get(id);
      if (!entry) return false;
      for (const f of [...entry.heard]) f(JSON.parse(json), entry.p);
      return true;
    },
    portClosed(id) {
      const entry = ports.get(id);
      if (!entry) return;
      ports.delete(id);
      for (const f of [...entry.closed]) f(entry.p);
    },
  }) });
  if (window === window.top) {
    let last = "";
    const report = () => {
      const state = { k: "page", title: document.title };
      const now = JSON.stringify(state);
      if (now !== last) { last = now; post(state); }
    };
    const watchTitle = () => {
      const head = document.head;
      const title = new MutationObserver(report);
      const observeTitle = () => {
        title.disconnect();
        const el = head?.querySelector("title") ?? document.querySelector("title");
        if (el) title.observe(el, { subtree: true, childList: true, characterData: true });
        report();
      };
      if (head) new MutationObserver(observeTitle).observe(head, { childList: true });
      observeTitle();
    };
    if (document.readyState === "loading") addEventListener("DOMContentLoaded", watchTitle, { once: true });
    else watchTitle();
  }
  const start = () => { (function (browser, chrome) {
${start}
  }).call(window, api, undefined); };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start, { once: true }); else start();
}`;
}

// The function a scripting.executeScript runs in a frame.
function injected(src: string, world: string): string {
  const bind = world === "MAIN" ? "undefined" : "shim.api";
  return `(json) => {
  const shim = window[${JSON.stringify(KEY)}];
  if (${world === "MAIN" ? "false" : "!shim"}) throw new Error("${KEY}:no-shim");
  const f = (function (browser, chrome) { return (${src}); }).call(window, ${bind}, undefined);
  return Promise.resolve().then(() => f(...JSON.parse(json))).then((r) => JSON.stringify(r === undefined ? null : r));
}`;
}

const stateObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

function readState(path: string): Record<string, unknown> | undefined {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if (stateObject(error) && error.code === "ENOENT") return undefined;
    throw error;
  }
  let value: unknown;
  try { value = JSON.parse(raw); } catch {}
  if (!stateObject(value)) throw new Error(`invalid Harness Browser state at ${path}; the file was left intact`);
  return value;
}

function writeState(path: string, data: Record<string, unknown>): void {
  const part = `${path}.${crypto.randomUUID()}.new`;
  const text = JSON.stringify(data);
  try {
    writeFileSync(part, text, { flag: "wx", mode: 0o600, flush: true });
    renameSync(part, path);
  } catch (error) {
    rmSync(part, { force: true });
    throw error;
  }
}

function browserIds(path: string): { tab: number; win: number } {
  const data = readState(path);
  if (data === undefined) return { tab: 1, win: 1 };
  const { tab, win } = data;
  const valid = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0;
  if (!valid(tab) || !valid(win)) throw new Error(`invalid Harness Browser IDs at ${path}; the file was left intact`);
  return { tab, win };
}

const ID_BATCH = 64;

// An HTTP sign-in the app asks the bridge to answer (webkit.authChallenge in Host.swift).
export type AuthChallenge = { host: string; protocol: string; proxy: boolean; failures: number };

// The vault's login for an HTTP sign-in, as passwords fill picks one: only over https to the site itself (never a
// proxy), only the one login the vault keeps for that host, and never again once the site refused it.
export async function authLogin(vault: Pick<Vault, "logins">, challenge: AuthChallenge): Promise<Login | undefined> {
  if (challenge.protocol !== "https" || challenge.proxy || challenge.failures > 0 || !challenge.host) return undefined;
  const logins = await vault.logins(challenge.host);
  return logins.length === 1 ? logins[0] : undefined;
}

class Browser {
  readonly tabs = new Map<number, Tab>();
  readonly frames = new Map<string, Frame>();
  readonly windows = new Map<number, Win>();
  readonly active = new Map<number, number>();
  lastFocused = -1;
  #tabOf = new Map<string, number>();
  // Windows by the name the app gives each (clientWindow "window-N",
  // syncWindows).
  #winOf = new Map<string, number>();
  #syncing: Promise<void> | undefined;
  // A tab placed by a move's reply keeps that place against a sync whose
  // snapshot was asked for before it.
  #placements = 0;
  #placedAt = new Map<number, number>();
  // Ids go on from where the bridge's last run left them (idsFile)
  #nextTab: number;
  #nextWin: number;
  #reserved: { tab: number; win: number };
  #nextFrame = new Map<number, number>();
  #dialogSeq = 0;
  #dialogLogs = new Map<number, { seq: number; item: unknown }[]>();
  #armedDownloads = new Map<string, { resolve?: (v: unknown) => void; reject?: (e: Error) => void; done?: { ok: boolean; value?: unknown; error?: string } }>();
  readonly events = {
    tabCreated: new Ev(), tabUpdated: new Ev(), tabRemoved: new Ev(), tabActivated: new Ev(),
    winCreated: new Ev(), winRemoved: new Ev(), winFocus: new Ev(), tabAttached: new Ev(),
    presentationEnded: new Ev(),
    message: new Ev(), port: new Ev(), frameGone: new Ev(),
  };

  constructor(readonly host: Host, readonly idsFile: string, ids: { tab: number; win: number }, readonly vault: Pick<Vault, "logins"> = memSecretVault()) {
    this.#nextTab = ids.tab;
    this.#nextWin = ids.win;
    this.#reserved = ids;
  }

  #reserveIds() {
    const old = this.#reserved;
    if (this.#nextTab < old.tab && this.#nextWin < old.win) return;
    const reserve = (id: number, until: number) => id < until ? until : Math.min(Number.MAX_SAFE_INTEGER, id + ID_BATCH);
    const next = { tab: reserve(this.#nextTab, old.tab), win: reserve(this.#nextWin, old.win) };
    if (next.tab <= this.#nextTab || next.win <= this.#nextWin) throw new Error("Harness Browser ran out of tab or window IDs");
    replacePrivateText(this.idsFile, JSON.stringify(next));
    this.#reserved = next;
  }

  async start() {
    this.host.on((e) => this.#event(e));
    const tree = await this.host.call<{ contexts: Info[] }>("browsingContext.getTree", {});
    for (const top of tree.contexts) this.#adopt(top, false);
    // The pages the user had open before, which no preload reported, give their titles now.
    await Promise.all([...this.tabs.values()].map(async (tab) => {
      const r = await this.host.call<CallResult>("script.evaluate", { expression: "document.title", target: { context: tab.context }, awaitPromise: false }).catch(() => null);
      if (r?.type === "success" && typeof r.result.value === "string") tab.title = r.result.value;
    }));
    await this.syncWindows();
  }

  #cookieStore: Promise<{ namespace: string; store: string }> | undefined;

  cookieStore(): Promise<{ namespace: string; store: string }> {
    return this.#cookieStore ??= this.host.call<{ namespace: string; store: string }>("webkit:cookieStore").catch((error: unknown) => {
      this.#cookieStore = undefined;
      throw error;
    });
  }

  #newWindow(): number {
    this.#reserveIds();
    const id = this.#nextWin++;
    this.windows.set(id, { id });
    this.events.winCreated.emit(this.windowObject(id));
    return id;
  }

  // A tab a page opened goes in its opener's window, any other in the window last in front.
  #placeTab(opener: number | undefined): number {
    const beside = opener !== undefined ? this.tabs.get(opener)?.windowId : undefined;
    if (beside !== undefined && this.windows.has(beside)) return beside;
    if (this.windows.size === 0) return this.#newWindow();
    return this.windows.has(this.lastFocused) ? this.lastFocused : [...this.windows.keys()][0];
  }

  // Each tab goes to the window the app says holds it, and each window
  // takes the size and focus the app reports.
  syncWindows(): Promise<void> {
    this.#syncing ??= (async () => {
      const asked = this.#placements;
      const [{ contexts }, { clientWindows }] = await Promise.all([
        this.host.call<{ contexts: (Info & { clientWindow?: string })[] }>("browsingContext.getTree", { maxDepth: 0 }),
        this.host.call<{ clientWindows: { clientWindow: string; active: boolean; x: number; y: number; width: number; height: number }[] }>("browser.getClientWindows"),
      ]);
      for (const c of contexts) {
        const tab = this.tabs.get(this.#tabOf.get(c.context) ?? -1);
        if (!tab || !c.clientWindow?.startsWith("window-") || (this.#placedAt.get(tab.id) ?? 0) > asked) continue;
        this.#place(tab, c.clientWindow);
      }
      this.#dropEmptyWindows();
      for (const w of clientWindows) {
        const id = this.#winOf.get(w.clientWindow);
        const win = id === undefined ? undefined : this.windows.get(id);
        if (!win) continue;
        if (w.width > 0) win.bounds = [w.x, w.y, w.width, w.height];
        if (w.active) this.focusWindow(win.id);
      }
    })().finally(() => { this.#syncing = undefined; });
    return this.#syncing;
  }

  // The tab goes to the window the app names: a window this bridge placed
  // tabs in takes the first name the app gives it.
  #place(tab: Tab, clientWindow: string) {
    let windowId = this.#winOf.get(clientWindow);
    if (windowId === undefined) {
      windowId = [...this.#winOf.values()].includes(tab.windowId) ? this.#newWindow() : tab.windowId;
      this.#winOf.set(clientWindow, windowId);
    }
    if (tab.windowId !== windowId) this.#move(tab, windowId);
  }

  // Moves a tab to a window, or to a new one, with the app's
  // webkit:moveTab, and answers the window its reply names.
  async moveTab(tab: Tab, to: number | "new", background: boolean): Promise<number> {
    await this.syncWindows();
    const name = to === "new" ? undefined : [...this.#winOf].find(([, id]) => id === to)?.[0];
    if (to !== "new" && name === undefined) throw new Error(`No window with id: ${to}.`);
    const { clientWindow } = await this.host.call<{ clientWindow: string }>("webkit:moveTab", { context: tab.context, background, ...(name ? { clientWindow: name } : {}) });
    if (!this.tabs.has(tab.id)) throw new Error(`No tab with id: ${tab.id}.`);
    this.#placedAt.set(tab.id, ++this.#placements);
    this.#place(tab, clientWindow);
    this.#dropEmptyWindows();
    return tab.windowId;
  }

  #move(tab: Tab, windowId: number) {
    const from = tab.windowId;
    tab.windowId = windowId;
    if (this.active.get(from) === tab.id) this.active.delete(from);
    if (!this.active.has(windowId)) this.active.set(windowId, tab.id);
    this.events.tabAttached.emit(tab.id, { newWindowId: windowId });
  }

  // Once every tab is where it belongs: a window left with no tab is gone,
  // and one that lost its active tab shows another.
  #dropEmptyWindows() {
    const first = new Map<number, number>();
    for (const tab of this.tabs.values()) if (!first.has(tab.windowId)) first.set(tab.windowId, tab.id);
    for (const [name, id] of this.#winOf) if (!first.has(id)) this.#winOf.delete(name);
    let lostFocus = false;
    for (const id of this.windows.keys()) {
      const tab = first.get(id);
      if (tab === undefined) {
        if (this.lastFocused === id) lostFocus = true;
        this.windows.delete(id);
        this.active.delete(id);
        this.events.winRemoved.emit(id);
      } else if (!this.active.has(id)) {
        this.active.set(id, tab);
      }
    }
    if (lostFocus) {
      this.lastFocused = [...this.windows.keys()].pop() ?? -1;
      this.events.winFocus.emit(this.lastFocused);
    }
  }

  // A context the app reports, from the tree or as it is made.
  #adopt(info: Info, announce: boolean): void {
    if (info.parent) {
      const tabId = this.frames.get(info.parent)?.tabId;
      if (tabId === undefined || this.frames.has(info.context)) return;
      const frameId = (this.#nextFrame.get(tabId) ?? 1);
      this.#nextFrame.set(tabId, frameId + 1);
      this.frames.set(info.context, { context: info.context, tabId, frameId, url: info.url ?? "about:blank" });
    } else if (!this.#tabOf.has(info.context)) {
      this.#reserveIds();
      const id = this.#nextTab++;
      const opener = info.originalOpener ? this.#tabOf.get(info.originalOpener) : undefined;
      const name = info.clientWindow;
      const windowId = name ? this.#winOf.get(name) ?? this.#newWindow() : this.#placeTab(opener);
      if (name) this.#winOf.set(name, windowId);
      const tab: Tab = { id, context: info.context, windowId, url: info.url ?? "about:blank", title: "", status: "complete", ...(opener !== undefined ? { openerTabId: opener } : {}) };
      this.tabs.set(id, tab);
      this.#tabOf.set(info.context, id);
      this.frames.set(info.context, { context: info.context, tabId: id, frameId: 0, url: tab.url });
      if (!this.active.has(windowId)) this.active.set(windowId, id);
      if (announce) this.events.tabCreated.emit(this.tabObject(tab));
    }
    for (const child of info.children ?? []) this.#adopt({ ...child, parent: info.context }, announce);
  }

  #event({ method, params }: HostEvent) {
    const context = params.context as string | undefined;
    switch (method) {
      case "browsingContext.contextCreated":
        return this.#adopt(params as unknown as Info, true);
      case "browsingContext.contextDestroyed":
        return this.#destroyed(params as unknown as Info);
      case "webkit.presentationEnded": {
        const tab = context === undefined ? undefined : this.#tabOf.get(context);
        if (tab !== undefined && typeof params.presentation === "string") this.events.presentationEnded.emit(tab, params.presentation, params.kind);
        return;
      }
      case "webkit.dialogSeen": {
        const tab = context === undefined ? undefined : this.#tabOf.get(context);
        if (tab === undefined || !params.dialog) return;
        const list = this.#dialogLogs.get(tab) ?? [];
        list.push({ seq: ++this.#dialogSeq, item: params.dialog });
        this.#dialogLogs.set(tab, list);
        return;
      }
      case "webkit.authChallenge":
        return void this.#answerAuth(params);
      case "webkit.downloadFinished":
      case "webkit.downloadFailed": {
        const downloadId = params.downloadId;
        if (typeof downloadId !== "string") return;
        const entry = this.#armedDownloads.get(downloadId);
        if (!entry) return;
        if (method === "webkit.downloadFinished") {
          const val = { path: params.path, name: params.name, size: params.size, mimeType: params.mimeType, url: params.url };
          if (entry.resolve) {
            this.#armedDownloads.delete(downloadId);
            entry.resolve(val);
          } else {
            entry.done = { ok: true, value: val };
          }
        } else {
          const err = String(params.reason ?? "WebKit could not finish the download");
          if (entry.reject) {
            this.#armedDownloads.delete(downloadId);
            entry.reject(new Error(err));
          } else {
            entry.done = { ok: false, error: err };
          }
        }
        return;
      }
      case "script.message":
        return this.#message(params);
    }
    const frame = context ? this.frames.get(context) : undefined;
    if (!frame) return;
    const url = params.url as string | undefined;
    if (frame.frameId !== 0) {
      if (url && method !== "browsingContext.load") frame.url = url;
      return;
    }
    const tab = this.tabs.get(frame.tabId)!;
    if (method === "browsingContext.navigationStarted") {
      tab.status = "loading";
      if (url) tab.url = frame.url = url;
      this.events.tabUpdated.emit(tab.id, { status: "loading", ...(url ? { url } : {}) }, this.tabObject(tab));
    } else if (method === "browsingContext.load" || method === "browsingContext.navigationFailed") {
      tab.status = "complete";
      if (url) tab.url = frame.url = url;
      this.events.tabUpdated.emit(tab.id, { status: "complete" }, this.tabObject(tab));
    } else if (url && url !== tab.url) {
      tab.url = frame.url = url;
      this.events.tabUpdated.emit(tab.id, { url }, this.tabObject(tab));
    }
  }

  #destroyed(info: Info) {
    const frame = this.frames.get(info.context);
    if (!frame) return;
    for (const [ctx, f] of this.frames) {
      if (f.tabId !== frame.tabId || (frame.frameId !== 0 && ctx !== info.context)) continue;
      this.frames.delete(ctx);
      this.events.frameGone.emit(ctx);
    }
    if (frame.frameId !== 0) return;
    const tab = this.tabs.get(frame.tabId)!;
    this.tabs.delete(tab.id);
    this.#nextFrame.delete(tab.id);
    this.#placedAt.delete(tab.id);
    this.#dialogLogs.delete(tab.id);
    this.#tabOf.delete(tab.context);
    const left = [...this.tabs.values()].filter((t) => t.windowId === tab.windowId);
    if (this.active.get(tab.windowId) === tab.id) {
      if (left.length) this.active.set(tab.windowId, left[left.length - 1].id);
      else this.active.delete(tab.windowId);
    }
    this.events.tabRemoved.emit(tab.id, { windowId: tab.windowId, isWindowClosing: left.length === 0 });
    if (left.length === 0) {
      const win = this.windows.get(tab.windowId)!;
      this.windows.delete(win.id);
      for (const [name, id] of this.#winOf) if (id === win.id) this.#winOf.delete(name);
      this.events.winRemoved.emit(win.id);
      if (this.lastFocused === win.id) {
        this.lastFocused = [...this.windows.keys()].pop() ?? -1;
        this.events.winFocus.emit(this.lastFocused);
      }
    }
  }

  #message(params: Record<string, unknown>) {
    if (params.channel !== "harness") return;
    const source = params.source as { context?: string } | undefined;
    const frame = source?.context ? this.frames.get(source.context) : undefined;
    const data = params.data as Remote | undefined;
    if (!frame || data?.type !== "string" || typeof data.value !== "string") return;
    let m: { k: string; id?: number; msg?: unknown; port?: string; name?: string; title?: string };
    try { m = JSON.parse(data.value); } catch { return; }
    if (!m || typeof m !== "object") return;
    const tab = this.tabs.get(frame.tabId);
    if (!tab) return;
    const replyId = typeof params.replyId === "number" ? params.replyId : undefined;
    if (m.k === "msg" && replyId !== undefined) return this.events.message.emit(frame, replyId, m.msg, true);
    if (m.k === "msg" && typeof m.id === "number") return this.events.message.emit(frame, m.id, m.msg, false);
    if (m.k === "connect" || m.k === "portMsg" || m.k === "portClose") return this.events.port.emit(frame, m);
    if (m.k !== "page" || frame.frameId !== 0) return;
    if (typeof m.title === "string" && m.title !== tab.title) {
      tab.title = m.title;
      this.events.tabUpdated.emit(tab.id, { title: m.title }, this.tabObject(tab));
    }
  }

  // The app holds the page's sign-in until this answers: with the vault's login, or none (then the user answers it
  // only on a tab shown to him).
  async #answerAuth(params: Record<string, unknown>) {
    const challenge = params.challenge;
    const asked: AuthChallenge = {
      host: typeof params.host === "string" ? params.host : "",
      protocol: typeof params.protocol === "string" ? params.protocol : "",
      proxy: params.proxy === true,
      failures: typeof params.failures === "number" ? params.failures : 0,
    };
    const login = await authLogin(this.vault, asked).catch((e: unknown) => {
      console.error(`[webkit] the login vault did not answer the sign-in to ${asked.host}: ${e instanceof Error ? e.message : String(e)}`);
      return undefined;
    });
    await this.host.call("webkit:answerAuth", { challenge, ...(login ? { username: login.username, password: login.password } : {}) }).catch(() => {});
  }

  dialogSeq(): number {
    return this.#dialogSeq;
  }

  dialogsSince(tabId: number, since: number): unknown[] {
    return (this.#dialogLogs.get(tabId) ?? []).filter((d) => d.seq > since).map((d) => d.item);
  }

  async armDownload(tabId: number, timeoutMs = 30000): Promise<{ downloadId: string }> {
    const context = this.tab(tabId).context;
    const res = await this.host.call<{ downloadId: string }>("webkit:armDownload", { context, timeoutMs });
    this.#armedDownloads.set(res.downloadId, {});
    return res;
  }

  // A download runs to its end; with timeoutMs, the wait answers { downloadId, running: true } at that time and keeps
  // the download for a later wait.
  waitDownload(downloadId: string, timeoutMs?: number): Promise<unknown> {
    const entry = this.#armedDownloads.get(downloadId);
    if (!entry) return Promise.resolve(null);
    if (entry.done) {
      this.#armedDownloads.delete(downloadId);
      return entry.done.ok ? Promise.resolve(entry.done.value) : Promise.reject(new Error(entry.done.error));
    }
    return new Promise((resolve, reject) => {
      const timer = timeoutMs === undefined ? undefined : setTimeout(() => {
        if (this.#armedDownloads.get(downloadId) !== entry) return;
        entry.resolve = undefined;
        entry.reject = undefined;
        resolve({ downloadId, running: true });
      }, timeoutMs);
      entry.resolve = (v) => { clearTimeout(timer); resolve(v); };
      entry.reject = (e) => { clearTimeout(timer); reject(e); };
    });
  }

  async cancelDownload(tabId: number, downloadId?: string): Promise<void> {
    if (downloadId) {
      const entry = this.#armedDownloads.get(downloadId);
      if (entry) {
        this.#armedDownloads.delete(downloadId);
        entry.resolve?.(null);
      }
    }
    const tab = this.tabs.get(tabId);
    if (!tab) return;
    await this.host.call("webkit:cancelDownload", { context: tab.context, ...(downloadId ? { downloadId } : {}) }).catch(() => {});
  }

  // The app's name for window id, once a sync has heard of it.
  async clientWindow(id: number): Promise<string | undefined> {
    const named = () => [...this.#winOf].find(([, w]) => w === id)?.[0];
    if (named() === undefined) await this.syncWindows();
    return named();
  }

  focusWindow(id: number) {
    if (!this.windows.has(id) || this.lastFocused === id) return;
    this.lastFocused = id;
    this.events.winFocus.emit(id);
  }

  markActive(tab: Tab) {
    if (this.active.get(tab.windowId) === tab.id) return;
    this.active.set(tab.windowId, tab.id);
    this.events.tabActivated.emit({ tabId: tab.id, windowId: tab.windowId });
  }

  tab(id: number): Tab {
    const t = this.tabs.get(id);
    if (!t) throw new Error(`No tab with id: ${id}.`);
    return t;
  }

  win(id: number): Win {
    const w = this.windows.get(id);
    if (!w) throw new Error(`No window with id: ${id}.`);
    return w;
  }

  // A new tab, in a new window or beside the active tab of one.
  async create(where: number | "new", background: boolean, fastRead = false, ephemeralStore = false): Promise<Tab> {
    const name = typeof where === "number" ? await this.clientWindow(where) : undefined;
    if (typeof where === "number" && name === undefined) throw new Error(`No window with id: ${where}.`);
    const { context } = await this.host.call<{ context: string }>("browsingContext.create", {
      type: where === "new" ? "window" : "tab", background, ...(name ? { clientWindow: name } : {}),
      ...(fastRead ? { fastRead: true } : {}), ...(ephemeralStore ? { ephemeralStore: true } : {}),
    });
    // Its contextCreated may come after the reply.
    if (!this.#tabOf.has(context)) {
      const tree = await this.host.call<{ contexts: Info[] }>("browsingContext.getTree", { root: context });
      for (const top of tree.contexts) this.#adopt(top, true);
    }
    const tab = this.tab(this.#tabOf.get(context)!);
    if (!background) this.markActive(tab);
    return tab;
  }

  tabObject(t: Tab) {
    const active = this.active.get(t.windowId) === t.id;
    return {
      id: t.id, windowId: t.windowId, url: t.url, title: t.title, status: t.status, active, incognito: false,
      ...(t.openerTabId !== undefined ? { openerTabId: t.openerTabId } : {}),
    };
  }

  // The app's windows are on no display, so a window's left and top are
  // its own, from 0.
  windowObject(id: number, populate = false) {
    const w = this.win(id);
    const [left, top, width, height] = w.bounds ?? [0, 0, 0, 0];
    return {
      id, focused: this.lastFocused === id, left, top, width, height, state: "normal", type: "normal", incognito: false, alwaysOnTop: false,
      ...(populate ? { tabs: [...this.tabs.values()].filter((t) => t.windowId === id).map((t) => this.tabObject(t)) } : {}),
    };
  }

  #fileScripts = new Map<string, Promise<RegisteredScript>>();

  register(functionDeclaration: string): Promise<RegisteredScript> {
    return this.host.call("webkit:registerScript", { functionDeclaration });
  }

  scriptFiles(files: string[], world: string): Promise<RegisteredScript> {
    const key = JSON.stringify([world, files]);
    let script = this.#fileScripts.get(key);
    if (!script) {
      script = Promise.all(files.map((file) => Bun.file(join(EXT, file)).text()))
        .then((sources) => this.register(injected(`function () {\n${sources.join("\n;\n")}\n}`, world)))
        .catch((e: unknown) => { this.#fileScripts.delete(key); throw e; });
      this.#fileScripts.set(key, script);
    }
    return script;
  }

  // Contexts of a tab's frames for an executeScript target.
  targets(target: { tabId: number; frameIds?: number[]; allFrames?: boolean }, partial = false): Frame[] {
    this.tab(target.tabId);
    const all = [...this.frames.values()].filter((f) => f.tabId === target.tabId);
    if (target.allFrames) return all;
    const ids = target.frameIds ?? [0];
    const out = all.filter((f) => ids.includes(f.frameId));
    if (!partial && out.length < ids.length) throw new Error(`No frame with id ${ids.find((i) => !out.some((f) => f.frameId === i))} in tab ${target.tabId}.`);
    return out;
  }

  callFunction<T = CallResult>(params: object): Promise<T> {
    return this.host.call<T>("script.callFunction", params);
  }

  // Runs one function in one frame, in the extension's world or (MAIN) the
  // page's.
  async run(frame: Frame, script: Script, args: unknown[], preloads: Preloads, world: string): Promise<unknown> {
    const target = { context: frame.context, ...(world === "MAIN" ? {} : { sandbox: SANDBOX }) };
    const call = () => this.callFunction({
      ...script, arguments: [{ type: "string", value: JSON.stringify(args) }], target, awaitPromise: true,
    });
    let r = await call();
    // A frame from before the preloads were added gets them now.
    if (r.type === "exception" && r.exceptionDetails.text.includes(`${KEY}:no-shim`)) {
      await this.callFunction({ ...preloads.page, target: { context: frame.context }, awaitPromise: false });
      await this.callFunction({ ...preloads.shim, arguments: [{ type: "channel", value: { channel: "harness" } }, { type: "replyChannel", value: { channel: "harness" } }], target: { context: frame.context, sandbox: SANDBOX }, awaitPromise: false });
      r = await call();
    }
    if (r.type === "exception") throw new Error(r.exceptionDetails.text);
    return scriptValue(r.result);
  }
}

// A cookie as WebDriver BiDi's storage module gives it, from the browser's
// own jar, HttpOnly and session cookies included.
type BidiCookie = { name: string; value: { type: string; value: string }; domain: string; path: string; httpOnly: boolean; secure: boolean; sameSite: string; expiry?: number };

function cookieObject(c: BidiCookie) {
  return {
    name: c.name, value: c.value.value, domain: c.domain, path: c.path, secure: c.secure, httpOnly: c.httpOnly,
    hostOnly: !c.domain.startsWith("."), session: c.expiry === undefined, storeId: "0",
    sameSite: c.sameSite === "strict" ? "strict" : c.sameSite === "lax" ? "lax" : c.sameSite === "none" ? "no_restriction" : "unspecified",
    ...(c.expiry !== undefined ? { expirationDate: c.expiry } : {}),
  };
}

// cookies.getAll's filters: the cookies a request to url would send, or
// those of domain and its subdomains.
function cookieMatches(c: BidiCookie, filter: { url?: string; domain?: string; name?: string }): boolean {
  const bare = c.domain.replace(/^\./, "").toLowerCase();
  if (filter.name !== undefined && c.name !== filter.name) return false;
  if (filter.domain !== undefined) {
    const want = filter.domain.replace(/^\./, "").toLowerCase();
    if (bare !== want && !bare.endsWith(`.${want}`)) return false;
  }
  if (filter.url !== undefined) {
    const u = new URL(filter.url);
    const hostOk = c.domain.startsWith(".") ? u.hostname === bare || u.hostname.endsWith(`.${bare}`) : u.hostname === bare;
    const pathOk = u.pathname === c.path || (u.pathname.startsWith(c.path) && (c.path.endsWith("/") || u.pathname[c.path.length] === "/"));
    if (!hostOk || !pathOk || (c.secure && u.protocol !== "https:")) return false;
  }
  return true;
}

// browser.* for one run of the extension's background scripts; a
// runtime.reload drops it and makes another.
type Extension = { api: { runtime: { onStartup: Ev }; storage: { local: { set(items: Record<string, unknown>): Promise<void> } } }; dispose: () => void };
// The preloads every frame gets: dialogs.js in the page's world, the shim
// and start.js in the extension's.
type Preloads = { page: RegisteredScript; shim: RegisteredScript };

type StorageArea = {
  get(keys?: string | string[] | Record<string, unknown> | null): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string | string[]): Promise<void>;
};

function storageArea(path?: string): StorageArea {
  let data = (path === undefined ? undefined : readState(path)) ?? {};
  const keep = (next: Record<string, unknown>) => {
    if (path !== undefined) writeState(path, next);
    data = next;
  };
  return {
    async get(keys?: string | string[] | Record<string, unknown> | null) {
      if (keys == null) return structuredClone(data);
      if (typeof keys === "string") keys = [keys];
      const out: Record<string, unknown> = Array.isArray(keys) ? {} : { ...keys };
      for (const k of Array.isArray(keys) ? keys : Object.keys(keys)) if (Object.hasOwn(data, k)) out[k] = structuredClone(data[k]);
      return out;
    },
    async set(items: Record<string, unknown>) { keep({ ...data, ...structuredClone(items) }); },
    async remove(keys: string | string[]) {
      const next = { ...data };
      for (const k of typeof keys === "string" ? [keys] : keys) delete next[k];
      keep(next);
    },
  };
}

function makeApi(b: Browser, ctx: { local: StorageArea; session: StorageArea; preloads: Preloads; code: string; reload: () => void }): Extension {
  const ev = {
    tabCreated: new Ev(), tabUpdated: new Ev(), tabRemoved: new Ev(), tabActivated: new Ev(),
    winCreated: new Ev(), winRemoved: new Ev(), winFocus: new Ev(), tabAttached: new Ev(),
    presentationEnded: new Ev(),
    message: new Ev(), connect: new Ev(), alarm: new Ev(), never: new Ev(),
  };
  const relays: [Ev, Ev][] = [
    [b.events.tabCreated, ev.tabCreated], [b.events.tabUpdated, ev.tabUpdated], [b.events.tabRemoved, ev.tabRemoved],
    [b.events.tabActivated, ev.tabActivated], [b.events.winCreated, ev.winCreated], [b.events.winRemoved, ev.winRemoved],
    [b.events.winFocus, ev.winFocus], [b.events.tabAttached, ev.tabAttached],
    [b.events.presentationEnded, ev.presentationEnded],
  ];
  const forwarders = relays.map(([from, to]) => {
    const fn = ((...a: unknown[]) => to.emit(...a)) as Listener;
    from.addListener(fn);
    return () => from.removeListener(fn);
  });
  const alarms = new Map<string, ReturnType<typeof setTimeout>>();

  // Content scripts' runtime.sendMessage, answered by background.js's
  // onMessage listeners, the first that answers.
  const onPageMessage = ((frame: Frame, id: number, msg: unknown, isRpc = false) => {
    const tab = b.tabs.get(frame.tabId);
    if (!tab) {
      if (isRpc) void b.host.call("webkit:messageReply", { replyId: id, ok: false, error: "Could not establish connection. Receiving end does not exist." }).catch(() => {});
      return;
    }
    const origin = /^https?:/.test(frame.url) ? URL.parse(frame.url)?.origin : undefined;
    const sender = { id: EXTENSION_ID, tab: b.tabObject(tab), frameId: frame.frameId, url: frame.url, origin };
    let answer: Promise<unknown> | undefined;
    for (const fn of [...ev.message.fns]) {
      let out: unknown;
      try {
        out = (fn as (...a: unknown[]) => unknown)(msg, sender, () => {});
      } catch (e) {
        console.error("[webkit] onMessage listener threw", e);
        continue;
      }
      if (out !== undefined && out !== true && answer === undefined) answer = Promise.resolve(out);
    }
    void (answer ?? Promise.resolve(null)).then(
      (v) => [true, JSON.stringify(v === undefined ? null : v)] as const,
      (e) => [false, String(e?.message ?? e)] as const,
    ).then(([ok, json]) => isRpc
      ? b.host.call("webkit:messageReply", { replyId: id, ok, ...(ok ? { value: json } : { error: json }) })
      : b.host.call("script.callFunction", {
          functionDeclaration: `(id, ok, json) => window[${JSON.stringify(KEY)}]?.reply(id, ok, json)`,
          arguments: [{ type: "number", value: id }, { type: "boolean", value: ok }, { type: "string", value: json }],
          target: { context: frame.context, sandbox: SANDBOX }, awaitPromise: false,
        })).catch(() => {});
  }) as Listener;
  b.events.message.addListener(onPageMessage);

  // Content scripts' runtime.connect ports (the ticks that keep an owned hidden tab running, dialogs.js), handed to.
  type Port = { frame: Frame; port: object; heard: Ev; closed: Ev };
  const ports = new Map<string, Port>(); // context + the page's port id
  const callPort = (frame: Frame, fn: string, args: Remote[]) => b.host.call<CallResult>("script.callFunction", {
    functionDeclaration: `(...a) => window[${JSON.stringify(KEY)}]?.${fn}(...a) ?? false`,
    arguments: args, target: { context: frame.context, sandbox: SANDBOX }, awaitPromise: false,
  });
  const closePort = (key: string, tellPage: boolean) => {
    const p = ports.get(key);
    if (!p) return;
    ports.delete(key);
    if (tellPage) void callPort(p.frame, "portClosed", [{ type: "string", value: key.slice(p.frame.context.length + 1) }]).catch(() => {});
    p.closed.emit(p.port);
  };
  const onPort = ((frame: Frame, m: { k: string; port?: string; name?: string; msg?: unknown }) => {
    if (typeof m.port !== "string") return;
    const key = `${frame.context}:${m.port}`;
    if (m.k === "portMsg") return ports.get(key)?.heard.emit(m.msg, ports.get(key)!.port);
    if (m.k === "portClose") return closePort(key, false);
    const tab = b.tabs.get(frame.tabId);
    if (!tab || ports.has(key)) return;
    const heard = new Ev();
    const closed = new Ev();
    const id = m.port;
    const port = {
      name: m.name ?? "",
      sender: { id: EXTENSION_ID, tab: b.tabObject(tab), frameId: frame.frameId, url: frame.url },
      onMessage: heard, onDisconnect: closed,
      postMessage(msg: unknown) {
        if (!ports.has(key)) return;
        void callPort(frame, "portMessage", [{ type: "string", value: id }, { type: "string", value: JSON.stringify(msg === undefined ? null : msg) }]).then(
          (r) => { if (r.type === "success" && r.result.value === false) closePort(key, false); },
          () => closePort(key, false),
        );
      },
      disconnect: () => closePort(key, true),
    };
    ports.set(key, { frame, port, heard, closed });
    ev.connect.emit(port);
  }) as Listener;
  const onFrameGone = ((context: string) => {
    for (const key of [...ports.keys()]) if (ports.get(key)!.frame.context === context) closePort(key, false);
  }) as Listener;
  b.events.port.addListener(onPort);
  b.events.frameGone.addListener(onFrameGone);

  const cookiesWhere = async (filter: { url?: string; domain?: string; name?: string }) =>
    (await b.host.call<{ cookies: BidiCookie[] }>("storage.getCookies", {})).cookies.filter((c) => cookieMatches(c, filter));

  const api = {
    runtime: {
      id: EXTENSION_ID,
      onMessage: ev.message, onConnect: ev.connect, onInstalled: ev.never, onStartup: new Ev(),
      reload: () => ctx.reload(),
    },
    alarms: {
      create(name: string, info: { delayInMinutes?: number; periodInMinutes?: number; when?: number }) {
        clearTimeout(alarms.get(name));
        const first = info.when !== undefined ? Math.max(0, info.when - Date.now()) : (info.delayInMinutes ?? info.periodInMinutes ?? 0) * 60000;
        const fire = () => {
          const scheduledTime = Date.now();
          if (info.periodInMinutes) alarms.set(name, setTimeout(fire, info.periodInMinutes * 60000));
          else alarms.delete(name);
          ev.alarm.emit({ name, scheduledTime, ...(info.periodInMinutes ? { periodInMinutes: info.periodInMinutes } : {}) });
        };
        alarms.set(name, setTimeout(fire, first));
      },
      onAlarm: ev.alarm,
    },
    storage: { local: ctx.local, session: ctx.session },
    tabs: {
      async get(id: number) { return b.tabObject(b.tab(id)); },
      async query(q: { active?: boolean; windowId?: number; currentWindow?: boolean; lastFocusedWindow?: boolean; url?: string } = {}) {
        const focused = q.windowId === undefined && (q.currentWindow || q.lastFocusedWindow);
        if (focused) await b.syncWindows();
        const windowId = q.windowId ?? (focused ? b.lastFocused : undefined);
        if (q.active === true && windowId !== undefined) {
          const id = b.active.get(windowId);
          const tab = id === undefined ? undefined : b.tabs.get(id);
          return tab?.windowId === windowId && (q.url === undefined || tab.url === q.url) ? [b.tabObject(tab)] : [];
        }
        const result: ReturnType<Browser["tabObject"]>[] = [];
        for (const t of b.tabs.values()) {
          if ((windowId !== undefined && t.windowId !== windowId) || (q.url !== undefined && t.url !== q.url)) continue;
          if (q.active !== undefined && (b.active.get(t.windowId) === t.id) !== q.active) continue;
          result.push(b.tabObject(t));
        }
        return result;
      },
      async create(props: { url?: string; active?: boolean; windowId?: number; fastRead?: boolean; ephemeralStore?: boolean }) {
        const windowId = props.windowId ?? (b.windows.has(b.lastFocused) ? b.lastFocused : [...b.windows.keys()][0]);
        const tab = await b.create(windowId ?? "new", props.active === false, props.fastRead === true, props.ephemeralStore === true);
        const context = tab.context;
        if (props.active !== false) {
          b.markActive(tab);
          b.focusWindow(tab.windowId);
        }
        if (props.url) {
          tab.url = props.url;
          tab.status = "loading";
          void b.host.call("browsingContext.navigate", { context, url: props.url, wait: "none" }).catch(() => {});
        }
        return b.tabObject(tab);
      },
      async update(id: number, props: { url?: string; active?: boolean }) {
        const tab = b.tab(id);
        if (props.url) await b.host.call("browsingContext.navigate", { context: tab.context, url: props.url, wait: "none" });
        if (props.active) {
          await b.host.call("browsingContext.activate", { context: tab.context });
          b.markActive(tab);
          b.focusWindow(tab.windowId);
        }
        return b.tabObject(tab);
      },
      async remove(ids: number | number[]) {
        for (const id of typeof ids === "number" ? [ids] : ids) await b.host.call("browsingContext.close", { context: b.tab(id).context });
      },
      async move(ids: number | number[], props: { windowId: number; index?: number }) {
        const moved = [];
        for (const id of typeof ids === "number" ? [ids] : ids) {
          const tab = b.tab(id);
          await b.moveTab(tab, props.windowId, true);
          moved.push(b.tabObject(tab));
        }
        return typeof ids === "number" ? moved[0] : moved;
      },
      async sendMessage(id: number, msg: unknown, opts: { frameId?: number } = {}) {
        const [frame] = b.targets({ tabId: id, frameIds: [opts.frameId ?? 0] });
        const deliver = `(json) => { const shim = window[${JSON.stringify(KEY)}]; if (!shim) throw new Error("Could not establish connection. Receiving end does not exist."); return shim.deliver(json); }`;
        // An action an agent asked for (background.js act) comes as a user's
        // gesture, so the popup a click opens is not blocked (11-29).
        const act = typeof msg === "object" && msg !== null && "act" in msg && msg.act === true;
        const r = await b.host.call<CallResult>("script.callFunction", { functionDeclaration: deliver, arguments: [{ type: "string", value: JSON.stringify(msg) }], target: { context: frame.context, sandbox: SANDBOX }, awaitPromise: true, ...(act ? { userActivation: true } : {}) });
        if (r.type === "exception") throw new Error(r.exceptionDetails.text);
        return scriptValue(r.result) ?? undefined;
      },
      async captureVisibleTab(windowId?: number, opts: { format?: string } = {}) {
        const win = windowId ?? b.lastFocused;
        const tabId = b.active.get(win);
        if (tabId === undefined) throw new Error(`No window with id: ${win}.`);
        const { data } = await b.host.call<{ data: string }>("browsingContext.captureScreenshot", { context: b.tab(tabId).context, ...(opts.format === "jpeg" ? { format: { type: "image/jpeg" } } : {}) });
        return `data:image/${opts.format === "jpeg" ? "jpeg" : "png"};base64,${data}`;
      },
      onCreated: ev.tabCreated, onUpdated: ev.tabUpdated, onRemoved: ev.tabRemoved, onActivated: ev.tabActivated,
      onReplaced: ev.never, onAttached: ev.tabAttached,
    },
    windows: {
      WINDOW_ID_NONE: -1,
      async get(id: number, opts: { populate?: boolean } = {}) { await b.syncWindows(); return b.windowObject(id, opts.populate); },
      async getAll(opts: { populate?: boolean } = {}) { await b.syncWindows(); return [...b.windows.keys()].map((id) => b.windowObject(id, opts.populate)); },
      async getLastFocused(opts: { populate?: boolean } = {}) {
        await b.syncWindows();
        const id = b.windows.has(b.lastFocused) ? b.lastFocused : [...b.windows.keys()][0];
        if (id === undefined) throw new Error("No last-focused window");
        return b.windowObject(id, opts.populate);
      },
      async create(props: { url?: string | string[]; tabId?: number; focused?: boolean; left?: number; top?: number; width?: number; height?: number }) {
        let tab: Tab;
        if (props.tabId !== undefined) {
          tab = b.tab(props.tabId);
          await b.moveTab(tab, "new", props.focused === false);
        } else {
          tab = await b.create("new", props.focused === false);
        }
        if (props.focused !== false) b.focusWindow(tab.windowId);
        const context = tab.context;
        const url = Array.isArray(props.url) ? props.url[0] : props.url;
        if (url) {
          tab.url = url;
          tab.status = "loading";
          void b.host.call("browsingContext.navigate", { context, url, wait: "none" }).catch(() => {});
        }
        await setBounds(tab.windowId, props);
        return b.windowObject(tab.windowId, true);
      },
      async update(id: number, props: { focused?: boolean; left?: number; top?: number; width?: number; height?: number; state?: string }) {
        b.win(id);
        await setBounds(id, props);
        if (props.focused) {
          const tabId = b.active.get(id);
          if (tabId !== undefined) await b.host.call("browsingContext.activate", { context: b.tab(tabId).context });
          if (b.lastFocused !== id) { b.lastFocused = id; ev.winFocus.emit(id); }
        }
        return b.windowObject(id);
      },
      onCreated: ev.winCreated, onRemoved: ev.winRemoved, onFocusChanged: ev.winFocus,
    },
    scripting: {
      async executeScript(inj: { target: { tabId: number; frameIds?: number[]; allFrames?: boolean }; func?: (...a: never[]) => unknown; args?: unknown[]; files?: string[]; world?: string }) {
        const world = inj.world ?? "ISOLATED";
        if (inj.target.allFrames) await b.host.call("webkit:refreshFrames", { context: b.tab(inj.target.tabId).context });
        const files = inj.func === undefined && !!inj.files?.length;
        const frames = b.targets(inj.target, files || (inj.target.frameIds?.length ?? 0) > 1);
        if (!frames.length) return [];
        const script = inj.func ? { functionDeclaration: injected(inj.func.toString(), world) } : await b.scriptFiles(inj.files ?? [], world);
        const results = await Promise.allSettled(frames.map((f) => b.run(f, script, inj.args ?? [], ctx.preloads, world)));
        const replies: { frameId: number; documentId: string; result: unknown }[] = [];
        let failure: PromiseRejectedResult | undefined;
        let succeeded = false;
        for (const [i, frame] of frames.entries()) {
          const reply = results[i];
          if (reply.status === "fulfilled") succeeded = true;
          else {
            if (files && frame.frameId !== 0 && reply.reason instanceof Error && reply.reason.message === `no such frame: ${frame.context}`) continue;
            failure ??= reply;
          }
          replies.push({ frameId: frame.frameId, documentId: frame.context, result: reply.status === "fulfilled" ? reply.value : undefined });
        }
        if (!succeeded && failure) throw failure.reason;
        return replies;
      },
    },
    cookies: {
      async getAll(filter: { url?: string; domain?: string; name?: string } = {}) {
        return (await cookiesWhere(filter)).map(cookieObject);
      },
      async set(d: { url: string; name: string; value?: string; domain?: string; path?: string; secure?: boolean; httpOnly?: boolean; sameSite?: string; expirationDate?: number }) {
        // No domain makes a host-only cookie, as in Chrome; a domain makes one for its subdomains too.
        const domain = d.domain ? `.${d.domain.replace(/^\./, "")}` : new URL(d.url).hostname;
        const cookie = {
          name: d.name, value: { type: "string", value: d.value ?? "" }, domain, path: d.path ?? "/", secure: !!d.secure, httpOnly: !!d.httpOnly,
          ...(d.sameSite ? { sameSite: d.sameSite === "no_restriction" ? "none" : d.sameSite } : {}),
          ...(d.expirationDate !== undefined ? { expiry: Math.round(d.expirationDate) } : {}),
        };
        await b.host.call("storage.setCookie", { cookie });
        return cookieObject({ ...cookie, sameSite: cookie.sameSite ?? "default" });
      },
      async remove(d: { url: string; name: string }) {
        for (const c of await cookiesWhere({ url: d.url, name: d.name })) {
          await b.host.call("storage.deleteCookies", { filter: { name: c.name, domain: c.domain, path: c.path } });
        }
        return { url: d.url, name: d.name, storeId: "0" };
      },
    },
    // What only Harness Browser has (bridge header).
    harness: {
      pageKey: PAGE_KEY,
      dialogs(tabId: number, policy: { accept?: boolean; text?: string | null } | null) {
        return b.host.call("webkit:dialogs", { context: b.tab(tabId).context, ...(policy ? { policy } : {}) });
      },
      dialogSeq: () => b.dialogSeq(),
      dialogsSince: (tabId: number, since: number) => b.dialogsSince(tabId, since),
      captureTab(tabId: number, opts: { format?: string; viewport?: unknown; masks?: unknown[]; crop?: unknown } = {}) {
        return b.host.call<{ data: string; width: number; height: number }>("browsingContext.captureScreenshot", {
          context: b.tab(tabId).context,
          ...(opts.format === "jpeg" ? { format: { type: "image/jpeg" } } : {}),
          ...(opts.viewport ? { viewport: opts.viewport } : {}),
          ...(opts.masks?.length ? { masks: opts.masks } : {}),
          ...(opts.crop ? { crop: opts.crop } : {}),
        });
      },
      pdf(tabId: number, rect?: { x: number; y: number; width: number; height: number }) {
        return b.host.call<{ data: string; bytes: number }>("webkit:pdf", { context: b.tab(tabId).context, ...(rect ? { rect } : {}) });
      },
      armDownload: (tabId: number, timeoutMs?: number) => b.armDownload(tabId, timeoutMs),
      waitDownload: (downloadId: string, timeoutMs?: number) => b.waitDownload(downloadId, timeoutMs),
      cancelDownload: (tabId: number, downloadId?: string) => b.cancelDownload(tabId, downloadId),
      stats: () => b.host.call("webkit:stats"),
      hibernate(tabId: number, hibernated: boolean) {
        return b.host.call("webkit:hibernate", { context: b.tab(tabId).context, hibernated });
      },
      async mainText(target: { tabId: number; frameIds: number[] }, func: (...args: never[]) => unknown, args: (boolean | number | string)[]) {
        const [frame] = b.targets(target);
        if (!frame) return null;
        const reply = await b.callFunction({
          functionDeclaration: func.toString(),
          arguments: args.map((value) => ({ type: typeof value, value })),
          target: { context: frame.context }, awaitPromise: true,
        });
        if (reply.type === "exception") throw new Error(reply.exceptionDetails.text);
        return typeof reply.result.value === "string" ? reply.result.value : null;
      },
      async tabInventory() {
        await b.syncWindows();
        const windows = [...b.windows.keys()];
        return {
          tabs: Array.from(b.tabs.values(), (tab) => b.tabObject(tab)),
          windows,
          last: b.windows.has(b.lastFocused) ? b.lastFocused : windows[0],
        };
      },
      navigate(tabId: number, url: string) {
        return b.host.call("browsingContext.navigate", { context: b.tab(tabId).context, url, wait: "commit" });
      },
      code: ctx.code,
      // Real input into the tab (webkit/host/Input.swift)
      async input(tabId: number, action: string, params: Record<string, unknown> = {}) {
        const context = b.tab(tabId).context;
        if (action === "webarea") return b.host.call("webkit:webarea", { context });
        return b.host.call("webkit:input", { ...params, context, action });
      },
      // Puts the tab on the user's screen in front for a handoff, or back.
      async show(tabId: number, show: boolean | null, presentation: string, takeOver: boolean) {
        const tab = b.tabs.get(tabId);
        if (!tab) return { shown: false };
        const result = await b.host.call<{ shown: boolean }>("webkit:show", { context: tab.context, show, presentation, takeOver });
        const now = b.tabs.get(tabId);
        return { shown: result.shown, ...(now && { tab: b.tabObject(now) }) };
      },
      onPresentationEnded: ev.presentationEnded,
      async importCookies(list: SafariCookie[], stamp: string) {
        const { namespace, store } = await b.cookieStore();
        return receiveSafariCookies(namespace, stamp, list, {
          identity: async () => store,
          held: (stored) => b.host.call<{ positions: number[] }>("webkit:heldCookies", { stored }).then((reply) => reply.positions),
          prepare: (set) => b.host.call<{ rows: CookiePreparation[] }>("webkit:prepareCookies", { set }).then((reply) => reply.rows),
          recover: (pending) => b.host.call<{ rows: { position: number; digest: string }[] }>("webkit:recoverCookies", { pending }).then((reply) => reply.rows),
          apply: (set, remove) => b.host.call("webkit:syncCookies", { set, remove }),
        });
      },
    },
  };

  // The app's windows show on no display, so only their size counts: it is
  // the page's viewport. left and top are kept as asked.
  async function setBounds(id: number, p: { left?: number; top?: number; width?: number; height?: number }) {
    if (p.left === undefined && p.top === undefined && p.width === undefined && p.height === undefined) return;
    const name = await b.clientWindow(id);
    const rect = p.width === undefined && p.height === undefined || name === undefined
      ? undefined
      : await b.host.call<{ width: number; height: number }>("webkit:setWindowRect", { clientWindow: name, ...(p.width === undefined ? {} : { width: p.width }), ...(p.height === undefined ? {} : { height: p.height }) });
    const [left, top, width, height] = b.win(id).bounds ?? [0, 0, 0, 0];
    b.win(id).bounds = [p.left ?? left, p.top ?? top, rect?.width ?? width, rect?.height ?? height];
  }

  const dispose = () => {
    for (const off of forwarders) off();
    b.events.message.removeListener(onPageMessage);
    b.events.port.removeListener(onPort);
    b.events.frameGone.removeListener(onFrameGone);
    for (const key of [...ports.keys()]) closePort(key, true);
    for (const t of alarms.values()) clearTimeout(t);
    alarms.clear();
  };
  return { api, dispose };
}

// background.js as Safari runs it: upgrades.js and background.js in one scope, given browser.*, a WebSocket that presents the.
async function runBackground(api: object, userAgent: string): Promise<() => void> {
  const sources = await Promise.all((MANIFEST.background.scripts as string[]).map((f) => Bun.file(join(EXT, f)).text()));
  const sockets = new Set<WebSocket>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  // An unloaded background's late callbacks (a socket's close) start nothing.
  let unloaded = false;
  class ExtensionSocket extends WebSocket {
    constructor(url: string | URL) {
      if (unloaded) throw new Error("the extension was unloaded");
      super(url, { headers: { Origin: ORIGIN } });
      sockets.add(this);
      this.addEventListener("close", () => sockets.delete(this), { once: true });
    }
  }
  const later = (fn: (...a: unknown[]) => void, ms?: number, ...a: unknown[]) => {
    const t = setTimeout(() => { timers.delete(t); fn(...a); }, ms);
    if (unloaded) clearTimeout(t);
    else timers.add(t);
    return t;
  };
  const every = (fn: (...a: unknown[]) => void, ms?: number, ...a: unknown[]) => {
    const t = setInterval(fn, ms, ...a);
    if (unloaded) clearInterval(t);
    else timers.add(t);
    return t;
  };
  const cancel = (t: ReturnType<typeof setTimeout>) => { timers.delete(t); clearTimeout(t); };
  const run = new Function("browser", "chrome", "WebSocket", "navigator", "createImageBitmap", "OffscreenCanvas", "FileReader", "setTimeout", "setInterval", "clearTimeout", "clearInterval", "getBridgeKey", sources.join("\n;\n"));
  run(api, undefined, ExtensionSocket, { userAgent }, createImageBitmap, OffscreenCanvas, FileReader, later, every, cancel, cancel, readBridgeKey);
  return () => {
    unloaded = true;
    for (const t of timers) clearTimeout(t);
    timers.clear();
    for (const s of sockets) s.close(1000, "browser bridge stopping");
  };
}

async function main() {
  const { values } = parseArgs({
    options: {
      "daemon-port": { type: "string", default: String(DAEMONS.webkit.ws) },
      state: { type: "string", default: join(homedir(), ".local/share/browser-harness/webkit") },
    },
  });
  mkdirSync(values.state!, { recursive: true });
  const code = bridgeHash();
  const idsFile = join(values.state!, "ids.json");
  const ids = browserIds(idsFile);
  const storage = storageArea(join(values.state!, "storage.json"));
  const session = storageArea();
  const host = await Host.launch();
  console.log(`[webkit] Harness Browser started, ${host.userAgent}`);
  const b = new Browser(host, idsFile, ids);
  await b.start();
  // A site may drop an imported cookie at any time, and an import whose Safari cookies did not change stops at the watermark.
  void b.cookieStore()
    .then(({ namespace, store }) => recheckSafariCookies(namespace, store))
    .catch((e: unknown) => console.error(`[webkit] cookie store not rechecked: ${e instanceof Error ? e.message : String(e)}`));

  const [dialogs, start] = await Promise.all(["dialogs.js", "start.js"].map((f) => Bun.file(join(EXT, f)).text()));
  const [page, shim] = await Promise.all([b.register(pagePreload(dialogs)), b.register(shimPreload(start))]);
  const preloads: Preloads = { page, shim };
  await host.call("script.addPreloadScript", page);
  await host.call("script.addPreloadScript", { ...shim, arguments: [{ type: "channel", value: { channel: "harness" } }, { type: "replyChannel", value: { channel: "harness" } }], sandbox: SANDBOX });

  let current: Extension | null = null;
  let unload: (() => void) | null = null;
  const load = async (startup: boolean) => {
    unload?.();
    current?.dispose();
    current = makeApi(b, { local: storage, session, preloads, code, reload: () => void load(false) });
    await current.api.storage.local.set({ daemonPort: Number(values["daemon-port"]) });
    unload = await runBackground(current.api, host.userAgent);
    if (startup) (current.api.runtime.onStartup as Ev).emit();
    console.log(`[webkit] extension ${startup ? "started" : "reloaded"}, daemon port ${values["daemon-port"]}`);
  };
  await load(true);

  let stopping = false;
  const stop = async (why: string, code = 0) => {
    if (stopping) return;
    stopping = true;
    console.log(`[webkit] stopping: ${why}`);
    unload?.();
    current?.dispose();
    await host.close();
    process.exit(code);
  };
  process.on("SIGINT", () => void stop("SIGINT"));
  process.on("SIGTERM", () => void stop("SIGTERM"));
  // The app ends only by crashing while the bridge runs.
  await stop(await host.closed, 1);
}

if (import.meta.main) await main();
