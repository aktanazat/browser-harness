import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { bridge } from "./bridge.ts";
import { connect } from "./fake-safari.ts";
import { effectOf, keepRequest, NO_EFFECT, type RawReceipt, site, urlMatch } from "./receipt.ts";
import { callTool, formatResult } from "./tools.ts";

// An action's receipt (receipt.ts, withReceipt in content.js) and the waits
// that read the page (waitFor in content.js). The page's half runs here
// from content.js itself: the block between its "tested with
// daemon/receipt.test.ts" markers, which carries site, keepRequest, and
// urlMatch with the daemon's bodies, and the settle and text rules.

type Span = { min: number; quiet: number; max: number; patience?: number; idle?: number; busy?: number; poll?: number };
type PageRules = {
  RECEIPT_SPAN: Span;
  QUIET_SPAN: Span;
  site: typeof site;
  keepRequest: typeof keepRequest;
  urlMatch: typeof urlMatch;
  settleAt: (start: number, last: number, busy: boolean, span: Span, first?: number | null, back?: number | null, stirred?: number | null) => number;
  shows: (page: string, want: string) => boolean;
};

const CONTENT = readFileSync(join(import.meta.dir, "../extension/content.js"), "utf8");
const begin = CONTENT.indexOf("// ---- tested with daemon/receipt.test.ts: begin ----");
const end = CONTENT.indexOf("// ---- tested with daemon/receipt.test.ts: end ----");
const inPage: PageRules = new Function(`${CONTENT.slice(begin, end)}\nreturn { RECEIPT_SPAN, QUIET_SPAN, site, keepRequest, urlMatch, settleAt, shows };`)();

const copies = [["daemon", { site, keepRequest, urlMatch }], ["page", inPage]] as const;

// ---------- which requests a receipt reports ----------

// [method, url, page, kept]
const REQUESTS: [string, string, string, boolean][] = [
  ["POST", "https://shop.example.com/api/order", "https://shop.example.com/cart", true],
  ["GET", "https://api.shop.example.com/cart/items", "https://www.shop.example.com/cart", true],
  ["GET", "https://cdn.other.com/app.js", "https://shop.example.com/cart", false],
  ["GET", "https://static.bbc.co.uk/news.json", "https://www.bbc.co.uk/news", true],
  ["GET", "https://evil.co.uk/news.json", "https://www.bbc.co.uk/news", false],
  ["GET", "http://127.0.0.1:9000/api", "http://127.0.0.1:8080/", true],
  ["GET", "http://127.0.0.2/api", "http://127.0.0.1:8080/", false],
  ["POST", "https://shop.example.com/collect", "https://shop.example.com/cart", false],
  ["GET", "https://shop.example.com/v1/track.gif?u=1", "https://shop.example.com/cart", false],
  ["POST", "https://shop.example.com/g/log", "https://shop.example.com/cart", false],
  ["GET", "https://shop.example.com/Analytics/hit", "https://shop.example.com/cart", false],
  ["GET", "https://shop.example.com/pixel", "https://shop.example.com/cart", false],
  ["POST", "https://shop.example.com/beacon", "https://shop.example.com/cart", false],
  ["DELETE", "https://shop.example.com/track/42", "https://shop.example.com/cart", true],
  ["PUT", "https://shop.example.com/collect", "https://shop.example.com/cart", true],
  ["GET", "https://shop.example.com/login", "https://shop.example.com/cart", true],
  ["GET", "https://shop.example.com/catalog", "https://shop.example.com/cart", true],
  ["GET", "not a url", "https://shop.example.com/cart", false],
];

for (const [where, rules] of copies) {
  test(`${where}: a receipt keeps the page's own requests, less other sites and beacons`, () => {
    for (const [method, url, page, kept] of REQUESTS) expect([method, url, rules.keepRequest({ method, url }, page)]).toEqual([method, url, kept]);
  });

  test(`${where}: a wait's url is a part of the address, parts split by |, or a /regex/ with flags`, () => {
    expect(rules.urlMatch("https://shop.example.com/order/123/done", "/done")).toBe(true);
    expect(rules.urlMatch("https://shop.example.com/cart", "/done")).toBe(false);
    expect(rules.urlMatch("https://shop.example.com/ORDER/123", "/order\\/\\d+/i")).toBe(true);
    expect(rules.urlMatch("https://shop.example.com/ORDER/123", "/order\\/\\d+/")).toBe(false);
    expect(rules.urlMatch("https://console.example.com/settings/billing", "billing|payment")).toBe(true);
    expect(rules.urlMatch("https://console.example.com/settings/payment", "billing|payment")).toBe(true);
    expect(rules.urlMatch("https://console.example.com/settings/keys", "billing|payment")).toBe(false);
    expect(() => rules.urlMatch("", "/(/")).toThrow();
  });
}

