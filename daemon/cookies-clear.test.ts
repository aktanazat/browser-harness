// cookies with do: "clear" makes Safari forget one site, so a sign-up can
// start over (clearSite in tools.ts). On 10-02 an agent made TikTok forget
// a failed sign-up in Safari's settings, a row at a time, while the site's
// open tabs set its cookies again.

import { expect, test } from "bun:test";
import { bridge } from "./bridge.ts";
import { connect } from "./fake-safari.ts";
import { runAs } from "./owner.ts";
import { callTool } from "./tools.ts";

// A stand-in extension. Reserve its tab and window IDs so the daemon's
// shared ownership state cannot confuse them with another test's.
// The bare site redirects to www. `sent` records requests in order.
type Shown = { id: number; url: string; windowId: number };
const sent: { op: string; args: unknown[] }[] = [];
let showing: Shown[] = [];
let nextTab = 707000;
let nextWindow = 708000;
// The site's cookies; a page's storage clear deletes those its script
// reads, which here is all of them.
let jar = 5;
let refuseCookieClear = false;
let databaseOutcome: "blocked" | "legacy" | "deleted" = "deleted";
let oldCookieExtension = false;
function answer(op: string, args: unknown[]): unknown {
  if (op === "windows.open") return { windowId: ++nextWindow, tabId: 900 + nextWindow };
  if (op === "tabs.open") {
    const tab = { id: ++nextTab, url: String(args[0]).replace(/^https:\/\/tiktok\.com\//, "https://www.tiktok.com/"), windowId: Number(args[2]) };
    showing.push(tab);
    return tab;
  }
  if (op === "tabs.list") return showing;
  if (op === "tabs.keepProof") return showing.some((t) => t.id === args[0]) ? "6".repeat(32) : null;
  if (op === "tabs.close") {
    showing = showing.filter((t) => t.id !== args[0]);
    return { ok: true };
  }
  if (op === "relay" && args[1] === "tabInfo") return { url: showing.find((t) => t.id === args[0])?.url };
  if (op === "storage.clear") {
    const origin = new URL(showing.find((t) => t.id === args[0])?.url ?? "").origin;
    if (origin !== args[1]) throw new Error("the tab is no longer on the requested origin");
    if (databaseOutcome === "blocked") throw new Error("database removal was not confirmed (1 blocked, 0 failed); close the tab holding the database open before clearing again");
    if (databaseOutcome === "legacy") return { origin };
    jar = 0;
    return { origin, databases: [databaseOutcome] };
  }
  if (op === "cookies.count") return jar;
  if (op === "cookies.clear") {
    if (refuseCookieClear) throw new Error("the cookie store refused the clear");
    return { left: jar };
  }
  if (op === "probe") return [];
  if (op === "cookies.writeVerified") {
    if (oldCookieExtension) throw new Error(`unknown bg op ${op}`);
    return { status: "stored", expirationDate: 2_000_000 };
  }
  return { ok: true };
}
connect({
  send(data: string) {
    const { id, op, args } = JSON.parse(data) as { id: string; op: string; args: unknown[] };
    sent.push({ op, args });
    try {
      bridge.handleMessage(JSON.stringify({ id, value: answer(op, args) }));
    } catch (error) {
      bridge.handleMessage(JSON.stringify({ id, error: error instanceof Error ? error.message : String(error) }));
    }
  },
  close() {},
});

// What changes Safari: a page opened or closed, storage or cookies cleared.
const CHANGES = ["tabs.open", "tabs.close", "storage.clear", "cookies.clear"];
const changes = () => sent.map((m) => m.op).filter((op) => CHANGES.includes(op));

async function openOwned(url: string): Promise<number> {
  const { id } = await callTool("open", { url, background: true, new: true }) as { id: number };
  return id;
}

function opened(agent: number, url: string): Promise<number> {
  return runAs(agent, () => openOwned(url));
}

// A clear would sign the user out of the site in his own tabs, and his open
// pages would set its cookies again at once.
test("a clear is refused while the user has the site open, naming each of his tabs by id and origin, and changes nothing", async () => {
  const agent = Bun.spawn(["sleep", "60"]);
  showing = [
    { id: 7001, url: "https://www.tiktok.com/foryou?lang=en", windowId: 7000 },
    { id: 7002, url: "https://m.tiktok.com/v/1", windowId: 7000 },
    { id: 7003, url: "https://example.com/", windowId: 7000 },
  ];
  sent.length = 0;
  await expect(runAs(agent.pid, () => callTool("cookies", { do: "clear", url: "https://www.tiktok.com/signup" }))).rejects.toThrow(/could affect tab 7001 https:\/\/www\.tiktok\.com\./);
  expect(changes()).toEqual([]);
  agent.kill();
});

// 10-02 live: a clear left a tab the agent had kept for the user open on
// the site, signed out, its page free to set the cookies again.
test("a clear is refused while a tab kept for the user is on the site, and changes nothing", async () => {
  const agent = Bun.spawn(["sleep", "60"]);
  showing = [];
  const kept = await opened(agent.pid, "https://www.tiktok.com/signup");
  await runAs(agent.pid, () => callTool("keep", { tab: kept }));
  sent.length = 0;
  await expect(runAs(agent.pid, () => callTool("cookies", { do: "clear", url: "https://www.tiktok.com/" }))).rejects.toThrow(`tab ${kept} https://www.tiktok.com`);
  expect(changes()).toEqual([]);
  agent.kill();
});

test("a clear closes only the caller's tabs on the requested origin", async () => {
  const agent = Bun.spawn(["sleep", "60"]);
  showing = [{ id: 7003, url: "https://example.com/", windowId: 7000 }];
  const signup = await opened(agent.pid, "https://www.tiktok.com/signup");
  const help = await opened(agent.pid, "https://support.tiktok.com/en");
  const elsewhere = await opened(agent.pid, "https://example.com/");
  const answer = (await runAs(agent.pid, () => callTool("cookies", { do: "clear", tab: signup }))) as { tabsClosed?: number[] };
  expect(answer.tabsClosed).toEqual([signup]);
  expect(showing.map((t) => t.id)).toEqual([7003, help, elsewhere]);
  await runAs(agent.pid, () => callTool("close", { tab: help }));
  await runAs(agent.pid, () => callTool("close", { tab: elsewhere }));
  agent.kill();
});

test("a clear says what it did: the cookies the site had and has left, origins emptied, and those it could not reach", async () => {
  const agent = Bun.spawn(["sleep", "60"]);
  showing = [];
  jar = 5;
  const tab = await opened(agent.pid, "https://m.tiktok.com/signup");
  expect(await runAs(agent.pid, () => callTool("cookies", { do: "clear", tab }))).toMatchObject({
    site: "m.tiktok.com",
    cookiesBefore: 5,
    cookiesLeft: 0,
    originsCleared: ["https://m.tiktok.com"],
    tabsClosed: [tab],
  });
  agent.kill();
});

test("a redirected temporary tab does not clear either origin's storage or cookie jar", async () => {
  showing = [];
  jar = 5;
  const receipt = await runAs(process.pid, () => callTool("cookies", { do: "clear", url: "https://tiktok.com/" }));

  expect(receipt).toMatchObject({
    ok: false, cookiesBefore: 5, cookiesLeft: 5, originsCleared: [],
    notReached: [expect.stringContaining("the tab is no longer on the requested origin")],
  });
  expect(showing).toEqual([]);
});

// A page that loads, or closes, can set the site's cookies again.
test("a clear removes the cookies last, after every page it opened or closed", async () => {
  const agent = Bun.spawn(["sleep", "60"]);
  showing = [];
  const tab = await opened(agent.pid, "https://www.tiktok.com/signup");
  sent.length = 0;
  await runAs(agent.pid, () => callTool("cookies", { do: "clear", tab }));
  expect(changes().at(-1)).toBe("cookies.clear");
  expect(changes()).toContain("tabs.close");
  agent.kill();
});

test("clearing one hostname leaves a neighboring origin's tab open", () => runAs(process.pid, async () => {
  showing = [];
  const chosen = await openOwned("https://chosen.example.test/settings");
  const neighbor = await openOwned("https://neighbor.example.test/settings");
  try {
    const receipt = await callTool("cookies", { do: "clear", tab: chosen });

    expect(showing.map(tab => tab.id)).toEqual([neighbor]);
    expect(receipt).toMatchObject({ site: "chosen.example.test", tabsClosed: [chosen] });
  } finally {
    if (showing.some(tab => tab.id === neighbor)) await callTool("close", { tab: neighbor });
  }
}, "cookies-clear:neighbor"));

test("a cookie-store refusal preserves the receipt for storage that was already cleared", async () => {
  showing = [];
  jar = 5;
  const tab = await opened(process.pid, "https://fixture.example/");
  refuseCookieClear = true;
  try {
    expect(await runAs(process.pid, () => callTool("cookies", { do: "clear", tab }))).toMatchObject({
      ok: false, originsCleared: ["https://fixture.example"], tabsClosed: [tab],
      notReached: [expect.stringContaining("the cookie store refused the clear")],
    });
    expect(showing).toEqual([]);
  } finally {
    refuseCookieClear = false;
  }
});

test.each([
  ["blocked", "close the tab holding the database open"],
  ["legacy", "reload the extension"],
] as const)("a %s database receipt prevents an origin-wide success or clearing its remaining cookies", (outcome, advice) => runAs(process.pid, async () => {
  showing = [];
  jar = 5;
  const tab = await openOwned("https://fixture.example/");
  databaseOutcome = outcome;
  sent.length = 0;
  try {
    expect(await callTool("cookies", { do: "clear", tab })).toMatchObject({
      ok: false, originsCleared: [], tabsClosed: [], cookiesLeft: 5, notReached: [expect.stringContaining(advice)],
    });
    expect(changes()).toEqual(["storage.clear"]);
  } finally {
    databaseOutcome = "deleted";
    await callTool("close", { tab });
  }
}, `cookies-clear:database:${outcome}`));

test("a cookie domain outside the selected hostname is refused before writing", async () => {
  showing = [{ id: 7001, url: "https://shop.example.test/", windowId: 7000 }];
  sent.length = 0;
  await expect(callTool("cookies", { do: "set", tab: 7001, name: "fixture", value: "synthetic", domain: "elsewhere.example.test" })).rejects.toThrow("cookie domain does not match");
  expect(sent.filter(({ op, args }) => op.startsWith("cookies.") || (op === "relay" && args[1] === "eval"))).toEqual([]);
});

test("an older extension cannot receive an unverified cookie write", async () => {
  showing = [{ id: 7001, url: "https://shop.example.test/", windowId: 7000 }];
  oldCookieExtension = true;
  sent.length = 0;
  try {
    await expect(callTool("cookies", { do: "set", tab: 7001, name: "fixture", value: "synthetic" })).rejects.toMatchObject({
      code: "unavailable", effect: "none", message: expect.stringContaining("reload the browser extension"),
    });
    expect(sent.map(({ op }) => op)).toEqual(["relay", "cookies.writeVerified"]);
  } finally { oldCookieExtension = false; }
});

test("the selected origin sets the write route and the receipt only shows verified storage details", async () => {
  showing = [{ id: 7001, url: "https://shop.example.test/", windowId: 7000 }];
  sent.length = 0;
  const set = (url: string) => callTool("cookies", { do: "set", tab: 7001, name: "fixture", value: "synthetic", url });
  expect(await set("https://shop.example.test/receipts")).toEqual({ ok: true, status: "stored", domain: "shop.example.test", name: "fixture", path: "/", expirationDate: 2_000_000 });
  expect(await set("https://other.example.test/")).toMatchObject({ ok: true, status: "stored", domain: "other.example.test" });
  expect(sent.filter(({ op }) => op === "cookies.writeVerified").map(({ args }) => args[2])).toEqual([true, false]);
});
