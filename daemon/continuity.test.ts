import { afterAll, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import * as fileOps from "node:fs";
import * as files from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { bridge, type TabEvent } from "./bridge.ts";
import { connect, historyFixture } from "./fake-safari.ts";
import { runAs, watchOwner } from "./owner.ts";
import { callTool, endTurn, formatResult, loadTabs } from "./tools.ts";

// A stand-in extension: open hands out tabs 201, 202, ...; a page op
// answers from the tab it reached, which is noted, as is each close.
const reached: number[] = [];
const closed: number[] = [];
const tabs = new Map<number, { id: number; url: string; windowId: number }>();
const history = historyFixture();
let nextWindow = 0;
let nextMarker = 900;
let nextTab = 200;
function answer(op: string, args: unknown[]): unknown {
  if (op === "windows.open") {
    const tab = { id: ++nextMarker, url: String(args[0]), windowId: ++nextWindow };
    tabs.set(tab.id, tab);
    return { windowId: tab.windowId, tabId: tab.id };
  }
  if (op === "windows.resolve") return [...tabs.values()].some((tab) => tab.windowId === args[0]) ? args[0] : null;
  if (op === "tabs.open") {
    const tab = { id: ++nextTab, url: String(args[0]), windowId: Number(args[2]) };
    tabs.set(tab.id, tab);
    return tab;
  }
  if (op === "tabs.list") return [...tabs.values()];
  if (op === "tabs.keepProof") return tabs.has(Number(args[0])) ? "6".repeat(32) : null;
  if (op === "probe") return [];
  if (op === "tabs.close") {
    const tab = Number(args[0]);
    if (!tabs.delete(tab)) throw new Error("that tab is gone");
    closed.push(tab);
  }
  if (op !== "relay") return { ok: true };
  const tab = tabs.get(Number(args[0]));
  if (!tab) throw new Error("that tab is gone");
  if (args[1] === "eval" && new URL(tab.url).pathname === "/space") {
    return { ok: true, result: history(tab.id, String((args[2] as unknown[])[0])) };
  }
  reached.push(tab.id);
  if (args[1] === "eval") return { ok: true, result: "Fixture title" };
  if (args[1] === "snapshot") return { url: tab.url, title: "A", nodes: 1, truncated: false, snapshot: "- heading \"A\"" };
  if (args[1] === "click" && (args[2] as string[])[0] === "#popup") {
    const popup = { id: ++nextTab, url: "https://click.example/", windowId: tab.windowId };
    tabs.set(popup.id, popup);
    return { ok: true, newTab: { id: popup.id, url: popup.url } };
  }
  return { ok: true, url: tab.url };
}
const ext = {
  send(raw: string) {
    const { id, op, args } = JSON.parse(raw) as { id: string; op: string; args: unknown[] };
    try {
      bridge.handleMessage(JSON.stringify({ id, value: answer(op, args) }));
    } catch (error) {
      bridge.handleMessage(JSON.stringify({ id, error: error instanceof Error ? error.message : String(error) }));
    }
  },
  close() {},
};
connect(ext);
const file = join(mkdtempSync(join(tmpdir(), "continuity-")), "tabs.json");
loadTabs(file);
const owners = () => Object.fromEntries(Object.entries(JSON.parse(readFileSync(file, "utf8")).tabs as Record<string, { owner: number | null }>).map(([tab, t]) => [tab, t.owner]));
// what background.js sends when Safari swaps a tab, or a page opens one
const fromExtension = (event: Exclude<TabEvent, { kind: "renumbered" }>) => {
  if (event.kind === "replaced") {
    const tab = tabs.get(event.from)!;
    tabs.delete(event.from);
    tabs.set(event.to, { ...tab, id: event.to });
  } else {
    const opener = tabs.get(event.opener)!;
    tabs.set(event.tab, { id: event.tab, url: event.url, windowId: opener.windowId });
  }
  bridge.handleMessage(JSON.stringify({ op: "tab", ...event }));
};

const startAgent = () => Bun.spawn([process.execPath, "-e", "process.stdin.resume()"], { stdin: "pipe", stdout: "ignore" });
const agent = startAgent();
// Exit alone is not task authority. The fixture explicitly admits cleanup
// before it releases its owned resources.
afterAll(async () => {
  try {
    const receipt = await endTurn(agent.pid);
    expect(receipt.failed).toBe(0);
  } finally {
    agent.kill();
    await agent.exited;
  }
});
const as = (tool: string, args: Record<string, unknown>) => runAs(agent.pid, () => callTool(tool, args));
// the tab the stand-in handed out last is the one just opened
const open = async (background = true, keep = false) => {
  await as("open", { url: "https://a.example/", background, keep });
  return nextTab;
};

test("an owned open, its popup, and its explicit close each persist one complete transition", async () => {
  const rename = spyOn(fileOps, "renameSync");
  const persisted = () => JSON.parse(readFileSync(file, "utf8"));
  const writes = () => rename.mock.calls.filter(([, dest]) => dest === file).length;
  try {
    const url = "https://persist.fixture.invalid/";
    await as("open", { url, background: true, site: true, new: true });
    const tab = nextTab;
    const opened = persisted().tabs[tab];
    const afterOpen = writes();

    const popup = ++nextTab;
    const popupUrl = "https://persist.fixture.invalid/popup";
    fromExtension({ kind: "popup", tab: popup, opener: tab, url: popupUrl });
    const openedPopup = persisted().tabs[popup];
    const afterPopup = writes();

    await as("close", { tab });
    expect([afterOpen, afterPopup, writes()]).toEqual([1, 2, 3]);
    expect(opened).toMatchObject({ url, owner: agent.pid, site: true });
    expect(openedPopup).toMatchObject({ owner: agent.pid, url: popupUrl });
    expect(persisted().tabs[tab]).toBeUndefined();
    expect(persisted().closed[tab]).toMatchObject({ url, why: "by a close call" });
  } finally {
    rename.mockRestore();
  }
});

test("ordinary clicks and Enter do not inspect the Downloads folder", async () => {
  const tab = await open();
  const downloads = join(homedir(), "Downloads");
  let reads = 0;
  const original = files.readdir;
  const readdir = spyOn(files, "readdir").mockImplementation(new Proxy(original, {
    apply(target, receiver, args) {
      if (args[0] === downloads) {
        ++reads;
        return Promise.resolve([]);
      }
      return Reflect.apply(target, receiver, args);
    },
  }));
  try {
    expect(await as("click", { tab, ref: "#button" })).toMatchObject({ ok: true });
    expect(await as("press", { tab, key: "Enter" })).toMatchObject({ ok: true });
    expect(reads).toBe(0);
  } finally {
    readdir.mockRestore();
    await as("close", { tab });
  }
});

test("a call with a replaced tab's old id reaches its newest tab and says so, and the newest id keeps the owner", async () => {
  const old = await open();
  fromExtension({ kind: "replaced", from: old, to: 250 });
  fromExtension({ kind: "replaced", from: 250, to: 251 });
  expect(await as("info", { tab: old })).toMatchObject({ replaced: { from: old, to: 251 } });
  expect(reached.at(-1)).toBe(251);
  expect(owners()).toMatchObject({ 251: agent.pid });
  expect(owners()).not.toContainKeys([String(old), "250"]);
});

test("close with a replaced tab's old id closes its new tab and forgets it", async () => {
  const old = await open();
  fromExtension({ kind: "replaced", from: old, to: 252 });
  await as("close", { tab: old });
  expect(closed.at(-1)).toBe(252);
  expect(owners()).not.toContainKey("252");
});


test("once the extension connects again, an old id is the tab Safari gives it now", async () => {
  const old = await open();
  fromExtension({ kind: "replaced", from: old, to: 254 });
  // Its socket closes and it connects again; connections are told apart by
  // the millisecond they began.
  bridge.detach(ext);
  tabs.set(old, { id: old, url: "https://a.example/", windowId: ++nextWindow });
  for (const began = Date.now(); Date.now() === began; );
  connect(ext);
  expect(await as("info", { tab: old })).not.toHaveProperty("replaced");
  expect(reached.at(-1)).toBe(old);
});

test("a popup an agent's tab opens on its own is that agent's, and its next result, only, says so", async () => {
  const opener = await open();
  fromExtension({ kind: "popup", tab: 260, opener, url: "https://login.example/" });
  expect(owners()).toMatchObject({ 260: agent.pid });
  // another agent's call does not hear of it
  expect(await runAs(process.pid, () => callTool("info", { tab: opener }))).not.toHaveProperty("popup");
  expect(await as("info", { tab: opener })).toMatchObject({ popup: { tab: 260, url: "https://login.example/" } });
  expect(await as("info", { tab: opener })).not.toHaveProperty("popup");
});

test("a pending popup wait claims only an event from the reported opener", async () => {
  const first = await open();
  const second = await open();
  const since = Date.now();
  const waiting = as("popup_wait", { tab: second, since, ms: 1000 });
  fromExtension({ kind: "popup", tab: 261, opener: first, url: "https://first.example/" });
  fromExtension({ kind: "popup", tab: 262, opener: second, url: "https://second.example/" });
  expect(await waiting).toEqual([{ tab: 262, url: "https://second.example/" }]);
  expect(await as("info", { tab: first })).toMatchObject({ popup: { tab: 261, url: "https://first.example/" } });
});

test("a popup returned by a click finishes its pending wait without taking the next popup", async () => {
  const opener = await open();
  const pending = as("popup_wait", { tab: opener, since: Date.now(), ms: 5000 });
  const click = await as("click", { tab: opener, ref: "#popup" });
  expect(click).toMatchObject({ newTab: { url: "https://click.example/" } });
  expect(await pending).toEqual([{ tab: nextTab, url: "https://click.example/" }]);
  const later = as("popup_wait", { tab: opener, since: Date.now(), ms: 1000 });
  fromExtension({ kind: "popup", tab: 263, opener, url: "https://next.example/" });
  expect(await later).toEqual([{ tab: 263, url: "https://next.example/" }]);
});

test("a popup wait can be cancelled before registration without taking the next popup", async () => {
  const opener = await open();
  const since = Date.now();
  const waitId = crypto.randomUUID();
  await as("popup_cancel", { tab: opener, waitId, until: since + 1000 });
  fromExtension({ kind: "popup", tab: 264, opener, url: "https://uncancelled.example/" });
  expect(await as("popup_wait", { tab: opener, since, ms: 1000, waitId })).toEqual([]);
  expect(await as("popup_wait", { tab: opener, since, ms: 1000 })).toEqual([{ tab: 264, url: "https://uncancelled.example/" }]);
});

test("cancelling a popup wait does not cancel another opener's wait", async () => {
  const opener = await open();
  const other = await open();
  const since = Date.now();
  const waitId = crypto.randomUUID();
  const waiting = as("popup_wait", { tab: opener, since, ms: 1000, waitId });
  const kept = as("popup_wait", { tab: other, since, ms: 1000, waitId });
  await as("popup_cancel", { tab: opener, waitId, until: since + 1000 });
  expect(await waiting).toEqual([]);
  fromExtension({ kind: "popup", tab: 265, opener: other, url: "https://other.example/" });
  expect(await kept).toEqual([{ tab: 265, url: "https://other.example/" }]);
});

// On 10-02 an agent kept a TikTok sign-up for the user. Before, a popup a
// kept tab opened was reported to no one, that agent included.
test("popups from a tab an agent kept, and theirs, reach that agent's next results as the user's, and stay open as its turn ends", async () => {
  const kept = await open();
  await as("keep", { tab: kept });
  const keptAtOpen = await open(true, true);
  fromExtension({ kind: "popup", tab: 270, opener: kept, url: "https://accounts.example/" });
  fromExtension({ kind: "popup", tab: 271, opener: 270, url: "https://accounts.example/passkey" });
  fromExtension({ kind: "popup", tab: 272, opener: keptAtOpen, url: "https://pay.example/" });
  const news = async () => formatResult(await as("info", { tab: kept })).split("\n")[0];
  const lines = [await news(), await news(), await news()];
  const mine = Object.entries(owners()).filter(([, owner]) => owner === agent.pid).map(([tab]) => Number(tab));
  const receipt = await endTurn(agent.pid);
  expect(receipt).toMatchObject({ closed: mine.length, retained: 0, failed: 0 });
  expect(closed).toEqual(expect.arrayContaining(mine));
  expect([...tabs.keys()]).toEqual(expect.arrayContaining([kept, keptAtOpen, 270, 271, 272]));
  expect({ lines, closed: closed.filter((tab) => tab >= 270 && tab <= 272) }).toEqual({
    lines: [270, 271, 272].map((tab) => expect.stringMatching(new RegExp(`\\b${tab}\\b.*\\bstays open for the user\\b`))),
    closed: [],
  });
});

// A pid comes back as another process's: a popup its agent's page opened
// after the agent's last call went, before, to that later process's call.
test("a popup its agent exited without hearing of is news to no later caller with that agent's pid", async () => {
  const gone = startAgent();
  await runAs(gone.pid, () => callTool("open", { url: "https://a.example/", background: true }));
  fromExtension({ kind: "popup", tab: 290, opener: nextTab, url: "https://login.example/" });
  gone.kill();
  await gone.exited;
  // owner.ts looks for exits once a second, and calls the daemon's watch first
  const { promise: seen, resolve } = Promise.withResolvers<void>();
  watchOwner(gone.pid, resolve);
  await seen;
  const later = await open();
  expect(await runAs(gone.pid, () => callTool("info", { tab: later }))).not.toHaveProperty("popup");
});

// real_input's calls to the daemon between the steps of its action opt out,
// so the news waits for the call that answers the agent (input.ts).
test("a call that opts out of news leaves the agent's popup for its next call", async () => {
  const opener = await open();
  fromExtension({ kind: "popup", tab: 280, opener, url: "https://login.example/" });
  expect(await runAs(agent.pid, () => callTool("info", { tab: opener }, false, false))).not.toHaveProperty("popup");
  expect(await as("info", { tab: opener })).toMatchObject({ popup: { tab: 280, url: "https://login.example/" } });
});

test("repeated evals still return their results without prompting to save a reader", async () => {
  const tab = await open();
  for (let i = 0; i < 4; i++) {
    const answer = await runAs(agent.pid, () => callTool("eval", { tab, expression: "document.title" }, true));
    expect(answer).toMatchObject({ ok: true, result: "Fixture title" });
    expect(answer).not.toHaveProperty("hint");
  }
});