// ---------- what a receipt says ----------

const QUIET: RawReceipt = { added: 0, removed: 0, changed: 0, url: null, focus: null, states: [], dialog: null, page: "https://shop.example.com/cart", requests: [], pending: [], errors: [] };

test("a page that did nothing gets none and what to try", () => {
  expect(effectOf(QUIET)).toEqual({ effect: "none", next: NO_EFFECT });
  // a tab that keeps no request log is judged on the rest
  expect(effectOf({ ...QUIET, requests: null, pending: null })).toEqual({ effect: "none", next: NO_EFFECT });
  // beacons and other sites are no reaction
  expect(effectOf({ ...QUIET, requests: [{ method: "POST", url: "https://shop.example.com/collect", status: 204 }, { method: "GET", url: "https://ads.other.com/x", status: 200 }] }).effect).toBe("none");
});

test("errors the page threw come beside the effect, and do not make one", () => {
  const quiet = effectOf({ ...QUIET, errors: ["TypeError: x is undefined"] });
  expect(quiet).toMatchObject({ effect: "none", pageErrors: ["TypeError: x is undefined"] });
  expect(quiet.next).toMatch(/check.*without repeating/i);
  const changed = effectOf({ ...QUIET, added: 3, errors: ["boom"] });
  expect(changed).toMatchObject({ effect: { added: 3 }, pageErrors: ["boom"] });
  expect(changed.next).not.toMatch(/real_input/);
});

test("a click that did nothing, or changed an element or two in place, lists what failed on the page shortly before", () => {
  const earlier = {
    requests: [{ method: "GET", url: "https://api.shop.example.com/accounts/7/unified/", status: 404 }, { method: "GET", url: "https://ads.other.com/x", error: "Load failed" }],
    errors: ["unhandled rejection: Unsuccessful HTTP response"],
  };
  const recent = ["failed: GET api.shop.example.com/accounts/7/unified/ 404", "page error: unhandled rejection: Unsuccessful HTTP response"];
  expect(effectOf({ ...QUIET, earlier })).toEqual({ effect: "none", next: NO_EFFECT, recent });
  const slight = effectOf({ ...QUIET, changed: 1, earlier });
  expect([slight.effect, slight.recent, /likely ignored this; recent lists/.test(slight.next ?? "")]).toEqual([{ changed: 1 }, recent, true]);
  expect(effectOf({ ...QUIET, changed: 1, earlier: { requests: [], errors: [] } }).next).toMatch(/likely ignored this; nothing failed/);
  // an effect with more to it stands without them
  expect(effectOf({ ...QUIET, changed: 1, added: 4, earlier })).toEqual({ effect: { added: 4, changed: 1 } });
  expect(effectOf({ ...QUIET, changed: 9, earlier })).toEqual({ effect: { changed: 9 } });
  // a section it showed (more lines than said quotes) is not little
  const shown = effectOf({ ...QUIET, changed: 1, said: ["Review", "Amount", "From", "To"], earlier: { requests: [], errors: [] } });
  expect([shown.effect, shown.next, shown.recent]).toEqual([{ changed: 1 }, undefined, undefined]);
  // with no request log, or no word of what came before, "nothing failed" is not known
  expect(effectOf({ ...QUIET, requests: null, pending: null, changed: 1, earlier: { requests: [], errors: [] } }).next).toBeUndefined();
  const unknown = effectOf({ ...QUIET, changed: 1 }).next ?? "";
  expect([/likely ignored this/.test(unknown), /nothing failed/.test(unknown)]).toEqual([true, false]);
});

test("a page that refused for want of focus or a real click says what the step needs: Safari in front and a real click, or the password way in", () => {
  const names = (next?: string) => ["activate", "real_input", "passwords"].filter((t) => new RegExp(`\\b${t}\\b`).test(next ?? ""));
  for (const error of ["unhandled rejection: The document is not focused.", "unhandled rejection: The request is not allowed by the user agent or the platform in the current context, possibly because the user denied permission.", "NotAllowedError: denied"]) {
    // the page took the focus and still refused: that effect is no answer
    const got = effectOf({ ...QUIET, focus: "page", errors: [error] });
    expect([error, got.pageErrors, names(got.next)]).toEqual([error, [error], ["activate", "real_input", "passwords"]]);
  }
  expect(effectOf({ ...QUIET, focus: "page", errors: ["TypeError: x is undefined"] }).next).not.toMatch(/\b(?:activate|real_input|handoff)\b/);
});

