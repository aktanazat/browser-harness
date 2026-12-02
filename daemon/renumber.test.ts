import { afterAll, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Bridge, bridge, type ExtSocket } from "./bridge.ts";
import { connect } from "./fake-safari.ts";
import { runAs } from "./owner.ts";
import { callTool, endTurn, loadTabs } from "./tools.ts";

// A stand-in Safari and its extension. The daemon opens the agent's tabs in
// a window of the agent's own; a page op answers from the tab it reached,
// and the tab an agent's info reached is noted (the window sweep's own
// look at its page is not), as is each close. Like background.js, the
// extension takes an old id for the tab it names now, fails an id it knows
// nothing of as Safari does, and closes a tab for the daemon's sweep (only)
// when the harness owns it: opened as owned, or given how to answer its
// dialogs.
type Row = { id: number; url: string; windowId: number };
const tabs = new Map<number, Row>();
const owned = new Set<number>();
const tabNow = new Map<number, number>(); // an old tab id, and that tab's id now
const windowNow = new Map<number, number>();
const handedOver = new Set<number>();
const reached: number[] = [];
let nextTab = 300;
let nextWindow = 30;

function answer(op: string, args: unknown[]): { value: unknown } | { error: string } {
  if (op === "windows.open") {
    const row = { id: ++nextTab, url: String(args[0]), windowId: ++nextWindow };
    tabs.set(row.id, row);
    return { value: { windowId: row.windowId, tabId: row.id } };
  }
  if (op === "windows.resolve") return { value: windowNow.get(Number(args[0])) ?? null };
  if (op === "tabs.list") return { value: [...tabs.values()] };
  if (op === "tabs.open") {
    const row = { id: ++nextTab, url: String(args[0]), windowId: Number(args[2]) };
    tabs.set(row.id, row);
    if (args[3]) owned.add(row.id);
    return { value: row };
  }
  if (op === "probe") return { value: [] };
  if (op === "tabs.keepProof") return { value: "6".repeat(32) };
  if (op === "tabs.toHis") { handedOver.add(Number(args[0])); return { value: { windowId: 1 } }; }
  const id = tabs.has(Number(args[0])) ? Number(args[0]) : tabNow.get(Number(args[0]));
  const row = id === undefined ? undefined : tabs.get(id);
  if (!row) return { error: `Tab '${String(args[0])}' was not found` };
  if (op === "tabs.close") {
    if (args[1] !== undefined && !owned.has(row.id)) return { value: { ok: false } };
    tabs.delete(row.id);
    return { value: { ok: true } };
  }
  if (op === "dialogs") {
    if (args[1]) owned.add(row.id);
    return { value: { dialogs: [], answer: "dismiss" } };
  }
  if (op === "relay" && args[1] === "tabInfo") reached.push(row.id);
  return { value: { ok: true, url: row.url } };
}

// It says when its page started as it connects (hello): a reload or a
// Safari that started again starts a new one.
function extension(): ExtSocket {
  const sock: ExtSocket = {
    send(raw: string) {
      const { id, op, args } = JSON.parse(raw) as { id?: string; op: string; args: unknown[] };
      if (id === undefined) return;
      bridge.handleMessage(JSON.stringify({ id, ...answer(op, args) }), sock);
    },
    close() {},
  };
  return sock;
}

function connectNew(sock: ExtSocket) {
  connect(sock);
  bridge.handleMessage(JSON.stringify({ op: "hello", role: "extension", started: Date.now() }), sock);
}

// A deploy that changes the extension: Safari reloads it, which closes its
// socket, gives every tab and window a new id, and empties its session
// storage, where it lists the tabs the harness owns. The extension, once it
// connects again, says each old tab id's new one (background.js). Those of
// late pages Safari answered too slowly come only later, each showing
// another address by then.
function deploy(late: number[] = []): ExtSocket {
  // connections are told apart by the millisecond they began
  for (const began = Date.now(); Date.now() === began; );
  const windows = new Map<number, number>();
  // over a copy: the loop adds each tab again under its new id
  for (const t of [...tabs.values()]) {
    const windowId = windows.get(t.windowId) ?? ++nextWindow;
    windows.set(t.windowId, windowId);
    const row = { ...t, id: ++nextTab, windowId, ...(late.includes(t.id) ? { url: `${t.url}next` } : {}) };
    tabs.delete(t.id);
    tabs.set(row.id, row);
    tabNow.set(t.id, row.id);
  }
  for (const [was, now] of windows) windowNow.set(was, now);
  owned.clear();
  const sock = extension();
  connectNew(sock);
  bridge.handleMessage(JSON.stringify({ op: "tab", kind: "renumbered", tabs: Object.fromEntries([...tabNow].filter(([was]) => !late.includes(was))) }), sock);
  return sock;
}

