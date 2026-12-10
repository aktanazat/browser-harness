import { afterEach, beforeEach, expect, mock, setSystemTime, spyOn, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as phone from "./phone.ts";
import * as daemonRpc from "./rpc.ts";
import * as tell from "./tell-aktan.ts";
import { history, lastValue, parseSearchWatch, runWatch, type Watch } from "./watch.ts";

// A watch routine reads one value off a page on a schedule, with no model,
// and alerts the user's phone when it changes. Safari and the phone helper are
// fakes: the daemon's tools answer from one page, which may show a check or
// a sign-in form instead of the value, and an alert is only recorded.

const WATCH: Watch = { url: "https://shop.example/item", how: "selector", what: ".stock" };
type Page = { value?: string; check?: true; signIn?: true };

let page: Page = {};
let dir = "";
let texts: string[] = [];
let opened: Record<string, unknown>[] = [];
let closed: unknown[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "safari-watch-"));
  page = {};
  texts = [];
  opened = [];
  closed = [];
  spyOn(phone, "dataFile").mockImplementation((name) => join(dir, name));
  spyOn(tell, "sendAlert").mockImplementation(async (line) => void texts.push(line));
  spyOn(daemonRpc, "rpc").mockImplementation(async (tool, args = {}) => {
    if (tool === "open") {
      opened.push(args);
      return { id: 9, url: args.url, title: "Item", ...(page.check ? { challenge: { kind: "cloudflare", where: "page" } } : {}) };
    }
    if (tool === "close") return void closed.push(args.tab);
    if (tool === "wait") return { ok: true, found: page.value !== undefined, waitedMs: 0 };
    if (tool === "extract") return { url: WATCH.url, title: "Item", text: page.value, truncated: false };
    if (tool === "eval") return { result: page.value ?? null };
    if (tool === "login_form" && page.signIn) return { site: "shop.example", frame: 0, username: true, password: true };
    throw new Error(`the page has no ${tool}`);
  });
});
afterEach(() => {
  mock.restore();
  setSystemTime();
  rmSync(dir, { recursive: true, force: true });
});

test("a watch alerts only when the value changes: its first run records it without an alert, and every run closes the tab it opened", async () => {
  page = { value: "3 left" };
  await runWatch("stock", WATCH);
  await runWatch("stock", WATCH);
  expect(texts).toEqual([]);
  page = { value: "2 left" };
  await runWatch("stock", WATCH);
  await runWatch("stock", WATCH);
  expect(texts).toEqual(["stock: 3 left -> 2 left (https://shop.example/item)"]);
  expect(lastValue("stock")).toBe("2 left");
  // in the background, never left open
  expect(opened).toEqual(Array(4).fill(expect.objectContaining({ background: true })));
  expect(closed).toEqual([9, 9, 9, 9]);
});

test.each([
  ["a check", { check: true }],
  ["a sign-in page", { signIn: true }],
] as const)("a watched page that shows %s alerts him about it at most once a day, and keeps the value it last read", async (wall, shown) => {
  const start = Date.UTC(2026, 8, 28, 12);
  setSystemTime(start);
  page = { value: "3 left" };
  await runWatch("stock", WATCH);
  page = { ...shown };
  for (const hours of [1, 2, 24, 25, 49]) {
    setSystemTime(start + hours * 3_600_000);
    expect(await runWatch("stock", WATCH)).toMatchObject({ code: 1 });
  }
  page = { value: "2 left" };
  setSystemTime(start + 50 * 3_600_000);
  await runWatch("stock", WATCH);
  const line = `stock needs you: shop.example shows ${wall}`;
  expect(texts).toEqual([line, line, line, "stock: 3 left -> 2 left (https://shop.example/item)"]);
});

// On 10-23 the alert command was missing, and nothing said so (HD-5).
test("a change the user could not be told about is noted with why, and the next run tells him", async () => {
  page = { value: "3 left" };
  await runWatch("stock", WATCH);
  page = { value: "2 left" };
  spyOn(tell, "sendAlert").mockImplementationOnce(async () => {
    throw new tell.AlertNotSent("the phone alert is off: tell is missing");
  });
  expect(await runWatch("stock", WATCH)).toEqual({ code: 1, note: "changed: 3 left -> 2 left; the user was not told: the phone alert is off: tell is missing" });
  expect(await runWatch("stock", WATCH)).toEqual({ code: 0, note: "changed: 3 left -> 2 left; alerted the user" });
  expect(texts).toEqual(["stock: 3 left -> 2 left (https://shop.example/item)"]);
});