test("rate limits require backoff, and an ambiguous action error never asks for a repeat", () => {
  const messages = [
    "Maximum number of attempts reached. Try again later.",
    "There was an error processing your application. Please try again.",
    "Something went wrong",
  ];
  for (const line of messages) {
    const answer = effectOf({ ...QUIET, added: 1, said: [line] });
    expect(answer.effect).toEqual({ added: 1, said: [line] });
    expect(answer.next).toMatch(/check.*without repeating/i);
    expect(answer.next).not.toMatch(/real_input|try again/i);
  }
  const request = { method: "POST", url: "https://shop.example.com/api/verify" };
  const limited = effectOf({ ...QUIET, requests: [{ ...request, status: 429 }] });
  expect(limited.effect).toEqual({ net: ["failed: POST /api/verify 429"] });
  expect(limited.next).toMatch(/Retry-After/);
  expect(limited.next).not.toMatch(/real_input/);
  expect(effectOf({ ...QUIET, requests: [{ ...request, status: 500 }] }).next).toMatch(/check.*without repeating/i);
  expect(effectOf({ ...QUIET, added: 1, requests: [{ ...request, url: "https://cdn.other.com/verify", status: 429 }] }).next).toBeUndefined();
  expect(effectOf({ ...QUIET, added: 1, said: ["Saved"] }).next).toBeUndefined();
});

test("an effect quotes the few lines an action brought up, and only counts a whole new section", () => {
  expect(effectOf({ ...QUIET, added: 2, said: ["Code sent", "Check your email"] }).effect).toEqual({ added: 2, said: ["Code sent", "Check your email"] });
  expect(effectOf({ ...QUIET, added: 9, said: ["Item 1", "Item 2", "Item 3", "Item 4"] }).effect).toEqual({ added: 9 });
});

test("failed requests lead the net lines, paths without their queries, then the rest, then those still out", () => {
  const got = effectOf({
    ...QUIET,
    requests: [
      { method: "GET", url: "https://shop.example.com/api/cart?token=abc", status: 200 },
      { method: "POST", url: "https://shop.example.com/api/order", status: 500 },
      { method: "GET", url: "https://api.shop.example.com/stock", error: "TypeError: Load failed" },
      { method: "POST", url: "https://shop.example.com/collect", status: 204 },
    ],
    pending: [{ method: "GET", url: "https://shop.example.com/api/list?page=2" }],
  });
  expect(got.effect).toEqual({ net: ["failed: POST /api/order 500", "failed: GET api.shop.example.com/stock TypeError: Load failed", "GET /api/cart 200", "pending: GET /api/list"] });
});

// A click whose request was still out when its watch ended (a Slate
// form's dialog) left the dialog unread, and agents put a shell sleep
// after 54 clicks in the ten sessions to 09-30; wait quiet covers the
// request instead.
test("an action whose own request is still out says to wait for the page to go quiet, and one on others' requests does not", () => {
  const waitsQuiet = (next?: string) => /\bwait\b/.test(next ?? "") && /\bquiet\b/.test(next ?? "");
  const own = { method: "GET", url: "https://shop.example.com/api/list" };
  expect(waitsQuiet(effectOf({ ...QUIET, pending: [own] }).next)).toBe(true);
  expect(effectOf({ ...QUIET, pending: [{ method: "POST", url: "https://shop.example.com/collect" }, { method: "GET", url: "https://ads.other.com/x" }] }).next).toBe(NO_EFFECT);
  expect(effectOf({ ...QUIET, requests: [{ ...own, status: 200 }] }).next).toBeUndefined();
  // a page that refused the click needs Safari in front first
  expect(effectOf({ ...QUIET, pending: [own], errors: ["NotAllowedError: denied"] }).next).toMatch(/\breal_input\b/);
});

test("a receipt lists ten requests and counts the rest", () => {
  const requests = Array.from({ length: 13 }, (_, i) => ({ method: "GET", url: `https://shop.example.com/api/${i}`, status: 200 }));
  expect(effectOf({ ...QUIET, requests })).toEqual({ effect: { net: [...requests.slice(0, 10).map((_, i) => `GET /api/${i} 200`), "and 3 more"] } });
});

test("a control's state change reads as what it is now and no longer is", () => {
  const got = effectOf({
    ...QUIET,
    states: [
      { who: 'button "Menu"', before: ["collapsed", "focused"], after: ["expanded"] },
      { who: 'checkbox "Gift"', before: ["checked"], after: [] },
      { who: 'combobox "Size"', before: ['value="S"'], after: ['value="M"'] },
      { who: 'button "Same"', before: ["focused"], after: [] },
    ],
  });
  expect(got).toEqual({ effect: { states: ['button "Menu": now expanded, no longer collapsed', 'checkbox "Gift": no longer checked', 'combobox "Size": value="S" -> value="M"'] } });
});