function now(old: number): number {
  const id = tabNow.get(old);
  if (id === undefined) throw new Error(`the deploy gave tab ${old} no new id`);
  return id;
}

// Safari quits and starts again: its extension connects before Safari has
// restored any window, and says no old id's new one (it read no marks),
// and the windows come back later, every tab and window under a new id.
// The window's page is found again by its proof (located in spaces.ts),
// unless its page was closed before Safari quit (withoutPages).
function relaunch(withoutPages = false): (aliases?: boolean) => void {
  for (const began = Date.now(); Date.now() === began; );
  const windows = new Map<number, number>();
  const back: Row[] = [];
  for (const t of [...tabs.values()]) {
    const windowId = windows.get(t.windowId) ?? ++nextWindow;
    windows.set(t.windowId, windowId);
    if (!(withoutPages && t.url.includes("/space?"))) back.push({ ...t, id: ++nextTab, windowId });
    tabs.delete(t.id);
  }
  owned.clear();
  connectNew(extension());
  return (aliases = true) => {
    for (const row of back) tabs.set(row.id, row);
    if (aliases) for (const [was, now] of windows) windowNow.set(was, now);
  };
}


connect(extension());
loadTabs(join(mkdtempSync(join(tmpdir(), "renumber-")), "tabs.json"));
const agent = Bun.spawn(["/bin/cat"], { stdin: "pipe", stdout: "ignore", stderr: "ignore" });
const as = (tool: string, args: Record<string, unknown>) => runAs(agent.pid, () => callTool(tool, args));
const open = async (url = "https://a.example/") => {
  const t = await as("open", { url, background: true });
  if (!t || typeof t !== "object" || !("id" in t) || typeof t.id !== "number") throw new Error("open gave no tab");
  return t.id;
};

afterAll(async () => {
  agent.kill();
  await agent.exited;
  await endTurn(agent.pid);
});

// A daemon left with the ids from before the deploy lists the agent's tabs
// as the user's, and what the agent asks of them by the ids it holds
// reaches them only where the extension looks the id up itself. An
// extension that no longer knows the harness owns them keeps them open
// when the agent's turn ends.
test("after a deploy gives every tab a new id, an agent's calls on its old ids reach its tabs, which stay its own", async () => {
  const [first, second] = [await open(), await open()];
  deploy();
  for (const old of [first, second]) {
    expect(await as("info", { tab: old })).toMatchObject({ replaced: { from: old, to: now(old) } });
    expect(reached.at(-1)).toBe(now(old));
  }
  expect(await as("tabs", {})).toEqual({ tabs: [expect.objectContaining({ id: now(first) }), expect.objectContaining({ id: now(second) })] });
  // one kept by its old id outlasts the turn; the other closes as it ends
  await as("keep", { tab: second });
  await endTurn(agent.pid);
  expect(tabs.has(now(first))).toBe(false);
  expect(tabs.has(now(second))).toBe(true);
});

// 11-16 20:06: a reload while Safari answered slowly mapped some of the
// agents' tabs; the rest got their new ids only once their pages answered,
// and by then the turn-end sweep had found them missing and let them go,
// open in Safari for good.
test("a tab whose new id comes after the sweep found it missing is its agent's again, and closes as the turn ends", async () => {
  const tab = await open();
  const sock = deploy([tab]);
  await endTurn(agent.pid);
  expect(tabs.has(now(tab))).toBe(true);
  bridge.handleMessage(JSON.stringify({ op: "tab", kind: "renumbered", tabs: { [tab]: now(tab) } }), sock);
  await endTurn(agent.pid);
  expect(tabs.has(now(tab))).toBe(false);
});

