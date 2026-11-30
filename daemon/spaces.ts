// Agent windows: every tab the harness opens goes into a Safari window of
// the agent's own, never into one of the user's windows or tab groups (his
// ask of 09-28).
// It opens behind his window, without focus, on the daemon's /space page,
// titled with the assignment's name, which labels the window for him. The
// page also lets the extension find the window after it reloads, which
// gives every window a new id (adopt in background.js): about:blank runs no
// content script to keep the window's id.
//
// Each window opens at a size no other window has, by which its window
// number is learned (place.ts windowNumberOf); a caller with Accessibility
// finds it by that number to cancel a print sheet or a client certificate
// prompt left on it (sheets.ts), and real input to bring it on screen
// (tools.ts). A sheet makes its window taller, so the size names it only
// as it opens.
//
// A turn's end or its agent's exit ends an empty owned window: an exited
// agent can use none of its windows again. Only a caller's own call may
// start a Safari the user quit; ended windows wait while it is gone.
// The windows are saved as they change, so a restarted daemon picks up
// where the last left off (loadSpaces).

import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { bridge, TimedOut, type RequestOptions } from "./bridge.ts";
import { BROWSER_NAME, httpPort } from "./front.ts";
import { note } from "./journal.ts";
import { alive, currentOwner, currentTask, inTurn, matchesTask, runAs, taskFamily, watchOwner } from "./owner.ts";
import { agentPlacement, agentWindows, onAgents, toAgentScreen, toUserScreen, windowNumberOf } from "./place.ts";
import { closeTab, endUntrackedTurns, heldTab, linkDropped, stillFinding, windowPageClosed, type TabInfo } from "./tools.ts";

type Size = { width: number; height: number };
// name: the window's name, which labels it for the user
// id: this window alone, in its page's address
// done: the agent's turn ended (turnEnded); the window ends once it holds
// nothing but its page, and its agent's next open clears it
// shownFor: the calls that brought it onto the user's screen for him (an
// activate, a handoff), each until its turn or the handoff ends
// moved: he moved it off the Agents display himself; it stays where he put it
// home: the id of the Agents display it was last seen on (place.ts)
// page: the tab its page was last found in, and the extension connection
// that listed it (bridge.extensionInfo), which knows it once Safari no
// longer gives the page's address: a close Safari would not let the
// extension make sends the tab to a blank page (background.js tabs.close),
// and on 11-18 agent 99234's ended window so lost its page and was held for
// it as for a page of the user's. A Safari that started again may give the
// id to another tab, so it counts only on that connection.
// number: its window number on screen, learned as it opened (numberOf)
export type Space = { name: string; key: string; id: string; window: number; size: Size; number?: number; owner?: number; task?: string; done?: true; used?: number; proof?: string; shownFor?: Shown[]; moved?: true; home?: number; page?: { tab: number; link?: number } };
export type Shown = { owner?: number; task?: string; handoff?: true };

const spaces = new Map<string, Space>();
const making = new Map<string, Promise<Space>>();
// Ended while the extension was gone, their pages still open.
const ended = new Set<Space>();
// Safari's tabs are listed on this cadence only to notice what the user did
// to agent windows himself; what the harness does sweeps at once (turnEnded,
// and the extension's connect in tools.ts). Every 5 s, it was 12 lists a
// minute while an agent ran (10-21 audit).
const SWEEP_MS = 60_000;
const IDLE_MS = 2 * 60_000;
// Its live page (mission.ts), which the daemon serves on this port.
const PAGE = `http://127.0.0.1:${httpPort()}/space`;

// Window sizes no other window is likely to have, one per assignment, from
// a random start so a restarted daemon does not reuse its last run's. The
// extension makes a window taller still while another has its size, and
// the window keeps the size Safari gave it.
let sized = Math.floor(Math.random() * 5000);
const MIN_WIDTH = 1000;
function nextSize(): Size {
  const n = sized++;
  return { width: MIN_WIDTH + (n % 250), height: 780 + (Math.floor(n / 250) % 20) * 5 };
}