test("an address, focus, or dialog alone is an effect", () => {
  expect(effectOf({ ...QUIET, url: "https://shop.example.com/cart#step2" }).effect).toEqual({ url: "https://shop.example.com/cart#step2" });
  expect(effectOf({ ...QUIET, focus: 'textbox "Email"' }).effect).toEqual({ focus: 'textbox "Email"' });
  expect(effectOf({ ...QUIET, dialog: "confirm" }).effect).toEqual({ dialog: "confirm" });
});

// ---------- matching text ----------

test("the page's text matches case and spacing aside", () => {
  const rows: [string, string, boolean][] = [
    ["BMW M240 i xDrive", "M240i", true],
    ["BMW M240\u00a0i", "m240 I", true],
    ["Order\n  placed", "order placed", true],
    ["BMW M340i", "M240i", false],
    ["Payday", "Paid on", false],
  ];
  for (const [page, want, found] of rows) expect([page, want, inPage.shows(page, want)]).toEqual([page, want, found]);
});

test("the page matches invisible padding and soft hyphens as text, not glyphs", () => {
  for (const invisible of ["\u00AD", "\u034F", "\u200B", "\u200C", "\u200D", "\u2060", "\uFEFF"]) {
    expect(inPage.shows(`USCIS${invisible} told many peo${invisible}ple`, "USCIS told many people")).toBe(true);
    expect(inPage.shows("USCIS told many people", `USCIS told${invisible} many people`)).toBe(true);
  }
});

// ---------- when a watch of the page ends ----------

// A fake clock walks a millisecond at a time; the page changed at the
// times given, and the watch ends at the first moment settleAt allows.
// No change is distinct from a change in the action's own millisecond.
function endsAt(changes: number[], span: Span, busy = false): number {
  let first: number | null = null;
  let last = 0;
  for (let now = 0; now <= 10000; now++) {
    if (changes.includes(now)) {
      first ??= now;
      last = now;
    }
    if (now >= inPage.settleAt(0, last, busy, span, first)) return now;
  }
  throw new Error("the page watch did not end within the fake clock's 10000 ms");
}

// On 10-05 AWS's Forgot password answered none at 300 ms after a redirect,
// but the next snapshot showed its security check. A missing request log
// must not turn a late first change into an ignored click.
const ACTION_ENDS: [string, number[], boolean, number][] = [
  ["no change and no pending request waits for a first change", [], false, 2000],
  ["a first change at 1200 ms gets its quiet span", [1200], false, 1350],
  ["a late first change and its next batch settle together", [1200, 1300], false, 1450],
  ["a batch after a late change has settled is too late", [1200, 1500], false, 1350],
  ["a change in the action's own millisecond keeps the fast answer", [0], false, 300],
  ["an immediate change keeps the fast answer", [50], false, 300],
  ["a change near the minimum gets its quiet span", [250], false, 400],
  ["two early batches settle together", [250, 350], false, 500],
  ["a batch after an early change has settled is too late", [250, 500], false, 400],
  ["an early storm stays bounded", Array.from({ length: 50 }, (_, i) => i * 100), false, 800],
  ["a request the action started still out holds the watch 3 s from the action", [], true, 3000],
  ["a first change at the old maximum gets its quiet span", [800], false, 950],
  ["a late storm cannot keep the watch open", Array.from({ length: 50 }, (_, i) => 1200 + i * 100), false, 1700],
  ["a first change just before patience ends still settles", [1999], false, 2149],
  ["a first change at the patience boundary still settles", [2000], false, 2150],
  ["a first change after patience runs out is too late", [2001], false, 2000],
  ["a storm at the patience boundary reaches the overall bound", Array.from({ length: 50 }, (_, i) => 2000 + i * 100), false, 2500],
];

test.each(ACTION_ENDS)("an action's watch: %s", (_name, changes, busy, end) => {
  expect(endsAt(changes, inPage.RECEIPT_SPAN, busy)).toBe(end);
});

test("a late change whose request is still out is held 3 s from the action, or to its own bound when that is later", () => {
  expect(inPage.settleAt(10000, 11200, true, inPage.RECEIPT_SPAN, 11200)).toBe(13000);
  expect(inPage.settleAt(10000, 12800, true, inPage.RECEIPT_SPAN, 12800)).toBe(13300);
});

