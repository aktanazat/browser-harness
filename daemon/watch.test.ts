import { afterEach, beforeEach, expect, mock, setSystemTime, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as phone from "./phone.ts";
import * as daemonRpc from "./rpc.ts";
import { history, lastValue, runWatch, type Watch } from "./watch.ts";

// A watch routine reads one value off a page on a schedule, with no model,
// and records changes. Safari is faked: the daemon's tools answer from one
// page, which may show a check or a sign-in form instead of the value.

const WATCH: Watch = { url: "https://shop.example/item", how: "selector", what: ".stock" };
type Page = { value?: string; check?: true; signIn?: true };

let page: Page = {};
let dir = "";
let opened: Record<string, unknown>[] = [];
let closed: unknown[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "safari-watch-"));
  page = {};
  opened = [];
  closed = [];
  spyOn(phone, "dataFile").mockImplementation((name) => join(dir, name));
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

test("a watch records changes without false positives, and every run closes the tab it opened", async () => {
  page = { value: "3 left" };
  expect(await runWatch("stock", WATCH)).toEqual({ code: 0, note: "first run: recorded 3 left" });
  expect(await runWatch("stock", WATCH)).toEqual({ code: 0, note: "no change: 3 left" });
  page = { value: "2 left" };
  expect(await runWatch("stock", WATCH)).toEqual({ code: 0, note: "changed: 3 left -> 2 left" });
  expect(await runWatch("stock", WATCH)).toEqual({ code: 0, note: "no change: 2 left" });
  expect(lastValue("stock")).toBe("2 left");
  // in the background, never left open
  expect(opened).toEqual(Array(4).fill(expect.objectContaining({ background: true })));
  expect(closed).toEqual([9, 9, 9, 9]);
});

test.each([
  ["a check", { check: true }],
  ["a sign-in page", { signIn: true }],
] as const)("a watched page that shows %s returns code 1 and keeps the value it last read", async (wall, shown) => {
  page = { value: "3 left" };
  await runWatch("stock", WATCH);
  page = { ...shown };
  expect(await runWatch("stock", WATCH)).toEqual({ code: 1, note: `shop.example shows ${wall}` });
  expect(lastValue("stock")).toBe("3 left");
  page = { value: "2 left" };
  expect(await runWatch("stock", WATCH)).toEqual({ code: 0, note: "changed: 3 left -> 2 left" });
});

test("a price watch reports when the price falls below every price in its series, and not on a rise or a return to an old price", async () => {
  const PRICE: Watch = { ...WATCH, what: ".price", kind: "price" };
  const notes: string[] = [];
  for (const value of ["$1,299.00", "$1,299.00", "$1,349.00", "$1,199.00", "$1,199.00", "$1,249.00", "$1,199.00"]) {
    page = { value };
    notes.push((await runWatch("laptop", PRICE)).note);
  }
  expect(notes.filter((n) => n.startsWith("price dropped"))).toEqual([
    "price dropped to $1,199.00, below $1,299.00, the lowest of the last 3 readings",
  ]);
});

test("a price watch reads each price whole or not at all: a rise in a three-place fuel price is no drop, and a price it cannot read whole is none", async () => {
  const GAS: Watch = { ...WATCH, what: ".price", kind: "price" };
  const notes: string[] = [];
  for (const value of ["$3.459", "$4.059"]) {
    page = { value };
    notes.push((await runWatch("gas", GAS)).note);
  }
  page = { value: "1.299,00 €" };
  expect(await runWatch("gas", GAS)).toEqual({ code: 1, note: "no price in 1.299,00 €" });
  expect(notes.filter((n) => n.startsWith("price dropped"))).toEqual([]);
  expect(history("gas", "price").map((r) => r.price)).toEqual(["$3.459", "$4.059", undefined]);
});

test("a price watch takes no crossed-out or 'was' price for a drop: a sale badge on an unchanged price notes no drop", async () => {
  const PRICE: Watch = { ...WATCH, what: ".price", kind: "price" };
  const notes: string[] = [];
  for (const value of ["$79.99", "Was $129.99 Now $79.99", "$79.99 List: $99.99 Save $20.00 (20% off)", "Compare at $49.00 $79.99"]) {
    page = { value };
    notes.push((await runWatch("shoes", PRICE)).note);
  }
  expect(notes.filter((n) => n.startsWith("price dropped"))).toEqual([]);
  expect(history("shoes", "price").map((r) => r.price)).toEqual(["$79.99", "$79.99", "$79.99", "$79.99"]);
});

test("an availability watch notes opened the first time a slot opens after none, and again only after none again", async () => {
  const SLOTS: Watch = { ...WATCH, what: ".slot", kind: "availability" };
  const notes: string[] = [];
  for (const value of ["No appointments available", "None available.", "Tue Nov 18, 3:00 PM", "Tue Nov 18, 3:00 PM; Wed Nov 19, 9:00 AM", undefined, "Fri Nov 21, 1:00 PM"]) {
    page = { value };
    const r = await runWatch("dmv", SLOTS);
    expect(r.code).toBe(0);
    notes.push(r.note);
  }
  expect(notes.filter((n) => n.startsWith("opened: "))).toEqual([
    "opened: Tue Nov 18, 3:00 PM",
    "opened: Fri Nov 21, 1:00 PM",
  ]);
});

test("a watch keeps its last 100 readings, oldest first, in a file only the user can read", async () => {
  const start = Date.UTC(2026, 10, 1);
  for (let i = 1; i <= 105; i++) {
    setSystemTime(start + i * 3_600_000);
    page = { value: `${i} left` };
    await runWatch("stock", WATCH);
  }
  const series = history("stock");
  expect(series).toHaveLength(100);
  expect([series[0].value, series[99].value]).toEqual(["6 left", "105 left"]);
  expect(statSync(join(dir, "state/stock.json")).mode & 0o777).toBe(0o600);
});