// An assignment's name, which labels its window: the task's group, or
// "agent", with the agent's process id, which keeps two agents apart, and
// a window number when a window already has it. Quotes and % would blur
// the name in the window's page address.
function spaceName(group: string | undefined, owner: number | undefined): string {
  const label = (group ?? "").replace(/[%"“”]/g, "").replace(/\s+/g, " ").trim().slice(0, 40).trim();
  const who = owner === undefined ? "agent" : `agent ${owner}`;
  const base = label ? `${label} (${who})` : who;
  const taken = new Set([...spaces.values(), ...ended].map((s) => s.name));
  if (!taken.has(base)) return base;
  let n = 2;
  while (taken.has(`${base}, window ${n}`)) n++;
  return `${base}, window ${n}`;
}

const isPage = (t: TabInfo, s: Space) => (t.url ? t.url.startsWith(`${PAGE}?id=${s.id}&`) : t.id === s.page?.tab && s.page.link === bridge.extensionInfo?.connectedAt);

// The tabs in s's window besides its page. A lone blank tab of Safari's
// own, no address, holds nothing: counted as a page, it held six ended
// windows open on 10-30. Beside other tabs, a tab with no address may be a
// page still loading.
function pagesIn(inWindow: TabInfo[], s: Space): TabInfo[] {
  return inWindow.length === 1 && !inWindow[0].url ? [] : inWindow.filter((t) => !isPage(t, s));
}

// Whether tabs, all in one window, are the user's: at least one at a web or
// file address, as a link he opens is, and none the harness's. Safari's
// blank tab and Start Page (favorites://) count for neither: on 11-20 a
// sweep took check-live's ended window, holding only its Start Page, for
// his and moved it onto his screen.
function holdsUsers(tabs: TabInfo[]): boolean {
  return tabs.some((t) => /^(https?|file):/i.test(t.url ?? "")) && !tabs.some((t) => heldTab(t.id) || isSpacePage(t));
}

// Requests no agent's own call makes (sweeps, the space tool, the
// agents page) never start a Safari the user quit, even one he quit after
// they looked (socket in bridge.ts).
const quiet: RequestOptions = { start: false };

const listTabs = async (options = quiet) => (await bridge.request("tabs.list", [], undefined, options)) as TabInfo[];

async function identify(space: Space, tab: number): Promise<void> {
  const proof = randomUUID();
  const result = await bridge.tab(tab, "eval", [`(() => { history.replaceState({ ...history.state, safariHarnessSpace: ${JSON.stringify(proof)} }, ""); return true; })()`], undefined, undefined, quiet).catch(() => null) as { result?: unknown } | null;
  if (result?.result !== true) return;
  space.proof = proof;
  save();
}

// Ended windows Safari answered it no longer has: a listing that shows
// neither the window nor its page asks Safari no more about one. The
// agents page, polled every 2 s, resolved each of 18 such windows' gone
// windows every time (11-06).
const goneWindows = new WeakSet<Space>();

// Browser window aliases and the original page's history state establish
// ownership independently of a copied address.
async function located(space: Space, tabs?: TabInfo[], options = quiet): Promise<TabInfo[]> {
  const all = tabs ?? (await listTabs(options));
  const shown = all.some(t => t.windowId === space.window);
  const over = ended.has(space);
  if (!shown && over && goneWindows.has(space) && !all.some(t => isPage(t, space))) return [];
  let answered = true;
  let window = shown ? space.window : await bridge.request("windows.resolve", [space.window], undefined, options).catch(() => {
    answered = false;
    return null;
  }) as number | null;
  if (window === null && space.proof) {
    const pages = all.filter(t => isPage(t, space) && pageAt(t) !== undefined);
    if (pages.length === 1) {
      const result = await bridge.tab(pages[0].id, "eval", ["history.state?.safariHarnessSpace ?? null"], undefined, undefined, options).catch(() => null) as { result?: unknown } | null;
      if (result?.result === space.proof) window = pages[0].windowId ?? null;
    }
  }
  if (window === null) {
    if (answered && over) goneWindows.add(space);
    return [];
  }
  goneWindows.delete(space);
  if (window !== space.window) {
    space.window = window;
    save();
  }
  const owned = all.filter(t => t.windowId === window);
  const page = owned.find(t => isPage(t, space) && pageAt(t) !== undefined);
  const link = bridge.extensionInfo?.connectedAt;
  if (page && (page.id !== space.page?.tab || link !== space.page.link)) {
    space.page = { tab: page.id, link };
    save();
  }
  if (!space.proof && page) await identify(space, page.id);
  return owned;
}

function spaceKey(group: string | undefined, isolated = false): string {
  const owner = currentOwner();
  const task = currentTask();
  if (task === undefined) return `${owner ?? "daemon"}:${group ?? ""}`;
  return isolated ? JSON.stringify([owner ?? null, task, "", group ?? ""]) : JSON.stringify([owner ?? null, taskFamily(task), "family"]);
}

function* matchingSpaces(key: string, isolated = false): Generator<Space> {
  const found = spaces.get(key);
  if (found) {
    yield found;
    return;
  }
  const owner = currentOwner();
  const task = currentTask();
  if (task === undefined || isolated) return;
  for (const space of spaces.values()) {
    if (space.owner !== owner || space.task !== task) continue;
    const parts = JSON.parse(space.key) as unknown;
    if (Array.isArray(parts) && parts.length === 3 && parts[2] !== "family") yield space;
  }
}

function matchesSpaceTask(space: Space, owner: number | undefined, task?: string): boolean {
  if (matchesTask(space, owner, task)) return true;
  if (task === undefined || space.owner !== owner || space.task !== taskFamily(task)) return false;
  const parts = JSON.parse(space.key) as unknown;
  return Array.isArray(parts) && parts[2] === "family";
}

// The calling agent's window for group, never a new one: on 10-23 each
// open of /agents from an agent made it a window of its own (tools.ts).
export function heldSpace(group?: string): Space | undefined {
  return matchingSpaces(spaceKey(group)).next().value;
}

// The window an open by the calling agent goes in, made when it has none
// or the user closed it. A tab list that times out leaves the window as it
// was: on 10-16 an open failed "extension request tabs.list timed out after
// 5000ms" on a Mac too loaded for Safari to list its tabs in 5 s (smoke run
// after the deploy). Only lost, the window an open just found gone, is then
// made anew. A stuck extension's error still fails the open at once. Only
// an agent's own open may start a Safari the user quit (options).
export async function spaceWindow(group?: string, lost?: Space, isolated = false, options: RequestOptions = {}): Promise<Space> {
  const owner = currentOwner();
  const task = currentTask();
  const key = spaceKey(group, isolated);
  for (const had of matchingSpaces(key, isolated)) {
    const inWindow = await located(had, undefined, options).catch((e: unknown) => {
      if (e instanceof TimedOut) return undefined;
      throw e;
    });
    if (inWindow === undefined ? had !== lost : inWindow.length > 0) {
      delete had.done;
      save();
      return had;
    }
    await end(had);
  }
  let made = making.get(key);
  if (!made) {
    made = (async () => {
      const id = randomUUID();
      const name = spaceName(group, owner);
      const size = nextSize();
      const page = `${PAGE}?id=${id}&name=${encodeURIComponent(name)}&size=${size.width}x${size.height}`;
      const placement = await agentPlacement(size);
      const w = (await bridge.request("windows.open", [page, size, placement?.bounds], undefined, options)) as { windowId: number; tabId: number; size?: Size };
      const space: Space = { key, id, window: w.windowId, name, size: w.size ?? size, owner, ...(task === undefined ? {} : { task: isolated ? task : taskFamily(task) }), used: Date.now(), page: { tab: w.tabId, link: bridge.extensionInfo?.connectedAt } };
      spaces.set(key, space);
      watchExit(owner);
      sweepSoon();
      save();
      await identify(space, w.tabId);
      await numberOf(space);
      const location = await agentWindows([space.size]).catch(() => undefined);
      if (location?.at[0] === "agents") space.home = location.agents;
      note("window opened", { name, owner: owner ?? null });
      return space;
    })();
    making.set(key, made);
    made.finally(() => making.delete(key)).catch(() => {});
  }
  return made;
}

// The extension refused space's window as none it made for an agent
// (background.js agentWindow): its page, which located followed, is in a
// window Safari restored under a new id, or one the user moved it to. The
// space ends as any other; the agent's next open makes a new window.
export async function refusedSpace(space: Space): Promise<void> {
  note("window refused", { name: space.name, window: space.window });
  await end(space);
}


type Kept = Space;
let spacesFile: string | undefined;
// the used time the file of windows holds for each, as last written (save)
const written = new WeakMap<Space, number>();
let taskTracked: ((owner: number | undefined) => boolean | undefined) | undefined;
let inspectUntracked = false;

export function loadSpaces(path: string, tracked: (owner: number | undefined) => boolean | undefined): void {
  spacesFile = path;
  taskTracked = tracked;
  inspectUntracked = true;
  let saved: { spaces?: Kept[]; ended?: Kept[] } = {};
  try {
    saved = JSON.parse(readFileSync(path, "utf8")) as typeof saved;
  } catch {
    // none kept yet
  }
  for (const s of saved.spaces ?? []) {
    spaces.set(s.key, s);
    watchExit(s.owner);
    sweepSoon();
  }
  for (const s of saved.ended ?? []) { ended.add(s); watchExit(s.owner); }
  sweepSoon();
}

export function inspectUntrackedWindows(): void {
  if (!taskTracked) return;
  inspectUntracked = true;
  sweepSoon();
}

const exitWatched = new Set<number>();

function watchExit(owner: number | undefined) {
  if (owner === undefined || exitWatched.has(owner)) return;
  exitWatched.add(owner);
  watchOwner(owner, () => {
    exitWatched.delete(owner);
    unshow(owner, undefined);
    void turnEnded(owner).catch(() => {});
  });
}

function save() {
  if (!spacesFile) return;
  const kept = (s: Space): Kept => ({ key: s.key, id: s.id, window: s.window, name: s.name, size: s.size, ...(s.number === undefined ? {} : { number: s.number }), owner: s.owner, ...(s.task === undefined ? {} : { task: s.task }), ...(s.done ? { done: true } : {}), ...(s.used === undefined ? {} : { used: s.used }), ...(s.proof === undefined ? {} : { proof: s.proof }), ...(s.shownFor?.length ? { shownFor: s.shownFor } : {}), ...(s.moved ? { moved: true } : {}), ...(s.home === undefined ? {} : { home: s.home }), ...(s.page === undefined ? {} : { page: s.page }) });
  try {
    const pending = `${spacesFile}.tmp`;
    writeFileSync(pending, JSON.stringify({ version: 2, spaces: [...spaces.values()].map(kept), ended: [...ended].map(kept) }), { mode: 0o600 });
    renameSync(pending, spacesFile);
    for (const s of [...spaces.values(), ...ended]) if (s.used !== undefined) written.set(s, s.used);
  } catch (e) {
    console.error("[browser-harness] window list not written:", e instanceof Error ? e.message : e);
  }
}

// What an agent window's page says in its address (spaceWindow): the
// window's id and name, and the size asked for it, which marks the page as
// the window's own; Safari may have made the window taller (Space.size). A
// copy the user opened from /agents, which links pages by id and name
// alone, is his.
function pageAt(t: TabInfo): { tab: number; window: number; id: string; name: string; size: Size } | undefined {
  if (!t.url?.startsWith(`${PAGE}?`) || t.windowId === undefined) return undefined;
  const q = new URL(t.url).searchParams;
  const [width, height] = (q.get("size") ?? "").split("x").map(Number);
  const id = q.get("id");
  const name = q.get("name");
  return id && name && width && height ? { tab: t.id, window: t.windowId, id, name, size: { width, height } } : undefined;
}

// A space's window number, learned by its size when unknown: as its window
// opens, or for one a daemon before window numbers saved.
async function numberOf(s: Space): Promise<number | undefined> {
  if (s.number !== undefined) return s.number;
  s.number = await windowNumberOf(s.size).catch(() => undefined);
  if (s.number !== undefined) save();
  return s.number;
}

// The window number of the agent window with the extension's id window.
export async function agentWindowNumber(window: number): Promise<number | undefined> {
  const space = [...spaces.values()].find((s) => s.window === window);
  return space && numberOf(space);
}

// sheets lists the windows to look at for a print sheet (lookForSheet),
// looked says a caller looked at one, and windows gives each agent
// window's number, for a caller cancelling a client certificate prompt on
// agent windows alone (sheets.ts). A window whose number is not known yet
// is left for the next caller. None asks anything of a quit Safari.
export async function spaceTool(a: Record<string, unknown>): Promise<unknown> {
  switch (a.op) {
    case "sheets": {
      const known = new Set([...spaces.values(), ...ended]);
      for (const s of unlooked.keys()) if (!known.has(s)) unlooked.delete(s);
      const windows = [];
      for (const [s, look] of unlooked) {
        const number = await numberOf(s);
        if (number !== undefined) windows.push({ id: s.id, window: number, look });
      }
      return { windows };
    }
    case "looked": {
      const s = [...unlooked.keys()].find((k) => k.id === a.id);
      if (!s) return { ok: false };
      if (unlooked.get(s) === a.look) unlooked.delete(s);
      // the close its sheet held goes again now, not at its next try
      if (a.cancelled === true && unclosed.delete(s)) void sweep().catch(() => {});
      return { ok: true };
    }
    case "windows": {
      const numbers = [];
      for (const s of spaces.values()) {
        const number = await numberOf(s);
        if (number !== undefined) numbers.push(number);
      }
      return { windows: numbers };
    }
  }
  throw new Error("space op must be sheets, looked, or windows");
}

// A print sheet a frame of a page raised stays on its window once the
// harness has closed that tab: Safari then draws the window above every
// app's, and the window's own page does not close, so that close was
// asked again until the user pressed Cancel (11-11). The daemon has no
// Accessibility to cancel it; its callers do (sheets.ts). Each window to
// look at, one a close took a tab from or whose page would not close,
// gets the number of its latest look, so a look made before a later close
// leaves that close's look due.
const unlooked = new Map<Space, number>();
let looks = 0;

export function lookForSheet(window: number | undefined): void {
  const space = [...spaces.values(), ...ended].find((s) => s.window === window);
  if (space) unlooked.set(space, ++looks);
}

// A window page Safari would not close (a native sheet holds it, or the
// extension does not answer) is asked again after one, two, then four
// minutes, then every 15: in the daemon log of 09-30 to 10-16 one lost
// window's close failed 69 times in 5.7 min, one try each sweep, each a
// wait in the extension's queue, and a page left after its third try
// stayed open until the daemon started again. A page already gone is
// closed. A close the extension's link took down with it was never
// answered: the sweep stops there, and the next connection's sweep asks
// again at once (onConnect in tools.ts). On 10-28 and 10-29 the journal
// noted 149 agents' cleanups failed by a dropped link in 18 hours.
const CLOSE_RETRY_MS = [60_000, 120_000, 240_000];
const SLOW_RETRY_MS = 15 * 60_000;
const unclosed = new Map<Space | string, { tries: number; at: number }>();

export function closeRetryMs(tries: number): number {
  return CLOSE_RETRY_MS[tries - 1] ?? SLOW_RETRY_MS;
}

function failedClose(key: Space | string, name: string, error: string): void {
  const tries = (unclosed.get(key)?.tries ?? 0) + 1;
  const wait = closeRetryMs(tries);
  unclosed.set(key, { tries, at: Date.now() + wait });
  note("window not closed", { name, error, retryS: wait / 1000 });
}

async function end(space: Space) {
  // once: each sweep ends again a window whose page is still open
  if (spaces.get(space.key) === space) {
    spaces.delete(space.key);
    note("window ended", { name: space.name, owner: space.owner ?? null });
  }
  ended.add(space);
  save();
  if (!bridge.connected || !space.done) return;
  // A page whose close failed is looked for again only once its next try is
  // due: until then a sweep would list Safari's tabs for nothing.
  const failed = unclosed.get(space);
  if (failed && Date.now() < failed.at) return;
  const inWindow = await located(space);
  // a Safari that started again may not have restored a window from before
  if (inWindow.length === 0 && stillFinding() && (space.used ?? 0) < (bridge.extensionInfo?.connectedAt ?? 0)) return;
  if (!space.done || (taskTracked?.(space.owner) !== false && pagesIn(inWindow, space).length > 0)) return;
  const page = inWindow.find(t => isPage(t, space));
  if (page) {
    const link = bridge.extensionInfo?.connectedAt;
    try {
      await bridge.request("dialogs", [page.id, { accept: false, text: null }], undefined, quiet);
      if (!space.done) return;
      const result = await bridge.request("tabs.close", [page.id], 10000, quiet) as { ok?: boolean };
      if (result.ok !== true) return;
      const tracked = taskTracked?.(space.owner);
      let why = "as its agent's turn ended";
      if (tracked === false) why = "as its agent's task ended";
      else if (Date.now() - (space.used ?? 0) >= IDLE_MS) why = "after 2 minutes unused";
      else if (taskTracked && tracked === undefined) why = "as no task record names its agent";
      windowPageClosed(page.id, `with its window, ${why}`, space.owner);
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      if (!why.startsWith("that tab is gone")) {
        if (linkDropped(link)) throw e;
        failedClose(space, space.name, why);
        // a page kept for the user may hold his own print, which no close
        // of the harness's left
        if (pagesIn(inWindow, space).length === 0) unlooked.set(space, ++looks);
        return;
      }
    }
  }
  // The window, no agent's now, stays for the user's tabs left in it. It is
  // listed again, as the agent's other tabs may have closed meanwhile: on
  // 11-20 the move named one of them, and failed.
  if (pagesIn(inWindow, space).length > 0) {
    const left = (await listTabs().catch((): TabInfo[] => [])).filter((t) => t.windowId === space.window && !isPage(t, space));
    if (holdsUsers(left)) await toUserScreen(left[0].id).catch((e: unknown) => note("a window of the user's not moved off the agents' display", { error: e instanceof Error ? e.message : String(e) }));
  }
  unclosed.delete(space);
  unlooked.delete(space);
  ended.delete(space);
  save();
}

let sweeping: Timer | undefined;

function sweepSoon() {
  sweeping ??= setInterval(() => void sweep().catch(() => {}), SWEEP_MS);
  sweeping.unref();
}

let spaceSweeping: Promise<void> | undefined;
let sweepAgain = false;

// A sweep asked for while one runs runs again after it: the one running may
// have listed Safari before the change that asked. One the extension's link
// took down ends there, for the next connection's.
export function sweep(): Promise<void> {
  if (spaceSweeping) {
    sweepAgain = true;
    return spaceSweeping;
  }
  spaceSweeping = (async () => {
    do {
      sweepAgain = false;
      const link = bridge.extensionInfo?.connectedAt;
      try {
        await sweepOnce();
      } catch (e) {
        if (!linkDropped(link)) throw e;
      }
    } while (sweepAgain);
  })().finally(() => { spaceSweeping = undefined; });
  return spaceSweeping;
}

async function sweepOnce() {
  if (!bridge.connected) return;
  // A window made after this, while Safari lists, is not in the list: it
  // would look empty, and end as one the user closed.
  const known = new Set(spaces.values());
  if (taskTracked) endUntrackedTurns(taskTracked);
  for (const s of [...spaces.values(), ...ended]) {
    if (taskTracked?.(s.owner) === false) s.done = true;
  }
  let listed: TabInfo[] | undefined;
  if (inspectUntracked && making.size === 0) {
    listed = await listTabs();
    const registered = new Map([...spaces.values(), ...ended].map(s => [s.id, s]));
    for (const tab of listed) {
      if (!tab.url?.startsWith(`${PAGE}?`)) continue;
      const id = new URL(tab.url).searchParams.get("id");
      if (!id) continue;
      const space = registered.get(id);
      if ((!space || taskTracked?.(space.owner) === false) && making.size === 0) {
        const key = space ?? `${tab.id}:${id}`;
        const failed = unclosed.get(key);
        if (failed && Date.now() < failed.at) continue;
        const link = bridge.extensionInfo?.connectedAt;
        try {
          const result = await closeTab(tab.id, space ? "with its window, as its agent's task ended" : "with its window, as no record names it", undefined, quiet) as { ok?: boolean } | null;
          if (result?.ok === true) unclosed.delete(key);
          else failedClose(key, space?.name ?? "untracked agent status", "Safari did not close the status page");
        } catch (e) {
          const why = e instanceof Error ? e.message : String(e);
          if (why.startsWith("that tab is gone")) unclosed.delete(key);
          else if (linkDropped(link)) throw e;
          else failedClose(key, space?.name ?? "untracked agent status", why);
        }
      }
    }
    inspectUntracked = making.size > 0;
  }
  for (const s of [...spaces.values(), ...ended]) {
    if (Date.now() - (s.used ?? 0) >= IDLE_MS) s.done = true;
    if (taskTracked && taskTracked(s.owner) === undefined && !s.done) {
      listed ??= await listTabs();
      const inWindow = await located(s, listed);
      if (pagesIn(inWindow, s).length === 0) {
        s.done = true;
        await end(s);
      }
    }
  }
  listed = await stillOpen(listed);
  // A pass with no window to locate, and no ended one whose agent's turn has
  // ended, is the last, and asks Safari nothing: a window that ended before
  // its agent's turn did waits for turnEnded, which sweeps by itself.
  if (spaces.size === 0 && ![...ended].some((s) => s.done)) {
    clearInterval(sweeping);
    sweeping = undefined;
    return;
  }
  for (const s of [...ended]) if (s.done) await end(s);
  const judged = [...spaces.values()].filter((s) => known.has(s));
  if (judged.length === 0) return;
  const tabs = listed ?? await listTabs();
  for (const s of judged) {
    if (spaces.get(s.key) !== s) continue;
    const inWindow = await located(s, tabs);
    if (taskTracked?.(s.owner) === false || inWindow.length === 0 || (s.done && pagesIn(inWindow, s).length === 0)) await end(s);
  }
  await homeWindows(tabs).catch((e: unknown) => note("agent windows not checked for the agents' display", { error: e instanceof Error ? e.message : String(e) }));
}

// An agent window neither shown to the user nor moved by him goes back to
// the Agents display when it is found off it: one opened while the display
// was down, one left on his screen by a display that went away and came
// back under a new id, or one whose showing has ended. One that was on the
// display, which is the same, has been moved off by him; one he moved that
// is found on the display again is back home, his no more: on 11-18 the
// daemon's search window, moved by another program and put back, stayed
// marked as his.
//
// A window on the Agents display that holds only the user's tabs goes to
// his screen (toUserScreen), where he can see them: a done agent's window
// whose other tabs are all his (on 11-19 one held his hub page and an X
// post), until its agent works in it again, or a window of no agent's.
// Safari is asked which window of no agent's that is only while the
// display holds a Safari window of a size no agent window has, once for
// each window, and only for one seen so at least STRAY_MS before: an
// agent's popup window is the extension's to report, which takes up to 3 s.
const STRAY_MS = 10_000;
const strayAt = new Map<number, number>(); // window -> when first seen as maybe a stray
const offAgents = new Set<number>(); // windows toUserScreen found off the display or could not tell

// After a display change (display-watch.ts) macOS may have moved the user's
// Safari windows onto the Agents display, and with no agent window open no
// sweep runs to find them. A pass now notes them; one STRAY_MS later moves
// those still there. A change while that is pending adds nothing. Answers
// the first pass, which never fails.
let strayCheck: Timer | undefined;
export function displaysChanged(): Promise<void> | undefined {
  if (strayCheck) return undefined;
  strayCheck = setTimeout(() => {
    strayCheck = undefined;
    void strayPass();
  }, STRAY_MS + 1000);
  strayCheck.unref();
  return strayPass();
}

async function strayPass(): Promise<void> {
  if (spaceSweeping) await spaceSweeping.catch(() => {});
  if (!bridge.connected) return;
  try {
    await homeWindows(await listTabs());
  } catch (e) {
    note("windows not checked for the agents' display after a display change", { error: e instanceof Error ? e.message : String(e) });
  }
}

async function homeWindows(tabs: TabInfo[]) {
  const registered = [...spaces.values(), ...ended];
  const byWindow = Map.groupBy(tabs, (t) => t.windowId);
  const his = registered.filter((s) => s.done && !s.moved && !s.shownFor?.length && holdsUsers(pagesIn(byWindow.get(s.window) ?? [], s)));
  const away = [...spaces.values()].filter((s) => !s.shownFor?.length && !his.includes(s));
  const { agents, at, strays } = await agentWindows([...away, ...his].map((s) => s.size), registered.map((s) => s.size));
  if (agents === undefined) return;
  let changed = false;
  for (const [i, s] of his.entries()) {
    if (at[away.length + i] !== "agents") continue;
    const inWindow = pagesIn(byWindow.get(s.window) ?? [], s);
    if (!(await toUserScreen(inWindow[0].id))) continue;
    delete s.home;
    changed = true;
    note("a done agent window holding only the user's tabs moved off the agents' display", { name: s.name, tabs: inWindow.length });
  }
  if (strays === 0) {
    strayAt.clear();
    offAgents.clear();
  } else {
    const agentWindowIds = new Set(registered.map((s) => s.window));
    const now = Date.now();
    for (const [windowId, inWindow] of byWindow) {
      if (windowId === undefined || agentWindowIds.has(windowId) || offAgents.has(windowId)) continue;
      // Safari's blank tab or Start Page only, what a window keeps once its
      // pages are gone: nine such windows sat on the agents' display for up
      // to two days (11-23).
      const blank = inWindow.every((t) => !t.url || t.url === "about:blank" || t.url.startsWith("favorites:"));
      if (!blank && !holdsUsers(inWindow)) continue;
      const seen = strayAt.get(windowId) ?? now;
      strayAt.set(windowId, seen);
      if (now - seen < STRAY_MS) continue;
      if (blank) {
        offAgents.add(windowId);
        if (making.size > 0 || !(await onAgents(inWindow[0].id))) continue;
        try {
          for (const t of inWindow) await bridge.request("tabs.close", [t.id], 10000, quiet);
          note("an empty window on the agents' display closed", { tabs: inWindow.length });
        } catch (e) {
          note("an empty window on the agents' display not closed", { error: e instanceof Error ? e.message : String(e) });
        }
        continue;
      }
      if (await toUserScreen(inWindow[0].id)) note("a window of the user's moved off the agents' display", { tabs: inWindow.length });
      else offAgents.add(windowId);
    }
  }
  for (const [i, s] of away.entries()) {
    if (at[i] === "agents") {
      if (s.home !== agents || s.moved) {
        s.home = agents;
        delete s.moved;
        changed = true;
      }
      continue;
    }
    if (at[i] === undefined || s.moved) continue;
    if (s.home === agents) {
      s.moved = true;
      changed = true;
      continue;
    }
    const tab = tabs.find((t) => t.windowId === s.window);
    const home = tab ? await toAgentScreen(tab.id) : undefined;
    if (home !== undefined) {
      s.home = home;
      changed = true;
    }
  }
  if (changed) save();
}

// The calling agent brings the window onto the user's screen: sweeps leave
// it there until release, or its turn's end (unshow) for one not a handoff.
// Answers what release takes.
export function showing(window: number, handoff = false): Shown {
  const shown: Shown = { owner: currentOwner(), task: currentTask(), ...(handoff ? { handoff: true } : {}) };
  const s = [...spaces.values()].find((x) => x.window === window);
  if (!s) return shown;
  const had = s.shownFor?.find((x) => x.owner === shown.owner && x.task === shown.task && x.handoff === shown.handoff);
  if (had && !handoff) return had;
  s.shownFor = [...(s.shownFor ?? []), shown];
  save();
  return shown;
}

// A showing is over: once nothing else shows the window and he has not
// moved it, it goes back to the Agents display, through tab. When the
// display is missing, the next sweep that finds it does.
export async function release(window: number, tab: number, shown: Shown): Promise<void> {
  const s = [...spaces.values()].find((x) => x.window === window);
  if (s) {
    s.shownFor = s.shownFor?.filter((x) => x !== shown);
    save();
    if (s.moved || s.shownFor?.length) return;
  }
  const home = await toAgentScreen(tab).catch(() => undefined);
  if (!s) return;
  s.home = home;
  save();
}

// At a turn's end its showings, but handoffs, are over; task as endTurn
// reaches tabs (inTurn), undefined for the agent's exit. A window nothing
// shows any more then goes back at the next sweep.
export function unshow(owner: number | undefined, task: string | null | undefined): void {
  let changed = false;
  for (const s of spaces.values()) {
    const left = s.shownFor?.filter((x) => x.handoff || !inTurn(x, owner, task));
    if (!s.shownFor || left?.length === s.shownFor.length) continue;
    s.shownFor = left;
    if (!left?.length && !s.moved) delete s.home;
    changed = true;
  }
  if (changed) save();
}

// When each window's task was first seen ended, for the journal's note of
// one that holds nothing but its page five minutes on (browser status
// --journal): on 10-23 ended agents' windows stayed open through restarts,
// and nothing said so. Each window is looked at once, at five minutes.
const STILL_OPEN_MS = 5 * 60_000;
const doneAt = new Map<Space, { at: number; checked?: true }>();

async function stillOpen(listed: TabInfo[] | undefined): Promise<TabInfo[] | undefined> {
  const records = new Set([...spaces.values(), ...ended]);
  for (const s of doneAt.keys()) if (!records.has(s) || !s.done) doneAt.delete(s);
  for (const s of records) {
    const since = doneAt.get(s);
    if (!s.done || since?.checked) continue;
    if (!since) {
      doneAt.set(s, { at: Date.now() });
      continue;
    }
    if (Date.now() - since.at < STILL_OPEN_MS) continue;
    since.checked = true;
    listed ??= await listTabs();
    const inWindow = await located(s, listed);
    if (inWindow.length > 0 && pagesIn(inWindow, s).length === 0) note("agent window whose task ended over 5 min ago is still open", { name: s.name, owner: s.owner ?? null, minutes: Math.floor((Date.now() - since.at) / 60_000) });
  }
  return listed;
}

export function turnResumed(owner: number | undefined, task?: string): void {
  let changed = false;
  for (const s of [...spaces.values(), ...ended]) if (matchesSpaceTask(s, owner, task)) {
    // used counts in minutes (sweepOnce), so the file is written only once
    // the time it holds for this window is a minute behind
    if (s.done || Date.now() - (written.get(s) ?? 0) >= 60_000) changed = true;
    delete s.done;
    s.used = Date.now();
  }
  if (changed) save();
}

// The runtime admitted cleanup of this owner's disposable tabs (endTurn,
// tools.ts). Its windows can end only when nothing but their marker remains.
export async function turnEnded(owner: number | undefined, task?: string): Promise<void> {
  for (const s of [...spaces.values(), ...ended]) if (matchesSpaceTask(s, owner, task)) s.done = true;
  save();
  if (spaces.size > 0 || ended.size > 0) sweepSoon();
  if (spaceSweeping) await spaceSweeping;
  await sweep();
}

// The assignment whose window's page carries id, for that page
// (mission.ts): undefined once the window has ended.
export function spaceById(id: string): Pick<Space, "owner" | "task" | "window"> | undefined {
  const space = [...spaces.values()].find((s) => s.id === id);
  if (!space) return undefined;
  return { owner: space.owner, task: space.task, window: space.window };
}

// Whether the window whose page carries id has ended, its page left open
// until the extension is back (mission.ts).
export function spaceEnded(id: string): boolean {
  return [...ended].some((s) => s.id === id);
}

// The agent each window is for, read off the window pages in tabs: a
// Safari that started again gave the windows new ids (restored, tools.ts).
// A window that ended still holds its agent's tabs until they close.
export function ownersByPage(tabs: TabInfo[]): Map<number, Pick<Space, "owner" | "task"> & { family?: true }> {
  const owners = new Map<number, Pick<Space, "owner" | "task"> & { family?: true }>();
  const byId = new Map([...ended, ...spaces.values()].map((space) => [space.id, space]));
  for (const t of tabs) {
    const p = pageAt(t);
    const space = p === undefined ? undefined : byId.get(p.id);
    if (p !== undefined && space?.owner !== undefined) {
      const parts = space.task === undefined ? undefined : JSON.parse(space.key) as unknown;
      owners.set(p.window, { owner: space.owner, task: space.task, ...(Array.isArray(parts) && parts[2] === "family" ? { family: true } : {}) });
    }
  }
  return owners;
}

// The daemon's own window for group (no agent's), read off its page in
// tabs as ownersByPage reads an agent's: search tabs live in one
// (openSearchTab in tools.ts).
export function daemonWindow(group: string, tabs: TabInfo[]): number | undefined {
  const space = runAs(undefined, () => heldSpace(group));
  return space && tabs.find((t) => pageAt(t)?.id === space.id)?.windowId;
}

// The agent windows open now, and whose each is (tabs-view.ts): a tab in
// one is that agent's.
export function windowOwners(task?: string): Map<number, number | undefined> {
  return new Map([...spaces.values()].map((s): [number, number | undefined] => {
    if (task === undefined) return [s.window, s.owner];
    if (s.task !== task) return [s.window, undefined];
    const parts = JSON.parse(s.key) as unknown;
    return [s.window, Array.isArray(parts) && parts[2] === "family" ? undefined : s.owner];
  }));
}

// A window its agent sized (tools.ts viewport), which place.ts finds by
// the size it has now.
export function resized(window: number, size: Size): void {
  const space = [...spaces.values()].find((s) => s.window === window);
  if (!space) return;
  space.size = size;
  save();
}

// An agent window's own page, which is no one's tab to work in.
export const isSpacePage = (t: TabInfo) => t.url?.startsWith(`${PAGE}?`) ?? false;

export type ManagedWindow = { id: string; name: string; owner: number | null; window: number; ended: boolean; tabs: { id: number; title: string; url: string }[] };

export async function managedWindows(listed?: TabInfo[]): Promise<ManagedWindow[]> {
  if (!bridge.connected) return [];
  const tabs = listed ?? await listTabs();
  const registered = new Map([...spaces.values(), ...ended].map(s => [s.id, s]));
  const windows: ManagedWindow[] = [];
  for (const s of registered.values()) {
    const owned = await located(s, tabs);
    if (owned.length === 0) continue;
    windows.push({
      id: s.id, name: s.name, owner: s.owner ?? null, window: s.window,
      ended: s.owner !== undefined && !alive(s.owner),
      tabs: pagesIn(owned, s).map(t => ({ id: t.id, title: t.title ?? "", url: t.url ?? "" })),
    });
  }
  return windows;
}

export async function closeManagedWindow(id: string, why = "from the windows page"): Promise<{ ok: boolean; closed: number; remaining: number }> {
  if (!bridge.connected) throw new Error(`${BROWSER_NAME} is not connected.`);
  const s = [...spaces.values(), ...ended].find(space => space.id === id);
  if (!s) throw new Error("This window is no longer tracked.");
  const before = await located(s);
  if (before.length === 0) throw new Error("This window is no longer tracked.");
  const window = s.window;
  let closed = 0;
  for (const tab of pagesIn(before, s)) {
    const result = await closeTab(tab.id, why) as { ok?: boolean };
    if (result.ok) closed++;
  }
  const remaining = (await listTabs()).filter(t => t.windowId === window);
  const left = pagesIn(remaining, s);
  if (left.length > 0) return { ok: false, closed, remaining: left.length };
  const marker = remaining.find(t => isPage(t, s));
  if (marker) {
    const result = await closeTab(marker.id, why) as { ok?: boolean };
    if (!result.ok) return { ok: false, closed, remaining: 1 };
  }
  s.done = true;
  if (spaces.get(s.key) === s) spaces.delete(s.key);
  ended.delete(s);
  unclosed.delete(s);
  save();
  return { ok: true, closed, remaining: 0 };
}

// close {window} (tools.ts): a window whose agent has ended, or that no
// task record names, closes with every tab in it, kept pages too, once the
// caller says the user agreed to the question the windows on /agents ask
// (mission.ts). A working agent's window closes as its turn ends.
export async function closeWindow(window: number, confirm: boolean): Promise<unknown> {
  const w = (await managedWindows()).find((m) => m.window === window);
  const s = w && [...spaces.values(), ...ended].find((space) => space.id === w.id);
  if (!w || !s) throw new Error(`window ${window} is no agent window the harness tracks; tabs {all: true} gives each tab's windowId`);
  if (spaces.get(s.key) === s && taskTracked?.(s.owner) === true) throw new Error(`window ${window} is ${s.owner === undefined ? "the harness's" : `agent ${s.owner}'s`}, which is still working; its tabs close when its turn ends`);
  if (!confirm) {
    return {
      ok: false,
      ask: w.ended ? "Close this window and all its tabs, including kept pages?" : "Close this working window and all its tabs, including kept pages? The task will keep running.",
      name: w.name,
      titles: w.tabs.map((t) => t.title),
      next: `ask the user that; on his yes, close {window: ${window}, confirm: true}`,
    };
  }
  return closeManagedWindow(w.id, "with its window, by a close call");
}