// 11-16 20:06:58: Safari quit 7 s after a reload and started again; the
// sweep listed its tabs 40 ms after its extension connected, before Safari
// had restored any window, and let 45 agents' tabs go, open for good.
test("after Safari starts again, an agent's tabs it restores only later are found by their pages and close as the turn ends", async () => {
  const url = "https://relaunch.example/";
  await open(url);
  const restore = relaunch();
  await endTurn(agent.pid);
  restore();
  const page = [...tabs.values()].find((t) => t.url === url)!;
  await as("tabs", {});
  await endTurn(agent.pid);
  expect(tabs.has(page.id)).toBe(false);
});

// 11-24: finished agents' tabs came back without their window marker.
// Without proof of ownership, leave Safari's placement alone and drop the claim.
test("after Safari restores an unmarked leftover, it stays in its restored window without an owner claim", async () => {
  const url = "https://leftover.example/";
  const old = await open(url);
  const restore = relaunch(true);
  restore(false);
  const his = { id: ++nextTab, url: "https://his.example/", windowId: ++nextWindow };
  tabs.set(his.id, his);
  const leftover = [...tabs.values()].find((t) => t.url === url)!;
  setSystemTime(new Date(Date.now() + 6 * 60_000));
  try {
    expect(await endTurn(agent.pid)).toMatchObject({ retained: 0 });
  } finally {
    setSystemTime();
  }
  expect(tabs.get(leftover.id)?.windowId).toBe(leftover.windowId);
  expect(tabs.get(his.id)?.windowId).toBe(his.windowId);
  expect(handedOver.has(old)).toBe(false);
  expect(handedOver.has(leftover.id)).toBe(false);
});

test("after Safari starts again, a restored address that more tabs show than the agent had stays open", async () => {
  const url = "https://shared.example/";
  await open(url);
  const restore = relaunch(true);
  restore();
  const his = { id: ++nextTab, url, windowId: ++nextWindow };
  tabs.set(his.id, his);
  const restored = [...tabs.values()].filter((t) => t.url === url).map((t) => t.id);
  setSystemTime(new Date(Date.now() + 6 * 60_000));
  try {
    await endTurn(agent.pid);
  } finally {
    setSystemTime();
  }
  expect(restored.every((id) => tabs.has(id))).toBe(true);
});

test("a replacement connection keeps both batches of tab IDs while the old link is checked", async () => {
  const link = new Bridge();
  let settleProbe: (() => void) | undefined;
  const old = {
    send(text: string) {
      const { id } = JSON.parse(text) as { id: string };
      settleProbe = () => link.detach(old, 1000);
      expect(id).toMatch(/^d\d+$/);
    },
    close() {},
  };
  const emitted = Promise.withResolvers<Map<number, number>>();
  link.onTab = (event) => { if (event.kind === "renumbered") emitted.resolve(event.tabs); };
  const next = { send() {}, close() {} };
  link.attach(old);
  link.attach(next);
  link.handleMessage(JSON.stringify({ op: "tab", kind: "renumbered", tabs: { 401: 501 } }), next);
  link.handleMessage(JSON.stringify({ op: "tab", kind: "renumbered", tabs: { 402: 502 } }), next);
  settleProbe!();
  expect(await emitted.promise).toEqual(new Map([[401, 501], [402, 502]]));
  link.detach(next, 1000);
});

test("the bridge answers heartbeats and refuses unsupported hidden placement without waiting", async () => {
  const link = new Bridge();
  const sent: unknown[] = [];
  const sock = { send(text: string) { sent.push(JSON.parse(text)); }, close() {} };
  link.attach(sock);
  link.handleMessage(JSON.stringify({ op: "hello", windowPlacement: false }), sock);
  link.handleMessage(JSON.stringify({ op: "ping" }), sock);
  expect(sent).toEqual([expect.objectContaining({ op: "limit", pong: true }), { op: "pong" }]);
  await expect(link.request("windows.open", ["about:blank", false, {}])).rejects.toMatchObject({ code: "unavailable", effect: "none" });
  expect(sent).toHaveLength(2);
  link.detach(sock, 1000);
});

test("a request the socket did not take is refused before any page effect", async () => {
  const link = new Bridge();
  const sock = { send() { return 0; }, close() {} };
  link.attach(sock);
  try {
    await expect(link.request("relay", [1, "click", []])).rejects.toMatchObject({ code: "unavailable", effect: "none" });
  } finally { link.detach(sock, 1000); }
});