// The same clock with a request the action started that the watch sees
// come back at back: the watch holds while it is out, and the page then
// settles as after a late reaction. In the two weeks of logs before 10-19,
// 191 of 955 clicks, keys, and options answered with such a request still
// out at 800 ms, and 69 were followed by a call to wait for it.
function endsWithRequest(changes: number[], back: number): number {
  let last = 0;
  for (let now = 0; now <= 10000; now++) {
    if (changes.includes(now)) last = now;
    const out = now < back;
    if (now >= inPage.settleAt(0, last, out, inPage.RECEIPT_SPAN, 0, out ? null : back)) return now;
  }
  throw new Error("the page watch did not end within the fake clock's 10000 ms");
}

const REQUEST_ENDS: [string, number[], number, number][] = [
  ["a request back at 1 s whose answer the page draws at once settles after the drawing", [1005], 1000, 1155],
  ["a request back at 1 s that changes nothing ends a quiet span after it", [], 1000, 1150],
  ["a request back before the old bound still gets a quiet span after it", [], 400, 550],
  ["a storm after the request comes back stays bounded", Array.from({ length: 50 }, (_, i) => 1000 + i * 100), 1000, 1500],
  ["a request still out at 3 s ends the watch there", [], 5000, 3000],
];

test.each(REQUEST_ENDS)("an action's watch on its own request: %s", (_name, changes, back, end) => {
  expect(endsWithRequest(changes, back)).toBe(end);
});

test("a late change settles relative to the action's start, not the clock's origin", () => {
  expect(inPage.settleAt(10000, 11200, false, inPage.RECEIPT_SPAN, 11200)).toBe(11350);
});

// The same clock with what the page's world says the action started and
// has not finished (a request to any site, a timer): out until outUntil,
// or null for a page that cannot say (no dialogs.js, or an older copy).
// On a Lever form a click that changed nothing cost 2 s each time.
function endsStirred(changes: number[], outUntil: number | null): number {
  let first: number | null = null;
  let last = 0;
  let stirred: number | null = null;
  for (let now = 0; now <= 10000; now++) {
    if (changes.includes(now)) {
      first ??= now;
      last = now;
    }
    stirred = outUntil === null ? null : now < outUntil ? now : (stirred ?? 0);
    if (now >= inPage.settleAt(0, last, false, inPage.RECEIPT_SPAN, first, null, stirred)) return now;
  }
  throw new Error("the page watch did not end within the fake clock's 10000 ms");
}

const STIRRED_ENDS: [string, number[], number | null, number][] = [
  ["a page with nothing out ends the watch at 450 ms", [], 0, 450],
  ["a first change within those 450 ms gets its quiet span", [400], 0, 550],
  ["a first change after them is too late", [500], 0, 450],
  ["a timer out until 800 ms that then draws is seen", [800], 800, 950],
  ["something out until 800 ms that draws nothing ends a quiet span after", [], 800, 949],
  ["something still out at 2 s ends the watch there", [], 5000, 2000],
  ["a page that cannot say waits all of 2 s", [], null, 2000],
  ["a page that cannot say still sees a change at 1200 ms", [1200], null, 1350],
];

test.each(STIRRED_ENDS)("an action's watch on what the page has out: %s", (_name, changes, outUntil, end) => {
  expect(endsStirred(changes, outUntil)).toBe(end);
});

const QUIET_ENDS: [string, number[], number][] = [
  ["without any changes", [], 500],
  ["after a change in the wait's own millisecond", [0], 500],
  ["after the last of two changes", [100, 400], 900],
  ["before a change that comes after it has settled", [100, 400, 1200], 900],
];

test.each(QUIET_ENDS)("a quiet wait ends 500 ms %s", (_name, changes, end) => {
  expect(endsAt(changes, inPage.QUIET_SPAN)).toBe(end);
});

test("a malformed diagnostic cannot replace a later usable page report or cause a bad action receipt", () => {
  const start = CONTENT.indexOf("  // Asks the page's world (dialogs.js)");
  const end = CONTENT.indexOf("  // How far back an action's receipt", start);
  const makeReader = new Function("document", `${CONTENT.slice(start, end)}\nreturn hear;`);
  const read = (...samples: unknown[]) => {
    const page = new EventTarget();
    page.addEventListener("__sh_receipt_ask", () => {
      for (const sample of samples) page.dispatchEvent(new CustomEvent("__sh_receipt_answer", { detail: JSON.stringify(sample) }));
    });
    return makeReader(page)(10, 5);
  };
  const valid = {
    requests: null, pending: [{ method: "GET", url: "https://example.test/" }], errors: ["page said no"], timers: [20], loads: 0,
    earlier: { requests: [{ method: "GET", url: "https://example.test/", status: 404 }], errors: [] },
  };
  expect(read({ ...valid, pending: "unreadable" }, { ...valid, timers: [null] }, valid)).toEqual(valid);
  expect(read({ ...valid, errors: [1] }, { ...valid, earlier: { requests: [null], errors: [] } })).toBeUndefined();
});