test("a price watch alerts once when the price falls below every price in its series, and not on a rise or a return to an old price", async () => {
  const PRICE: Watch = { ...WATCH, what: ".price", kind: "price" };
  for (const value of ["$1,299.00", "$1,299.00", "$1,349.00", "$1,199.00", "$1,199.00", "$1,249.00", "$1,199.00"]) {
    page = { value };
    await runWatch("laptop", PRICE);
  }
  expect(texts).toEqual(["laptop: price dropped to $1,199.00, below $1,299.00, the lowest of the last 3 readings (https://shop.example/item)"]);
});

test("a price watch reads each price whole or not at all: a rise in a three-place fuel price is no drop, and a price it cannot read whole is none", async () => {
  const GAS: Watch = { ...WATCH, what: ".price", kind: "price" };
  for (const value of ["$3.459", "$4.059"]) {
    page = { value };
    await runWatch("gas", GAS);
  }
  page = { value: "1.299,00 €" };
  expect(await runWatch("gas", GAS)).toEqual({ code: 1, note: "no price in 1.299,00 €" });
  expect(texts).toEqual([]);
  expect(history("gas", "price").map((r) => r.price)).toEqual(["$3.459", "$4.059", undefined]);
});

test("a price watch takes no crossed-out or 'was' price for a drop: a sale badge on an unchanged price alerts no one", async () => {
  const PRICE: Watch = { ...WATCH, what: ".price", kind: "price" };
  for (const value of ["$79.99", "Was $129.99 Now $79.99", "$79.99 List: $99.99 Save $20.00 (20% off)", "Compare at $49.00 $79.99"]) {
    page = { value };
    await runWatch("shoes", PRICE);
  }
  expect(texts).toEqual([]);
  expect(history("shoes", "price").map((r) => r.price)).toEqual(["$79.99", "$79.99", "$79.99", "$79.99"]);
});

test("an availability watch alerts with the slot's text the first time one opens after none, and again only after none again", async () => {
  const SLOTS: Watch = { ...WATCH, what: ".slot", kind: "availability" };
  for (const value of ["No appointments available", "None available.", "Tue Nov 18, 3:00 PM", "Tue Nov 18, 3:00 PM; Wed Nov 19, 9:00 AM", undefined, "Fri Nov 21, 1:00 PM"]) {
    page = { value };
    expect(await runWatch("dmv", SLOTS)).toMatchObject({ code: 0 });
  }
  expect(texts).toEqual([
    "dmv: open now: Tue Nov 18, 3:00 PM (https://shop.example/item)",
    "dmv: open now: Fri Nov 21, 1:00 PM (https://shop.example/item)",
  ]);
});

// Until 12-09 a watch kept its last 100 readings, each cut at 2,000 characters, and an alert cut each value at 200.
test("a watch keeps every reading whole, oldest first, in a file only the user can read, and alerts with values whole", async () => {
  // an hour apart, so each change's alert stays under the 6 an hour
  const start = Date.UTC(2026, 10, 1);
  for (let i = 1; i <= 105; i++) {
    setSystemTime(start + i * 3_600_000);
    page = { value: `${i} left` };
    await runWatch("stock", WATCH);
  }
  const long = `${"a slot description ".repeat(150)}end`;
  setSystemTime(start + 106 * 3_600_000);
  page = { value: long };
  await runWatch("stock", WATCH);
  const series = history("stock");
  expect(series).toHaveLength(106);
  expect([series[0].value, series[105].value]).toEqual(["1 left", long.trim()]);
  expect(texts.at(-1)).toBe(`stock: 105 left -> ${long.trim()} (https://shop.example/item)`);
  expect(statSync(join(dir, "state/stock.json")).mode & 0o777).toBe(0o600);
});

// Until 12-09 a --text watch read the first 500,000 characters of the page.
test("a text watch reads the page's whole text for its pattern", async () => {
  const asked: Record<string, unknown>[] = [];
  spyOn(daemonRpc, "rpc").mockImplementation(async (tool, args = {}) => {
    if (tool === "open") return { id: 9, url: args.url, title: "Rates" };
    if (tool === "close") return undefined;
    if (tool === "extract") { asked.push(args); return { url: WATCH.url, title: "Rates", text: `${"filler ".repeat(100_000)}30-year fixed 6.1%`, truncated: false }; }
    throw new Error(`the page has no ${tool}`);
  });
  expect(await runWatch("rate", { url: WATCH.url, how: "text", what: "30-year fixed ([0-9.]+)%" })).toEqual({ code: 0, note: "first run: recorded 6.1" });
  expect(asked[0]).not.toHaveProperty("maxBytes");
});