test("dialog diagnostics retain only valid records and known fields", () => {
  const start = CONTENT.indexOf("  function dialogReport(");
  const end = CONTENT.indexOf("  document.addEventListener", start);
  const read = new Function(`${CONTENT.slice(start, end)}\nreturn dialogReport;`)();
  const confirmation = { type: "confirm", message: "Stay here?", answer: false, url: "https://example.test/" };
  expect(read(JSON.stringify({ ...confirmation, extra: "not a dialog field" }))).toEqual(confirmation);
  const prompt = { ...confirmation, type: "prompt", answer: "fixture reply" };
  expect(read(JSON.stringify(prompt))).toEqual(prompt);
  const print = { ...confirmation, type: "print", message: "", answer: null };
  expect(read(JSON.stringify(print))).toEqual(print);
  for (const invalid of [null, [], { ...confirmation, type: "other" }, { ...confirmation, answer: "no" }, { ...confirmation, message: 7 }]) {
    expect(read(JSON.stringify(invalid))).toBeNull();
  }
});

test("an accessibility click reports after 300 ms from the click rather than the later receipt call", async () => {
  const helpers = CONTENT.slice(CONTENT.indexOf("  function releasePress("), CONTENT.indexOf("  function pressMark("));
  const start = CONTENT.indexOf("  async function pressDone(");
  const end = CONTENT.indexOf("  // Safari runs no extension script", start);
  const pressDone = new Function("presses", "sleep", "performance", "hear", "RECEIPT_SPAN", "tabSaid", `${helpers}\n${CONTENT.slice(start, end)}\nreturn pressDone;`);
  let now = 240;
  const heard = Promise.withResolvers<number | null>();
  heard.resolve(0);
  const presses = new Map([["mark", {
    el: { classList: { remove() {} }, removeEventListener() {} },
    heard, since: 0,
  }]]);
  const run = pressDone(presses, (ms: number) => {
    if (ms === 500) return new Promise(() => {});
    now += ms;
    return Promise.resolve();
  }, { now: () => now }, () => ({ errors: now >= 290 ? ["late page error"] : [] }), inPage.RECEIPT_SPAN, -1);
  expect({ reply: await run("1", "mark", 500), settledAt: now }).toEqual({
    reply: { delivered: true, targetCurrent: false, errors: ["late page error"] }, settledAt: 300,
  });
});

test("a trusted accessibility click inside the marked control counts, but an unrelated click does not", async () => {
  const start = CONTENT.indexOf("  function pressMark(");
  const end = CONTENT.indexOf("  // Takes the class", start);
  const pressMark = new Function("resolve", "asksPasskey", "slackControl", "picker", "clickBlocked", "presses", "outerWidth", "outerHeight",
    `${CONTENT.slice(start, end)}\nreturn pressMark;`);
  type Event = { isTrusted: boolean; composedPath: () => unknown[] };
  let click: (event: Event) => void = () => {};
  const node = {
    localName: "button", scrollIntoView() {}, classList: { add() {} },
    addEventListener(_name: string, listen: (event: Event) => void) { click = listen; },
  };
  const marks = new Map<string, { heard: { promise: Promise<number> } }>();
  const allows = () => false;
  const { mark } = pressMark(() => node, allows, allows, allows, () => undefined, marks, 1100, 800)("#button");
  const heard = marks.get(mark)?.heard.promise;
  if (!heard) throw new Error("the control did not get a receipt listener");
  click({ isTrusted: true, composedPath: () => [{}] });
  click({ isTrusted: false, composedPath: () => [{}, node] });
  expect(await Promise.race([heard, Promise.resolve("not delivered")])).toBe("not delivered");
  click({ isTrusted: true, composedPath: () => [{}, node] });
  expect(await Promise.race([heard, Promise.resolve("not delivered")])).toEqual(expect.any(Number));
});

test.each([
  { busy: false, beforeSubmit: false, changed: false, settledAt: 300 },
  { busy: true, beforeSubmit: false, changed: true, settledAt: 540 },
  { busy: false, beforeSubmit: true, changed: true, settledAt: 540 },
  { busy: false, beforeSubmit: true, changed: false, settledAt: 540 },
])(
  "a native typing check settles at $settledAt ms (page reports work: $busy, before send: $beforeSubmit)",
  async ({ busy, beforeSubmit, changed, settledAt }) => {
    const helpers = CONTENT.slice(CONTENT.indexOf("  const unmarkField ="), CONTENT.indexOf("  const nativeInputAt ="));
    const start = CONTENT.indexOf("  async function typeField(");
    const end = CONTENT.indexOf("  // The Send button", start);
    const typeField = new Function("realFields", "nativeInputAt", "whenPage", "keeps", "focusedNow", "RECEIPT_SPAN", "Date", "hear", "document",
      `${helpers}\n${CONTENT.slice(start, end)}\nreturn typeField;`);
    let now = 240;
    const el = { isConnected: true, value: "words", classList: { remove() {} } };
    const run = typeField(
      new Map([["mark", { el, boxes: [], before: "", since: 0, beforeSubmit }]]), new WeakMap([[el, 0]]),
      async (_test: () => boolean, ms: number) => { now += ms; if (changed && now >= 400) el.value = "rejected"; },
      Object.is, () => el, inPage.RECEIPT_SPAN, { now: () => now },
      () => ({ pending: [], timers: busy && now < 400 ? [400] : [], loads: 0 }), { readyState: "complete" },
    );
    expect({ reply: await run(null, "mark", "words", false), settledAt: now }).toEqual({
      reply: { kept: !changed, focused: true }, settledAt,
    });
  },
);

// ---------- through the tools ----------

// Safari as the daemon sees it: a page op answers from answers[op], or
// fails with what it throws, and each request to the page is noted as
// [op, args].
function safari(answers: Record<string, (args: unknown[]) => unknown>) {
  const sent: [string, unknown[]][] = [];
  connect({
    send(data: string) {
      const { id, op, args } = JSON.parse(data);
      let reply: { value: unknown } | { error: string };
      try {
        reply = { value: op === "relay" ? (sent.push([args[1], args[2]]), answers[args[1]]?.(args[2]) ?? { ok: true }) : [] };
      } catch (e) {
        reply = { error: e instanceof Error ? e.message : String(e) };
      }
      queueMicrotask(() => bridge.handleMessage(JSON.stringify({ id, ...reply })));
    },
    close() {},
  });
  return sent;
}

test("a click answers with its effect, or with where it led and nothing more", async () => {
  safari({ click: () => ({ ok: true, receipt: QUIET }) });
  expect(await callTool("click", { tab: 7, ref: "#b" })).toMatchObject({ ok: true, effect: "none", next: NO_EFFECT });
  safari({ click: () => ({ ok: true, receipt: { ...QUIET, added: 2 } }) });
  const added = await callTool("click", { tab: 7, ref: "#b" });
  expect(added).toMatchObject({ ok: true, effect: { added: 2 } });
  expect(added).not.toHaveProperty("receipt");
  safari({ click: () => ({ ok: true, navigated: { url: "https://shop.example.com/done", title: "Done" }, receipt: QUIET }) });
  const led = await callTool("click", { tab: 7, ref: "#b" });
  expect(led).toMatchObject({ ok: true, navigated: { url: "https://shop.example.com/done" } });
  expect(led).not.toHaveProperty("effect");
  expect(led).not.toHaveProperty("receipt");
});

test("a click that ran keeps its action receipt if its follow-up snapshot fails", async () => {
  let clicks = 0;
  safari({
    click: () => {
      clicks++;
      return { ok: true, receipt: { ...QUIET, added: 2 } };
    },
    snapshot: () => { throw new Error("the page stopped answering snapshots"); },
  });
  const result = await callTool("click", { tab: 7, ref: "Continue", snapshot: true });
  expect(formatResult(result)).toContain("page read failed: the page stopped answering snapshots");
  expect(result).toMatchObject({
    ok: true,
    effect: { added: 2 },
    pageFailure: { effect: "none", message: "the page stopped answering snapshots" },
  });
  expect(clicks).toBe(1);
});

test("snapshot roots accepted by the direct and action forms reach the same page ref", async () => {
  const seen = safari({
    click: () => ({ ok: true, receipt: { ...QUIET, added: 2 } }),
    wait: () => ({ found: true }),
    snapshot: () => ({ url: "https://shop.example.com/cart", title: "Cart", nodes: 2, truncated: false, snapshot: 'Summary\n[12] button "Pay"' }),
  });
  await callTool("snapshot", { tab: 7, root: 12 });
  const after = await callTool("click", { tab: 7, ref: "Continue", snapshot: { root: "[12]", maxNodes: 12, interactive: true } });
  expect(after).toMatchObject({ page: { snapshot: '[12] button "Pay"' } });
  expect(seen.filter(([op]) => op === "snapshot").map(([, args]) => args[0])).toMatchObject([{ root: "12" }, { root: "12", maxNodes: 12 }]);
});