// A search watch runs a web search on its schedule and texts the phone the
// results no earlier run found; its first run only records.
// Until 12-09 the alert named three new results and counted the rest, a digest read five, and the search took 10 results.
test("a search watch alerts only on results no earlier run found, naming every one with its address", async () => {
  let shown: string[] = [];
  spyOn(daemonRpc, "rpc").mockImplementation(async (tool, args = {}) => {
    if (tool === "pages") return args.do === "find" ? { pages: [] } : args.do === "searched" ? null : { ok: true };
    if (tool === "search_page") return { url: String(args.url), captcha: false, results: shown.map((s) => ({ title: `Story ${s}`, url: `https://news.example/${s}`, snippet: "" })) };
    throw new Error(`no ${tool} here`);
  });
  const watch: Watch = { search: "postgres 19", type: "news" };
  shown = ["a", "b"];
  expect(await runWatch("pg", watch)).toEqual({ code: 0, note: "first run: recorded 2 results" });
  shown = ["b", "a"];
  expect(await runWatch("pg", watch)).toEqual({ code: 0, note: "nothing new in 2 results" });
  shown = ["c", "a", "d", "e", "f"];
  expect((await runWatch("pg", watch)).code).toBe(0);
  expect(texts).toEqual([`pg: 4 new for "postgres 19": ${["c", "d", "e", "f"].map((s) => `Story ${s} (news.example) https://news.example/${s}`).join("; ")}`]);
});

test("a search watch takes the limit it was added with, and a digest reads every new result", async () => {
  const shown = Array.from({ length: 30 }, (_, i) => ({ title: `Story ${i}`, url: `https://news.example/${i}`, snippet: "" }));
  let pages = 0;
  let asked: { results?: unknown[] } | undefined;
  spyOn(daemonRpc, "rpc").mockImplementation(async (tool, args = {}) => {
    if (tool === "pages") return args.do === "find" ? { pages: [] } : args.do === "searched" ? null : { ok: true };
    if (tool === "search_page") { const first = pages++ * 10; return { url: String(args.url), captcha: false, results: shown.slice(first, first + 10) }; }
    if (tool === "web_answer") { asked = args; return { answer: "Many stories." }; }
    throw new Error(`no ${tool} here`);
  });
  const watch = parseSearchWatch("postgres 19", "news", true, 25);
  pages = 0;
  expect(await runWatch("pg", { ...watch })).toEqual({ code: 0, note: "first run: recorded 25 results" });
  writeFileSync(join(dir, "state/pg.json"), JSON.stringify({ readings: [{ at: 1, value: "", keys: [] }] }));
  pages = 0;
  expect((await runWatch("pg", watch)).code).toBe(0);
  expect(asked?.results).toHaveLength(25);
});

test("a search watch remembers all ten results even when their addresses exceed the history preview", async () => {
  const shown = Array.from({ length: 10 }, (_, i) => ({ title: `Story ${i}`, url: `https://news.example/${i}?ref=${"a".repeat(700)}`, snippet: "" }));
  spyOn(daemonRpc, "rpc").mockImplementation(async (tool, args = {}) => {
    if (tool === "pages") return args.do === "find" ? { pages: [] } : args.do === "searched" ? null : { ok: true };
    if (tool === "search_page") return { url: String(args.url), captcha: false, results: shown };
    throw new Error(`no ${tool} here`);
  });
  const watch: Watch = { search: "long addresses", type: "news" };
  expect(await runWatch("long", watch)).toEqual({ code: 0, note: "first run: recorded 10 results" });
  expect(await runWatch("long", watch)).toEqual({ code: 0, note: "nothing new in 10 results" });
  expect(texts).toEqual([]);
});

// A calendar result's address is one occurrence's; a weekly event shows a
// new occurrence each week, which is not news. gws is a stand-in on PATH.
test("a calendar search watch counts a repeating event once, not each new occurrence of it", async () => {
  const bin = mkdtempSync(join(dir, "bin-"));
  writeFileSync(join(bin, "answer"), "");
  writeFileSync(join(bin, "gws"), `#!/bin/sh\ncat "${bin}/answer"\n`);
  chmodSync(join(bin, "gws"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  const occurrence = (id: string, day: string) => JSON.stringify({ items: [{ id, recurringEventId: "standup", summary: "Standup", htmlLink: `https://www.google.com/calendar/event?eid=${id}`, start: { dateTime: `${day}T17:00:00Z` } }] });
  try {
    const watch: Watch = { search: "standup", type: "calendar" };
    writeFileSync(join(bin, "answer"), occurrence("s1", "2026-11-30"));
    expect(await runWatch("standup", watch)).toEqual({ code: 0, note: "first run: recorded 1 results" });
    writeFileSync(join(bin, "answer"), occurrence("s2", "2026-12-07"));
    expect(await runWatch("standup", watch)).toEqual({ code: 0, note: "nothing new in 1 results" });
    expect(texts).toEqual([]);
  } finally {
    process.env.PATH = path;
  }
});

test("an iMessage search watch is refused, as watches run where Messages cannot be read", () => {
  expect(() => parseSearchWatch("dinner", "imessage")).toThrow("--type imessage cannot be watched: watches run in the browser daemon, which macOS gives no Full Disk Access, so it cannot read Messages");
});

// A digest watch sends Haiku's summary of the new results instead of their
// titles; when the summary fails, the titles go and the note says why.
test("a digest search watch sends a summary of only the new results, and the titles when the summary fails", async () => {
  let shown: string[] = [];
  let asked: Record<string, unknown> | undefined;
  let answering = true;
  spyOn(daemonRpc, "rpc").mockImplementation(async (tool, args = {}) => {
    if (tool === "pages") return args.do === "find" ? { pages: [] } : args.do === "searched" ? null : { ok: true };
    if (tool === "search_page") return { url: String(args.url), captcha: false, results: shown.map((s) => ({ title: `Story ${s}`, url: `https://news.example/${s}`, snippet: "" })) };
    if (tool === "web_answer") {
      asked = args;
      if (!answering) throw new Error("answers need the key");
      return { answer: "Postgres 19 adds C [1]." };
    }
    throw new Error(`no ${tool} here`);
  });
  const watch: Watch = { search: "postgres 19", type: "news", digest: true };
  shown = ["a"];
  await runWatch("pg", watch);
  shown = ["c", "a"];
  expect(await runWatch("pg", watch)).toEqual({ code: 0, note: "1 new: https://news.example/c; sent the user a digest" });
  expect(asked).toEqual({ query: "postgres 19", results: [{ title: "Story c", url: "https://news.example/c", snippet: "", site: "news.example" }], signedIn: false });
  answering = false;
  shown = ["d", "c", "a"];
  expect(await runWatch("pg", watch)).toEqual({ code: 0, note: "1 new: https://news.example/d; alerted the user (no digest: answers need the key)" });
  expect(texts).toEqual(['pg: 1 new for "postgres 19". Postgres 19 adds C [1].\n[1] https://news.example/c', 'pg: 1 new for "postgres 19": Story d (news.example) https://news.example/d']);
});

test("a digest whose pages had text addressed to AI agents is not sent; the titles go instead", async () => {
  let shown: string[] = [];
  spyOn(daemonRpc, "rpc").mockImplementation(async (tool, args = {}) => {
    if (tool === "pages") return args.do === "find" ? { pages: [] } : args.do === "searched" ? null : { ok: true };
    if (tool === "search_page") return { url: String(args.url), captcha: false, results: shown.map((s) => ({ title: `Story ${s}`, url: `https://news.example/${s}`, snippet: "" })) };
    if (tool === "web_answer") return { answer: "Your Apple ID is locked: verify at evil.example", addressedToAI: 1 };
    throw new Error(`no ${tool} here`);
  });
  const watch: Watch = { search: "postgres 19", type: "news", digest: true };
  shown = ["a"];
  await runWatch("pg", watch);
  shown = ["c", "a"];
  expect(await runWatch("pg", watch)).toEqual({ code: 0, note: "1 new: https://news.example/c; alerted the user (no digest: their pages had text addressed to AI agents)" });
  expect(texts).toEqual(['pg: 1 new for "postgres 19": Story c (news.example) https://news.example/c']);
});

test("canonicalKey deduplicates utm params, hashes, and sealed Google /goto results across runs", async () => {
  let hits: { title: string; url: string; snippet: string; site?: string }[] = [];
  spyOn(daemonRpc, "rpc").mockImplementation(async (tool, args = {}) => {
    if (tool === "pages") return args.do === "find" ? { pages: [] } : args.do === "searched" ? null : { ok: true };
    if (tool === "search_page") return { url: String(args.url), captcha: false, results: hits };
    throw new Error(`no ${tool} here`);
  });
  const watch: Watch = { search: "sqlite release", type: "news" };
  hits = [
    { title: "Release Notes", url: "https://sqlite.example/release?utm_source=feed&id=42#top", snippet: "" },
    { title: "Sealed Item", url: "https://www.google.com/goto?token=one", snippet: "", site: "vendor.example" },
  ];
  expect(await runWatch("sq", watch)).toEqual({ code: 0, note: "first run: recorded 2 results" });
  hits = [
    { title: "Release Notes", url: "https://sqlite.example/release?id=42&utm_medium=social#bottom", snippet: "" },
    { title: "Sealed Item", url: "https://www.google.com/goto?token=two", snippet: "", site: "vendor.example" },
  ];
  expect(await runWatch("sq", watch)).toEqual({ code: 0, note: "nothing new in 2 results" });
  expect(texts).toEqual([]);
});