test("a wait on several texts asks the page for all it wants and says which it saw", async () => {
  const sent = safari({ wait: () => ({ found: true, which: "Declined" }) });
  const got = await callTool("wait", { tab: 7, any: ["Placed", "Declined"], gone: "Loading", url: "/order/", quiet: true, ms: 1000 });
  expect(got).toMatchObject({ ok: true, found: true, which: "Declined" });
  expect(sent[0]).toEqual(["wait", [null, { any: ["Placed", "Declined"], gone: "Loading", url: "/order/", quiet: true }, expect.any(String)]]);
});

test("a wait refuses what the page could not check", async () => {
  safari({});
  await expect(callTool("wait", { tab: 7, any: "Placed" })).rejects.toThrow("any must be a list of texts");
  await expect(callTool("wait", { tab: 7, any: [] })).rejects.toThrow("any must be a list of texts");
  await expect(callTool("wait", { tab: 7, url: "/(/" })).rejects.toThrow("is not a valid /regex/");
});

// A wait with only ms slept all of it: in the car search of 09-27, 107 such
// waits held agents 6.8 minutes on pages long since drawn.
test("a wait with only ms ends once the page settles, which it asks the page for", async () => {
  const sent = safari({ wait: () => ({ found: true }) });
  expect(await callTool("wait", { tab: 7, ms: 20000 })).toMatchObject({ ok: true });
  expect(sent).toEqual([["wait", [null, { quiet: true }, expect.any(String)]]]);
});

test("a bare wait is a quiet wait of the default ms, as its description says", async () => {
  const sent = safari({ wait: () => ({ found: true }) });
  expect(await callTool("wait", { tab: 7 })).toMatchObject({ ok: true });
  expect(sent).toEqual([["wait", [null, { quiet: true }, expect.any(String)]]]);
});

test("a wait with only ms on a page that cannot be watched waits out its ms and does not fail", async () => {
  safari({ wait: () => { throw new Error("Safari could not open https://down.example/: the site did not answer"); } });
  expect(await callTool("wait", { tab: 7, ms: 50 })).toMatchObject({ ok: true });
});

// Late in September agents waited on words no page shows ("zzqq1" to
// "zzqq48") to sleep, 15 minutes of it, and asked for more than the limit.
// On 10-07 a support chat took 160 waits of 30 s; a wait now holds 110 s.
test("a text wait the page never meets says those words never showed; a 60 s wait is kept whole, and an ms past 110000 says it was cut", async () => {
  safari({ wait: () => ({ found: false }) });
  expect(await callTool("wait", { tab: 7, text: "zzqq1", ms: 200000 })).toMatchObject({ ok: false, found: false, failure: { code: "timeout", effect: "none" }, hint: expect.stringContaining("never showed those words"), note: expect.stringContaining("at most 110000") });
  const minute = await callTool("wait", { tab: 7, selector: "#done", ms: 60000 });
  expect(JSON.stringify(minute)).not.toMatch(/never showed|at most/);
});

test("a timed-out wait returns what the page changed before it stopped", async () => {
  let waiting: string | undefined;
  let waitIdentity: unknown;
  connect({
    send(data: string) {
      const { id, op, args } = JSON.parse(data);
      if (op === "relay" && args[1] === "wait") {
        waiting = id;
        waitIdentity = args[2][2];
        return;
      }
      queueMicrotask(() => {
        if (op === "relay" && args[1] === "waitStop" && typeof waitIdentity === "string" && args[2][0] === waitIdentity) {
          bridge.handleMessage(JSON.stringify({ id: waiting, value: { found: false, meanwhile: ["new: No case found", "gone: Checking"] } }));
        }
        bridge.handleMessage(JSON.stringify({ id, value: op === "relay" ? { ok: true } : [] }));
      });
    },
    close() {},
  });
  expect(await callTool("wait", { tab: 7, text: "Case details", ms: 50 })).toMatchObject({ found: false, meanwhile: ["new: No case found", "gone: Checking"] });
});

test("an unchanged checkbox, switch, or radio names the stuck control and suggests its label or scrolling its modal", () => {
  const toggle = { kind: "checkbox" as const, who: 'checkbox "Accept terms"', state: "unchecked" as const };
  const plain = effectOf({ ...QUIET, unchangedToggle: toggle });
  expect(plain.effect).toBe("none");
  expect(plain.next).toContain('checkbox "Accept terms"\'s checkbox state stayed unchecked (unchanged)');
  expect(plain.next).toContain("label or inner input");

  const withFocus = effectOf({ ...QUIET, changed: 2, focus: 'checkbox "Accept terms"', unchangedToggle: toggle });
  expect(withFocus.effect).toEqual({ changed: 2, focus: 'checkbox "Accept terms"' });
  expect(withFocus.next).toContain('checkbox "Accept terms"\'s checkbox state stayed unchecked (unchanged)');
  expect(withFocus.next).toContain("scroll any enclosing terms/modal container");
});
