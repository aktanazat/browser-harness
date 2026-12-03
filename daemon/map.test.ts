import { afterEach, expect, jest, setSystemTime, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { bridge } from "./bridge.ts";
import { paced, seenLater, settledVisit } from "./checks.ts";
import { connect, historyFixture } from "./fake-safari.ts";
import { callTool, formatResult } from "./tools.ts";
import { followPages, mapPages, pagedPages, MAP_SIGNAL, type Listing, type Page } from "./map.ts";
import { checkLearned, learnCheck } from "./notes.ts";
import { runAs } from "./owner.ts";
import { met, remembered } from "./reads.ts";
import { WAIT_NEEDS } from "./receipt.ts";

// The bot checks map meets are learned into site notes (checks.ts): kept
// out of the user's.
process.env.BROWSER_HARNESS_NOTES = mkdtempSync(join(tmpdir(), "map-notes-"));

// Pages that fail in each way a page can: its tab goes away mid-read, it
// answers with an error, a bot check stands in for it, it never shows what
// a wait asks for (a page that is not there), it gives a wait no answer (a
// Safari too loaded to). CLEARING's check and SPLASH's host-firewall
// splash let the browser through on the tab's fourth probe.
const GONE = "https://gone.example/";
const EMPTY = "https://empty.example/";
const WALLED = "https://walled.example/";
const LOST = "https://lost.example/";
const SILENT = "https://silent.example/";
const CLEARING = "https://clearing.example/";
const LATE_WALL = "https://late-wall.example/";
const SPLASH = "https://splash.example/";
// reflex-gate's rule (11-12): a visit to a gate's host within 15 s of the
// one before is turned away; WAF's block is Cloudflare's. BANNED turns away
// every visit.
const GATE = "https://gate.example/";
const BUSY = "https://busy.example/";
const WAF = "https://waf.example/";
const BANNED = "https://banned.example/";
const GATE_MS = 15_000;
const gateLast = new Map<string, number>();
const gateBlocked = new Set<number>();
// eBay's error page, as its guide names it (docs/sites/ebay.md); FLAKY's
// goes when it loads again, as eBay's searches' did in the October hunts
// (AkylHunts AH4).
const ERRORED = "https://ebay.com/sch/i.html?_nkw=lamp";
const FLAKY = "https://ebay.com/sch/i.html?_nkw=desk";
// A page not found that answers a load with HTTP 200 and a fetch with 404,
// as moved pages did on 10-23 (K4).
const MISSING = "https://missing.example/";
// Words no page shows, for a wait.
const ABSENT = "Sold out";
// Google's results pages (K12); CAPTCHA's goes to Google's reCAPTCHA page.
const SEARCH = "https://www.google.com/search?q=";
const CAPTCHA = `${SEARCH}captcha`;

// Pages whose read takes 31.5 s, as each of six Yelp pages' eval did on
// 09-30 (01a0f031).
const SLOW = "https://slow.example/";
const SLOW_MS = 31_500;

// A listing (a search's results) and its links in its order, as eval reads
// them: two items, a help page, an item on another site, one on www, and
// the first two again, one with a #fragment.
const LISTING = "https://shop.example/search?q=lamp";
const LISTED = ["https://shop.example/item/1", "https://shop.example/help", "https://shop.example/item/2#reviews", "https://other.example/item/4", "https://www.shop.example/item/3", "https://shop.example/item/2", "https://shop.example/item/1"];
// A listing over three pages of three items, each page linking the next,
// as eval reads them.
const PAGED = "https://shop.example/c?page=";
// An address Safari saves as a file (a CSV), and one whose load never
// begins in a tab that shows a page.
const FILE = "https://files.example/prices.csv";
const BROKEN_FILE = "https://files.example/broken.csv";
const PRICES = "item,price\nlamp,40\n";
const ARCHIVE = "https://files.example/scans.zip";
const fetchedFiles: string[] = [];
// A file whose site refuses the extension's own fetch with a 403 and
// answers a fetch from one of its pages (Cloudflare on ft.dk, 11-13).
const REFUSED = "https://refusing.example/paper.csv";
// A file its site refuses to its pages too.
const LOCKED = "https://locked.example/paper.csv";
const UNLOADED = "https://unloaded.example/";

// Pages that are no content, as agents' maps met them (audit of 11-16): a
// sign-in page (SAP's, LOCK#1284), Slack's interstitial on its way to the
// app (LOCK#563), and a firewall's rate limit (UKG's, LOCK#1363), each
// under its title and with its words; and a page of content whose title
// names logging in, as an API reference's does.
const SIGNIN = "https://accounts.example/oauth2/authorize?client_id=x";
const LAUNCHING = "https://launching.example/";
const RATED = "https://rated.example/";
const REFERENCE = "https://docs.example/reference/login";
// A page whose text has not come in when it is read.
const QUIET = "https://quiet.example/";
const AUDITED: Record<string, { title: string; text: string }> = {
  [SIGNIN]: { title: "SAP Business Accelerator Hub: Sign In", text: "Sign In\nSAP Business Accelerator Hub\nEmail, User ID or Login Name\n\nDon't have a SAP ID?\nRegister\n\nContinue" },
  [LAUNCHING]: { title: "Redirecting… | Slack", text: "Launching Acme\n\nYou will be redirected in a few moments.\nYou can also open this link in your browser." },
  [RATED]: { title: "You’ve been rate limited", text: "You’ve been rate limited\n\nYour requests have been rate limited by our firewall! This should almost never happen, so email our support and we can help out.\n\nYour IP: 2001:db8::1\nRay ID: a59b46288e1c7c8f" },
  [REFERENCE]: { title: "Login - API Reference", text: "Login\nPOST /v1/login\nReturns a session token." },
};

// A stand-in extension. Each open makes a tab in the window it names; the
// first open's window is made with its own page (tab 900). Reads answer at
// once, a SLOW page's after SLOW_MS, or, while holding, when the test lets
// them. A wait is answered at once, found on every page but LOST, and for
// ABSENT on none, except SILENT's, held. Waits and reads are noted in
// order, and each load (an open, a goto) with its time. FILE shows no
// page: an open of it leaves its tab blank and a goto keeps the tab's page,
// each answering that it is a file. A goto of UNLOADED answers the page
// its tab had.
const tabs = new Map<number, { id: number; windowId: unknown; url: string; title: string }>();
const opened: number[] = [];
const closed: number[] = [];
const readUrls: string[] = [];
const asked: string[] = [];
const held: (() => void)[] = [];
const heldUrls: string[] = [];
const extractOpts: unknown[] = [];
const notionReads = new Map<string, number>();
// SILENT's waits, answered when the test lets them
const unanswered: (() => void)[] = [];
const lateWallWaits = new Map<number, () => void>();
let holding = false;
let stuck: string | undefined;
let nextTab = 0;
const probes = new Map<number, number>();
const loaded: [string, number][] = [];
// A page whose sign-in sends it to SSO, a sign-in form; one moved to a
// public docs page about sign-on, which is no sign-in; one Safari bars the
// extension from in the first tab it opens in, as a Google Forms page was
// on 11-16.
const SIGNED_OUT = "https://docs.example/kb/42";
const SSO = "https://login.example/sso?return=kb";
const MOVED_DOCS = "https://docs.example/kb/43";
const SSO_DOCS = "https://help.example/docs/sso?next=/login";
const REDIRECTS: Record<string, { url: string; title: string }> = {
  [SIGNED_OUT]: { url: SSO, title: "Sign In" },
  [MOVED_DOCS]: { url: SSO_DOCS, title: "Configure single sign-on | ServiceNow" },
};
const BARRED_ONCE = "https://forms.example/form";
const barredOnce = new Set<number>();

const evaluate = historyFixture();
function read(tab: number, op: string): { value?: unknown; error?: string } {
  const page = tabs.get(tab);
  const url = page?.url ?? "";
  const source = { url, title: page?.title };
  readUrls.push(url);
  asked.push(`read ${url}`);
  if (url === GONE) return { error: "no tab" };
  if (url === EMPTY) return { value: { error: "no content root" } };
  if (url === LISTING) return { value: { ok: true, result: { links: LISTED, next: null }, source } };
  if (url.startsWith(PAGED)) {
    const n = Number(url.slice(PAGED.length));
    return { value: { ok: true, result: { links: [1, 2, 3].map((k) => `https://shop.example/p/${3 * n - 3 + k}`), next: n < 3 ? `${PAGED}${n + 1}` : null }, source } };
  }
  if (op === "eval") return { value: { ok: true, result: { cards: 2 }, source } };
  if (op === "fetch") return { value: { status: url === MISSING ? 404 : 200, url, type: "text/html", text: `body of ${url}`, truncated: false } };
  if (url === MISSING) return { value: { url, title: "Page Not Found", text: "Page Not Found\nThe page you asked for has moved.", truncated: false } };
  if (url === SSO) return { value: { url, title: "Sign In", text: "Sign In\nPassword", truncated: false, pageState: { kind: "login_wall", next: "sign in" } } };
  if (url === SPLASH && (probes.get(tab) ?? 0) <= 3) return { value: { url, title: "One moment, please...", text: "Please wait while your request is being verified...", truncated: false } };
  if (Object.hasOwn(AUDITED, url)) return { value: { url, ...AUDITED[url], truncated: false } };
  if (url === QUIET) return { value: { url, title: "Page", text: "", truncated: false } };
  if (url.startsWith("https://medium.example/page/")) return { value: { url, title: "Medium", text: `${url} ${"word ".repeat(2400)}`, truncated: false } };
  if (url === "https://whitecircle.notion.site/page-1") {
    const n = (notionReads.get(url) ?? 0) + 1;
    notionReads.set(url, n);
    if (n === 1) return { value: { url, title: "Notion", text: "", truncated: false } };
    return { value: { url, title: "White Circle Docs", text: "Loaded Notion page content.", truncated: false } };
  }
  return { value: { url, title: "Page", text: `text of ${url}`, truncated: false } };
}

// A load of url, noted; the title it shows: FLAKY's first is its error page.
function load(url: string): string {
  const first = !loaded.some(([u]) => u === url);
  loaded.push([url, performance.now()]);
  return url === LOST || url === MISSING ? "Page Not Found" : url === ERRORED || (url === FLAKY && first) ? "Error Page | eBay" : Object.hasOwn(AUDITED, url) ? AUDITED[url].title : "Page";
}

function answer(op: string, args: unknown[]): { value?: unknown; error?: string } {
  if (op === "windows.open") {
    tabs.set(900, { id: 900, windowId: 1, url: String(args[0]), title: load(String(args[0])) });
    return { value: { windowId: 1, tabId: 900 } };
  }
  if (op === "tabs.list") return { value: [...tabs.values()] };
  if (op === "tabs.keepProof") return { value: tabs.has(Number(args[0])) ? "6".repeat(32) : null };
  if (op === "tabs.open") {
    const url = String(args[0]);
    const title = load(url);
    const file = url === FILE || url === BROKEN_FILE ? { file: "download", fileType: "text/csv", fileBytes: PRICES.length } : url === ARCHIVE ? { file: "download", fileType: "application/zip", fileBytes: 300 * 2 ** 20 } : undefined;
    const at = REDIRECTS[url] ?? { url, title };
    const tab = file ? { id: ++nextTab, windowId: args[2], url: "", title: "" } : { id: ++nextTab, windowId: args[2], ...at };
    tabs.set(tab.id, tab);
    opened.push(tab.id);
    const gate = [GATE, BUSY, WAF].find((g) => url.startsWith(g));
    if (gate) {
      const last = gateLast.get(gate);
      if (last !== undefined && performance.now() - last < GATE_MS) gateBlocked.add(tab.id);
      gateLast.set(gate, performance.now());
    }
    if (url === BANNED) gateBlocked.add(tab.id);
    return { value: file ? { ...tab, url, ...file } : tab };
  }
  if (op === "tabs.navigate") {
    const tab = tabs.get(Number(args[0]));
    const url = String(args[1]);
    if (!tab) return { error: "no tab" };
    if (url === UNLOADED) return { value: tab };
    const title = load(url);
    if (url === FILE || url === BROKEN_FILE) return { value: { ...tab, url, file: "download", fileType: "text/csv", fileBytes: PRICES.length } };
    Object.assign(tab, REDIRECTS[url] ?? { url, title });
    return { value: tab };
  }
  if (op === "fetchFile") {
    fetchedFiles.push(String(args[0]));
    if (String(args[0]) === REFUSED || String(args[0]) === LOCKED || String(args[0]) === BROKEN_FILE) return { error: "download failed: HTTP 403" };
    return { value: { name: "", type: "text/csv", size: PRICES.length, disposition: "attachment; filename=prices.csv", url: String(args[0]), status: 200, data: Buffer.from(PRICES).toString("base64") } };
  }
  if (op === "tabs.close") {
    const tab = Number(args[0]);
    if (tabs.get(tab)?.url === stuck || barredOnce.has(tab)) return { error: "a sheet on the tab kept Safari from closing it" };
    tabs.delete(tab);
    closed.push(tab);
    return { value: { ok: true } };
  }
  if (op === "probe") {
    const tab = Number(args[0]);
    const url = tabs.get(tab)?.url;
    const seen = (probes.get(tab) ?? 0) + 1;
    probes.set(tab, seen);
    if (url === LATE_WALL && lateWallWaits.has(tab)) return { value: [{ frame: 0, url, title: "", text: "Sorry, you have been blocked", markers: [], answered: [], frames: [] }] };
    if (url === SSO_DOCS) return { value: [{ frame: 0, url, title: REDIRECTS[MOVED_DOCS].title, text: "How to configure single sign-on", markers: [], answered: [], frames: [] }] };
    const walled = url === WALLED || (url === CLEARING && seen <= 3);
    if (url === CAPTCHA) return { value: [{ frame: 0, url: "https://www.google.com/sorry/index", title: "", text: "", markers: [], answered: [], frames: [] }] };
    if (gateBlocked.has(tab)) return { value: [{ frame: 0, url, title: "", text: url.startsWith(WAF) ? "Sorry, you have been blocked" : "Blocked: automated browser detected.", markers: [], answered: [], frames: [] }] };
    if (url === SPLASH && seen <= 3) return { value: [{ frame: 0, url, title: "One moment, please...", text: "Please wait while your request is being verified...", markers: [], answered: [], frames: [] }] };
    return { value: walled ? [{ frame: 0, url, title: "Just a moment...", text: "", markers: [], answered: [], frames: [] }] : url === CLEARING || url === SPLASH ? [{ frame: 0, url, title: "Page", text: "", markers: [], answered: [], frames: [] }] : [] };
  }
  return { value: { ok: true } };
}

connect({
  send(data: string) {
    const { id, op, args } = JSON.parse(data) as { id: string; op: string; args: unknown[] };
    const reply = (r: { value?: unknown; error?: string }) => bridge.handleMessage(JSON.stringify({ id, ...r }));
    if (op !== "relay") return reply(answer(op, args));
    if (Number(args[0]) === 900 && args[1] === "eval") {
      const result = evaluate(900, (args[2] as string[])[0]);
      return reply({ value: { ok: true, result } });
    }
    if (args[1] === "wait") {
      const url = tabs.get(Number(args[0]))?.url ?? "";
      const [selector, want] = args[2] as [string | null, { text?: string; quiet?: boolean }];
      asked.push(`wait ${url} for ${want.text ?? (want.quiet ? "quiet" : selector)}`);
      if (url === SILENT) return void unanswered.push(() => reply({ value: { found: true } }));
      if (url === LATE_WALL) return void lateWallWaits.set(Number(args[0]), () => reply({ value: { found: false } }));
      if (url === SSO_DOCS && want.text === "Later article section") return void setTimeout(() => reply({ value: { found: true } }), 3500);
      return reply({ value: { found: url === SSO_DOCS ? want.text === "Configure single sign-on" : url !== LOST && url !== SSO && want.text !== ABSENT } });
    }
    if (args[1] === "extract" && tabs.get(Number(args[0]))?.url.startsWith("https://gather.example/")) {
      extractOpts.push((args[2] as unknown[])[0]);
    }
    if (args[1] === "waitStop") {
      lateWallWaits.get(Number(args[0]))?.();
      return reply({ value: { ok: true } });
    }
    // a missed wait's look at whether the page drew anything (tools.ts
    // DRAWN) is the wait's, not a read
    if (args[1] === "eval" && String((args[2] as unknown[])[0]).includes("innerText.trim()")) return reply({ value: { ok: true, result: true } });
    if (args[1] === "fetchFile") {
      const url = String((args[2] as unknown[])[0]);
      const page = tabs.get(Number(args[0]))?.url ?? "";
      // Safari's PDF viewer, the tab showing the file, runs no page script.
      const onSite = URL.parse(page)?.origin === URL.parse(url)?.origin && page !== url && url !== LOCKED;
      if (!onSite) return reply({ error: "Load failed" });
      return reply({ value: { name: "", type: "text/csv", size: PRICES.length, disposition: null, url, status: 200, data: Buffer.from(PRICES).toString("base64") } });
    }
    if (holding) {
      heldUrls.push(tabs.get(Number(args[0]))?.url ?? "");
      held.push(() => reply(read(Number(args[0]), String(args[1]))));
    }
    else if (tabs.get(Number(args[0]))?.url.startsWith(SLOW)) setTimeout(() => reply(read(Number(args[0]), String(args[1]))), SLOW_MS);
    else if (tabs.get(Number(args[0]))?.url === BARRED_ONCE && barredOnce.size === 0) {
      barredOnce.add(Number(args[0]));
      reply({ error: `Safari would not let the extension into the tab at ${BARRED_ONCE}: it shows a page no extension may read. Nothing was done in the page` });
    } else reply(read(Number(args[0]), String(args[1])));
  },
  close() {},
});

// the answers settle in microtasks, which all run before the next turn
const settled = () => new Promise((resolve) => setImmediate(resolve));

afterEach(() => {
  jest.useRealTimers();
});

// A map on the fake clock, which moves on 500 ms at a time once the pages
// have answered all they were asked: open waits on a bot check (challenge.ts).
async function waited<T>(run: Promise<T>): Promise<T> {
  let done = false;
  const end = () => {
    done = true;
  };
  void run.then(end, end);
  while (!done) {
    await settled();
    jest.advanceTimersByTime(500);
  }
  return run;
}

// map as its tool runs it: each page's open, read, and close go through callTool
const map = async (args: Record<string, unknown>) => (await mapPages(args, callTool)).pages;
const urls = (n: number) => Array.from({ length: n }, (_, i) => `https://shop.example/item/${i}`);
const savedPath = (p: Page) => (p.value && typeof p.value === "object" && "saved" in p.value && typeof p.value.saved === "string" ? p.value.saved : "");

// Lets the held reads answer a batch at a time until the map is done, and
// returns how many reads were in flight at each batch.
async function batches(args: Record<string, unknown>): Promise<number[]> {
  holding = true;
  const sizes: number[] = [];
  let done = false;
  const run = map(args).finally(() => (done = true));
  try {
    while (!done) {
      await settled();
      if (held.length > 0) sizes.push(held.length);
      heldUrls.length = 0;
      for (const release of held.splice(0)) release();
    }
    await run;
    return sizes;
  } finally {
    holding = false;
  }
}

async function heldBatches(args: Record<string, unknown>): Promise<string[][]> {
  holding = true;
  held.length = 0;
  heldUrls.length = 0;
  const groups: string[][] = [];
  let done = false;
  const run = map(args).finally(() => (done = true));
  try {
    while (!done) {
      await settled();
      if (heldUrls.length > 0) groups.push(heldUrls.splice(0));
      for (const release of held.splice(0)) release();
    }
    await run;
    return groups;
  } finally {
    holding = false;
  }
}

test("map reads as many pages at once as asked, four when not asked", async () => {
  expect(await batches({ urls: urls(10) })).toEqual([4, 4, 2]);
  expect(await batches({ urls: urls(5), concurrency: 2 })).toEqual([2, 2, 1]);
});

// Each page at once is a tab in the user's Safari and a page's load on his
// machine; asking for more does not get more.
test("map never reads more than four pages at once, its agent's tab limit", async () => {
  expect(await batches({ urls: urls(10), concurrency: 9 })).toEqual([4, 4, 2]);
});

test("a page that fails is reported in its place, and the others are still read", async () => {
  const pages = await map({ urls: ["https://shop.example/a", GONE, EMPTY, "https://shop.example/b"] });
  expect(pages.map((p) => [p.url, p.ok])).toEqual([["https://shop.example/a", true], [GONE, false], [EMPTY, false], ["https://shop.example/b", true]]);
  expect(pages[3]).toMatchObject({ value: { text: "text of https://shop.example/b" } });
  expect(pages[1]).toMatchObject({ error: "no tab" });
  expect(pages[2]).toMatchObject({ error: "no content root" });
});

// On 10-13 two maps took 30 s each and answered every page "extension
// request tabs.list timed out after 30000ms", without isError, as a map
// that had worked.
test("a map whose every page the extension left unanswered fails as a whole, extension stuck; one page failing on its own still answers the pages", async () => {
  const silent = (tool: string) => (tool === "open" ? Promise.reject(new Error("extension request tabs.list timed out after 5000ms")) : Promise.resolve({ ok: true }));
  const stuck = (tool: string, args: Record<string, unknown>) => (args.url === urls(3)[2] ? Promise.reject(new Error("extension stuck: the Safari extension has answered none of the last 2 tabs.list requests (for 10 s); try again in a minute")) : silent(tool));
  await expect(mapPages({ urls: urls(3) }, stuck)).rejects.toThrow(/^extension stuck: .* none of map's 3 pages \(its tabs\.list requests went unanswered\); map again in a minute/);
  const oneOwn = (tool: string, args: Record<string, unknown>) => (args.url === urls(3)[0] ? Promise.reject(new Error(`Safari could not open ${urls(3)[0]}: the site did not answer`)) : silent(tool));
  expect((await mapPages({ urls: urls(3) }, oneOwn)).pages.map((p) => p.ok)).toEqual([false, false, false]);
});

test("a disconnected batch resumes only unread safe pages and never replays an uncertain action", async () => {
  jest.useFakeTimers();
  const addresses = urls(3);
  const attempts = new Map<string, number>();
  const read: string[] = [];
  const lost = "the Safari extension disconnected before it answered (Safari quit, or the extension reloaded); try again";
  const call = async (tool: string, args: Record<string, unknown>) => {
    if (tool === "open") {
      const url = String(args.url);
      const count = (attempts.get(url) ?? 0) + 1;
      attempts.set(url, count);
      if (url === addresses[2] && count === 1) throw new Error(lost);
      return { id: addresses.indexOf(url) + 1, url };
    }
    if (tool === "extract") {
      read.push(addresses[Number(args.tab) - 1]);
      return { text: "read" };
    }
    return { ok: true };
  };
  const safe = await waited(mapPages({ urls: addresses, what: "extract", fresh: true }, call));
  expect(safe.pages.map((page) => [page.url, page.ok])).toEqual(addresses.map((url) => [url, true]));
  expect(read.sort()).toEqual(addresses.slice().sort());
  expect(addresses.map((url) => attempts.get(url))).toEqual([1, 1, 2]);
  expect(safe.urls).toBeUndefined();

  let actions = 0;
  const unsafe = await mapPages({ urls: [addresses[0]], what: "eval", expression: "document.querySelector('button').click()", fresh: true },
    async (tool) => {
      if (tool === "open") return { id: 1, url: addresses[0] };
      if (tool === "eval") { actions++; throw new Error(lost); }
      return { ok: true };
    });
  expect(actions).toBe(1);
  expect(unsafe.pages[0]).toMatchObject({ ok: false, failure: { effect: "possibly_effected" } });
  expect(unsafe.urls).toBeUndefined();
});

test("map keeps a safe read pending through a reconnect, but never retries a first not-connected answer", async () => {
  jest.useFakeTimers();
  const url = urls(1)[0];
  const disconnected = "the Safari extension disconnected before it answered (Safari quit, or the extension reloaded); try again";
  const notConnected = "Safari extension not connected — run browser doctor to check Safari Harness Bridge";
  let opens = 0;
  const recovered = await waited(mapPages({ urls: [url], what: "extract", fresh: true }, async (tool) => {
    if (tool === "open") {
      opens++;
      if (opens < 3) throw new Error(opens === 1 ? disconnected : notConnected);
      return { id: 1, url };
    }
    if (tool === "extract") return { text: "reconnected" };
    return { ok: true };
  }));
  expect(recovered.pages).toMatchObject([{ ok: true, value: { text: "reconnected" } }]);
  expect(opens).toBe(3);
  expect(recovered.urls).toBeUndefined();

  let initialOpens = 0;
  const unavailable = await mapPages({ urls: [url], what: "extract", fresh: true }, async (tool) => {
    if (tool === "open") { initialOpens++; throw new Error(notConnected); }
    return { ok: true };
  });
  expect(unavailable.pages[0]).toMatchObject({ ok: false, error: notConnected });
  expect(initialOpens).toBe(1);
});

// On 10-29 os.html, the longest of 20 python docs pages map read four at a
// time, did not answer in 10 s (baseline).
test("a page that answers nothing in time is read once more after the others, and one that stalls again is given back to map again", async () => {
  const [a, b, c] = urls(3);
  const stall = (url: string) => `the page at ${url} did not answer in 10 s (a dialog open on it, or a page stuck loading, holds it); reload it with goto and retry`;
  const shown = new Map<number, string>();
  const reads: string[] = [];
  let next = 0;
  const call = async (tool: string, args: Record<string, unknown>) => {
    if (tool === "open" || tool === "goto") {
      const id = tool === "open" ? ++next : Number(args.tab);
      shown.set(id, String(args.url));
      return { id, url: args.url };
    }
    if (tool === "extract") {
      const url = shown.get(Number(args.tab)) ?? "";
      reads.push(url);
      if (url === c || (url === a && reads.length === 1)) throw new Error(stall(url));
      return { url, text: `text of ${url}` };
    }
    return { ok: true };
  };
  const answer = await mapPages({ urls: [a, b, c], concurrency: 1 }, call);
  expect(reads).toEqual([a, b, c, a, c]);
  expect(answer.pages).toMatchObject([{ url: a, ok: true }, { url: b, ok: true }, { url: c, ok: false, error: `the page at ${c} did not answer in 10 s (a dialog open on it, or a page stuck loading, holds it); map it again` }]);
  expect(answer.urls).toEqual([c]);
});

// Of the 61 map pages answered "not closed" in the 10-29 audit, 48 had met
// a dropped link.
test("a close a dropped link left unanswered is asked again, and its page is not said to be left open", async () => {
  const lost = "the Safari extension disconnected before it answered (Safari quit, or the extension reloaded); try again";
  const closes: number[] = [];
  const call = async (tool: string, args: Record<string, unknown>) => {
    if (tool === "open") return { id: 1, url: args.url };
    if (tool === "extract") return { text: "read" };
    if (tool === "close") {
      closes.push(Number(args.tab));
      if (closes.length === 1) throw new Error(lost);
    }
    return { ok: true };
  };
  const { pages } = await mapPages({ urls: urls(1) }, call);
  expect(closes).toEqual([1, 1]);
  expect(pages[0]).not.toHaveProperty("closeError");
});

// On 10-23 a map of two leaflet PDFs waited 36 s on each to read nothing
// (SR-7).
test("a PDF page is read whether Safari saves it, which open reads, or shows it in its viewer, which pdf reads", async () => {
  const downloaded = "https://shop.example/leaflet?download=true";
  const shown = "https://shop.example/leaflet.pdf";
  const call = async (tool: string, args: Record<string, unknown>) => {
    if (tool === "open") return args.url === downloaded ? { url: args.url, file: "pdf", text: `text of ${args.url}`, note: "the address is a file, read here; the blank tab it opened closed" } : { id: 2, url: args.url };
    if (tool === "extract") throw new Error(`this is a PDF in Safari's viewer, which page reads do not reach: read its text with pdf {do: "read", url: "${shown}"}`);
    if (tool === "pdf") return { url: args.url, text: `text of ${args.url}` };
    return { ok: true };
  };
  const { pages } = await mapPages({ urls: [downloaded, shown] }, call);
  expect(pages).toMatchObject([{ url: downloaded, ok: true, value: { text: `text of ${downloaded}` } }, { url: shown, ok: true, value: { text: `text of ${shown}` } }]);
});

// In the logs through 10-29 agents met the blank tab of an address Safari
// saves as a file 56 times in 41 sessions, each a call more (friction).
test("an address Safari saves as a file is read in the call that loads it, by open, goto, or map, and leaves no blank tab", async () => {
  const before = opened.length;
  const read = await callTool("open", { url: FILE, background: true }, false);
  expect(read).toMatchObject({ url: FILE, type: "text/csv", text: PRICES, file: "download" });
  expect(read).not.toHaveProperty("id");
  const pages = await map({ urls: ["https://shop.example/a", FILE], concurrency: 1 });
  expect(pages[1]).toMatchObject({ url: FILE, ok: true, value: { text: PRICES } });
  const mine = opened.slice(before);
  expect(mine).toHaveLength(2);
  expect(mine.filter((t) => !closed.includes(t))).toEqual([]);
});

test("failed file conversion closes only a new temporary tab and preserves the original error", async () => {
  const before = opened.length;
  try {
    await expect(callTool("open", { url: BROKEN_FILE, background: true }, false)).rejects.toThrow("HTTP 403");
    const temporary = opened.at(-1)!;
    expect(tabs.has(temporary)).toBe(false);
    expect(closed.filter((tab) => tab === temporary)).toHaveLength(1);

    await expect(callTool("open", { url: BROKEN_FILE, background: true, keep: true }, false)).rejects.toThrow("HTTP 403");
    const kept = opened.at(-1)!;
    expect(tabs.has(kept)).toBe(true);
    const { id } = await callTool("open", { url: "https://fixture.invalid/original", background: true }, false) as { id: number };
    await expect(callTool("goto", { tab: id, url: BROKEN_FILE }, false)).rejects.toThrow("HTTP 403");
    expect(tabs.has(id)).toBe(true);

    stuck = "";
    const saved = await callTool("open", { url: FILE, background: true }, false);
    expect(saved).toMatchObject({ id: opened.at(-1), text: PRICES, note: expect.stringContaining("did not close") });
  } finally {
    stuck = undefined;
    for (const id of opened.slice(before)) if (tabs.has(id)) await callTool("close", { tab: id }, false);
  }
});

// The link carries a fetched file whole, as base64: a 16.5 MB answer
// dropped it before 10-29, and every agent's call with it.
test("a file past 50 MB is not fetched over the link; the answer gives its size and how to save it", async () => {
  const read = await callTool("open", { url: ARCHIVE, background: true }, false);
  expect(read).toMatchObject({ url: ARCHIVE, type: "application/zip", bytes: 300 * 2 ** 20, file: "download", note: expect.stringContaining(`save it with download {url: "${ARCHIVE}"}`) });
  expect(read).not.toHaveProperty("id");
  expect(fetchedFiles).not.toContain(ARCHIVE);
});

test("map reports the title of the document an eval ran on", async () => {
  const pages = await map({ urls: ["https://shop.example/a", LOST], what: "eval", expression: "document.title" });
  expect(pages.map((p) => [p.url, p.title])).toEqual([["https://shop.example/a", "Page"], [LOST, "Page Not Found"]]);
});

// 10-16: a hunt's eBay searches answered "Error Page | eBay", which an
// agent read as no listings (HuntsUsage); in the October hunts the same
// searches loaded when opened again, and two agents wrote loops of their
// own to ask again (AkylHunts AH4).
test("a page that opens as its site's error page is loaded again 2 s and then 5 s later: read once it loads, failed with open's warning if it never does", async () => {
  jest.useFakeTimers();
  readUrls.length = 0;
  const from = loaded.length;
  const [flaky, errored, other] = await waited(map({ urls: [FLAKY, ERRORED, "https://shop.example/a"] }));
  expect(flaky).toMatchObject({ url: FLAKY, ok: true, retried: 1, value: { text: `text of ${FLAKY}` } });
  expect(errored).toMatchObject({ url: ERRORED, ok: false, retried: 2, error: expect.stringContaining("answered with its error page") });
  expect(other).not.toHaveProperty("retried");
  expect(readUrls.toSorted()).toEqual([FLAKY, "https://shop.example/a"].toSorted());
  const [first, second, third] = loaded.slice(from).filter(([url]) => url === ERRORED).map(([, at]) => at);
  expect(second - first).toBeGreaterThanOrEqual(2000);
  expect(third - second).toBeGreaterThanOrEqual(5000);
});

test("every tab map opens is closed, a failed page's and a bot check's included", async () => {
  jest.useFakeTimers();
  const before = opened.length;
  await waited(map({ urls: ["https://shop.example/a", GONE, EMPTY, WALLED] }));
  const mine = opened.slice(before);
  expect(mine.length).toBe(4);
  expect(closed.filter((t) => mine.includes(t)).sort()).toEqual(mine.sort());
  expect([...tabs.keys()]).toEqual([900]);
});

// Until 10-29 each page opened a tab of its own: a map of 20 pages opened
// 20 tabs in a Safari holding 524 (baseline).
test("map opens one tab for each page it reads at once, reads each page in a load of its own, and closes them", async () => {
  const before = opened.length;
  const from = loaded.length;
  const pages = await map({ urls: urls(20), concurrency: 4 });
  expect(pages.map((p) => p.value)).toEqual(urls(20).map((url) => expect.objectContaining({ text: `text of ${url}` })));
  expect(loaded.slice(from).map(([url]) => url).toSorted()).toEqual(urls(20).toSorted());
  const mine = opened.slice(before);
  expect(mine).toHaveLength(4);
  expect(mine.filter((t) => !closed.includes(t))).toEqual([]);
});

// A goto that answers the page its tab showed has not loaded the next one,
// which a read would then take for it.
test("a page whose load never begins in a reader's tab opens in a tab of its own, and is never read as the page before it", async () => {
  const before = opened.length;
  const pages = await map({ urls: ["https://shop.example/a", UNLOADED], concurrency: 1 });
  expect(pages[1]).toMatchObject({ url: UNLOADED, ok: true, value: { text: `text of ${UNLOADED}` } });
  expect(opened.length - before).toBe(2);
});

test("map does not count an eval without a script result as read", async () => {
  const url = "https://cards.example/";
  const answer = await mapPages({ urls: [url], what: "eval", expression: "cards()" }, async (tool) => {
    if (tool === "open") return { id: 1, url };
    return { ok: true };
  });
  expect(answer.pages[0]).toMatchObject({ url, ok: false, error: expect.stringContaining("no result") });
});

test.each(["extract", "snapshot", "eval"])("map attributes a redirected %s to the document read in a reused tab", async (what) => {
  const from = "https://shop.example/old";
  const url = "https://shop.example/requested";
  const finalUrl = "https://shop.example/landed";
  let pagesRead = 0;
  const output = (at: string, title: string) => what === "eval"
    ? { ok: true, result: 42, source: { url: at, title } }
    : { url: at, title, [what === "extract" ? "text" : "snapshot"]: `Content at ${at}` };
  const answer = await mapPages({ urls: [from, url], what, expression: "42", concurrency: 1 }, async (tool) => {
    if (tool === "open") return { id: 1, url: from, title: "Old title" };
    if (tool === "goto") return { id: 1, url, title: "Old title" };
    if (tool === what) return pagesRead++ === 0 ? output(from, "Old title") : output(finalUrl, "Landed title");
    return { ok: true };
  });
  expect(answer.pages[1]).toMatchObject({ url, finalUrl, title: "Landed title", ok: true });
  if (what === "eval") {
    expect(answer.pages[1].value).toEqual({ ok: true, result: 42 });
    expect(formatResult(answer)).toContain(`redirected to ${finalUrl}`);
  }
});

test("map reports a blank document in a reused tab as unread", async () => {
  let read = 0;
  const from = "https://shop.example/old";
  const url = "https://shop.example/requested";
  const { pages } = await mapPages({ urls: [from, url], concurrency: 1 }, async (tool) => {
    if (tool === "open") return { id: 1, url: from, title: "Old title" };
    if (tool === "goto") return { id: 1, url, title: "Old title" };
    if (tool === "extract") return read++ === 0 ? { url: from, title: "Old title", text: "Old page" } : { url: "about:blank", title: "", text: "" };
    return { ok: true };
  });
  expect(pages[1]).toMatchObject({ url, ok: false, error: expect.stringContaining("blank") });
  expect(pages[1]).not.toHaveProperty("value");
  expect(pages[1]).not.toHaveProperty("title");
});

// Nobody watches these tabs, so a check still up once open has waited on it
// is reported with the step that often gets past it: the page opened in a
// tab, and a wait. In October 28 of 48 runs read "or leave it" as leave it.
test("a bot check is reported on its page and its page is never read", async () => {
  jest.useFakeTimers();
  readUrls.length = 0;
  const pages = await waited(map({ urls: [WALLED, "https://shop.example/a"] }));
  expect(pages[0]).toMatchObject({ url: WALLED, ok: false, challenge: { kind: "cloudflare", where: "page" } });
  expect(pages[1].ok).toBe(true);
  expect(readUrls).toEqual(["https://shop.example/a"]);
});

// egov.uscis.gov's wall let Safari through by itself (09-30), and so did
// ville.rosemere.qc.ca's host-firewall splash (11-13).
test.each([CLEARING, SPLASH])("a bot check that lets the browser through is waited out, and its page is read: %s", async (url) => {
  jest.useFakeTimers();
  const [page] = await waited(map({ urls: [url] }));
  expect(page).toMatchObject({ url, ok: true, value: { text: `text of ${url}` } });
  expect(page).not.toHaveProperty("challenge");
});

// A site whose wall stayed up through two handoffs is not waited on by
// handoff; open still waits on it, so a wall that now clears is learned
// again and the site is not handed to the user for ever.
test("a check once marked as one waiting never clears is still waited on, and its clearing is learned", async () => {
  jest.useFakeTimers();
  learnCheck(CLEARING, () => ({ kind: "cloudflare", where: "page", signal: "title", last: "2026-11-12", waitFailed: 2 }));
  const [page] = await waited(map({ urls: [CLEARING] }));
  expect(page).toMatchObject({ url: CLEARING, ok: true });
  expect(checkLearned(CLEARING)?.clearedMs).toBeGreaterThan(0);
});

test("an obsolete within field cannot skip a reserved pacing turn", async () => {
  jest.useFakeTimers();
  const host = "pace-reservation.fixture.invalid";
  const at = Date.now();
  await expect(callTool("pace", { host, gap: 3000 })).resolves.toEqual({ at });
  await expect(callTool("pace", { host, within: 1 })).resolves.toEqual({ at: at + 3000 });
});

test("expired visits, turns and retry strikes retire without dropping a future reservation", async () => {
  jest.useFakeTimers();
  const fixture = "retirement-fixture";
  const pacing = await import(`./pace.ts?${fixture}`) as typeof import("./pace.ts");
  const checks = await import(`./checks.ts?${fixture}`) as typeof import("./checks.ts");
  const now = Date.now();
  const visit = "visit-expiry.fixture.invalid", turn = "turn-expiry.fixture.invalid", hold = "hold-expiry.fixture.invalid";
  const future = "future-turn.fixture.invalid";
  const removed = spyOn(Map.prototype, "delete");
  try {
    await checks.paced(`https://${visit}/`);
    pacing.turnAt(turn, 3_000);
    pacing.turnAt(future, 3_000, now + 2_000_000);
    const first = pacing.hold(hold, undefined, undefined, 5_000);
    jest.advanceTimersByTime(first.resetAt - now + 1);
    const second = pacing.hold(hold, undefined, undefined, 5_000);
    expect(second.resetAt - Date.now()).toBe(10_000);
    jest.advanceTimersByTime(second.resetAt - Date.now() + 15 * 60_000);
    expect(removed.mock.calls.flat().filter((key) => typeof key === "string" && [visit, turn, hold, future].includes(key))).toEqual([turn, visit, hold]);
    expect(pacing.nextTurn(future)).toBe(now + 2_003_000);
    expect(await checks.paced(`https://${visit}/`)).not.toHaveProperty("gap");
    const unseen = `https://never-seen-${visit}/`;
    learnCheck(unseen, () => ({ kind: "other", where: "block", signal: "fixture", last: "2026-11-17", blockedGapMs: 2500 }));
    expect(await checks.paced(unseen)).not.toHaveProperty("gap");
    expect(pacing.hold(hold, undefined, undefined, 5_000).resetAt - Date.now()).toBe(5_000);
  } finally {
    removed.mockRestore();
  }
});

test.each(["closed", "renumbered"])("a later block cannot use pacing evidence from a %s tab ID", async (ended) => {
  jest.useFakeTimers();
  const url = `https://${ended}-visit.fixture.invalid/`;
  const { id } = await waited(callTool("open", { url, background: true, new: true })) as { id: number };
  await waited(settledVisit(id, url, 2500, true));
  if (ended === "closed") await callTool("close", { tab: id });
  else bridge.handleMessage(JSON.stringify({ op: "tab", kind: "replaced", from: id, to: id + 10_000 }));
  seenLater(id, url, { challenge: { kind: "other", where: "block" }, signal: "synthetic block" });
  expect(checkLearned(url)).toMatchObject({ where: "block" });
  expect(checkLearned(url)?.blockedGapMs).toBeUndefined();
});

test("a later block in a user-owned tab does not reuse its earlier pacing gap", async () => {
  jest.useFakeTimers();
  const tab = 971_001;
  const url = "https://unowned-visit.fixture.invalid/";
  tabs.set(tab, { id: tab, url, title: "User page", windowId: 719 });
  try {
    await paced(url);
    jest.advanceTimersByTime(2500);
    await waited(callTool("goto", { tab, url: `${url}loaded` }));
    seenLater(tab, `${url}loaded`, { challenge: { kind: "other", where: "block" }, signal: "synthetic block" });
    expect(checkLearned(url)).toMatchObject({ where: "block" });
    expect(checkLearned(url)?.blockedGapMs).toBeUndefined();
  } finally {
    tabs.delete(tab);
  }
});

test("an unreadable fresh visit does not clear a proven wall", async () => {
  const url = "https://unreadable-visit.fixture.invalid/";
  met(url, { kind: "other", where: "block" });
  expect(remembered(url)).toBeDefined();
  const { id } = await callTool("open", { url, background: true, new: true }) as { id: number };
  try {
    expect(remembered(url)).toBeDefined();
  } finally {
    await callTool("close", { tab: id });
    met(url, null);
  }
});

// The first visit too soon after the last is turned away and learned
// (checks.ts): every visit after it, as soon after as it is asked for, is
// held until the site lets it through.
test("a site that turns away visits too close together has its next visits spaced out", async () => {
  jest.useFakeTimers();
  const visit = async () => {
    const [page] = await waited(map({ urls: [GATE] }));
    jest.advanceTimersByTime(2000);
    return page.ok ? "page" : (page.challenge?.where ?? "failed");
  };
  const seen = [];
  for (let i = 0; i < 5; i++) seen.push(await visit());
  expect(seen).toEqual(["page", "block", "page", "page", "page"]);
});

// A visit whose turn is more than 30 s away fails at once, naming when its
// turn comes, and takes no turn: before, six pages of a map asked for at
// once held turns two minutes ahead, past the map's own time, and loaded
// after it had answered.
test("pages of a paced site asked for at once are spaced out, and one whose turn is too far off fails at once and never loads", async () => {
  jest.useFakeTimers();
  await waited(map({ urls: [BUSY] }));
  jest.advanceTimersByTime(2000);
  const [blocked] = await waited(map({ urls: [BUSY] }));
  expect(blocked.ok).toBe(false);
  const from = loaded.length;
  const pages = await waited(map({ urls: [`${BUSY}a`, `${BUSY}b`], concurrency: 2 }));
  expect(pages.map((p) => p.ok)).toEqual([true, false]);
  expect(pages[1].error).toMatch(/next turn is in \d+ s/);
  jest.advanceTimersByTime(120_000);
  await settled();
  expect(loaded.slice(from).map(([url]) => url)).toEqual([`${BUSY}a`]);
});

// One block a minute or more after the visit before is no pacing: the
// site's next visit loads at once, and meets its block again.
test("a site that turns away visits however far apart they are is loaded again at once, not spaced out", async () => {
  jest.useFakeTimers();
  await waited(map({ urls: [BANNED], fresh: true }));
  jest.advanceTimersByTime(70_000);
  await waited(map({ urls: [BANNED], fresh: true }));
  // past the 10 minutes a wall is kept
  jest.advanceTimersByTime(11 * 60_000);
  await waited(map({ urls: [BANNED] }));
  const before = loaded.length;
  const [page] = await waited(map({ urls: [BANNED] }));
  expect(page.challenge).toMatchObject({ where: "block" });
  expect(loaded.length).toBe(before + 1);
});

// One block a vendor's firewall served soon after a visit before is a ban,
// not pacing: the site stays a wall, as before it learned anything.
test("a Cloudflare block soon after the visit before is a wall, not a site to space out", async () => {
  jest.useFakeTimers();
  await waited(map({ urls: [WAF] }));
  jest.advanceTimersByTime(2000);
  const [blocked] = await waited(map({ urls: [WAF] }));
  expect(blocked.challenge).toMatchObject({ kind: "cloudflare", where: "block" });
  jest.advanceTimersByTime(2000);
  const before = loaded.length;
  const [page] = await waited(map({ urls: [WAF] }));
  expect(page.challenge).toMatchObject({ kind: "cloudflare", where: "block" });
  expect(loaded.length).toBe(before + 1);
});

test("a tab that will not close is reported on its page, and every page still answers", async () => {
  stuck = "https://shop.example/b";
  try {
    const pages = await map({ urls: ["https://shop.example/a", stuck, "https://shop.example/c"] });
    expect(pages.map((p) => p.ok)).toEqual([true, true, true]);
    expect(pages[1].closeError).toContain("kept Safari from closing it");
  } finally {
    // Let it close now, so the harness no longer counts it among its tabs
    // when a later test file reads them.
    const left = [...tabs.values()].filter((t) => t.url === stuck);
    stuck = undefined;
    for (const t of left) await callTool("close", { tab: t.id });
  }
});

// Pages of one site that finish in the same millisecond are named alike.
test("with save, each page's whole output goes to a file of its own in the folder", async () => {
  const dir = mkdtempSync(join(tmpdir(), "map-"));
  setSystemTime(new Date());
  try {
    const saved = (await map({ urls: ["https://shop.example/a", "https://shop.example/b"], save: dir })).map(savedPath);
    expect(saved.every((path) => path.startsWith(`${dir}/`))).toBe(true);
    expect(saved.map((path) => readFileSync(path, "utf8"))).toEqual(["text of https://shop.example/a", "text of https://shop.example/b"]);
  } finally {
    setSystemTime();
  }
});

test("map reads every page it is given, past the 20 it once took", async () => {
  expect((await map({ urls: urls(21) })).every((p) => p.ok)).toBe(true);
});

// A page its script draws after it loads reads empty at first: on 01a0e50b
// a map of a dealer's page read no phone numbers until the agent put a
// 2.5 s sleep inside its expression.
test("with wait, each page is read once it shows what wait asks for; one that never does is reported, not read", async () => {
  asked.length = 0;
  const pages = await map({ urls: ["https://shop.example/a", LOST], wait: { text: "Price" }, concurrency: 1 });
  expect(asked).toEqual(["wait https://shop.example/a for Price", "read https://shop.example/a", `wait ${LOST} for Price`]);
  expect(pages[0]).toMatchObject({ ok: true, value: { text: "text of https://shop.example/a" } });
  expect(pages[1]).toMatchObject({ ok: false, error: `it did not show what wait asked for; the tab is at ${LOST} ("Page Not Found")` });
});

test("map reports a confirmed sign-in redirect without waiting for content behind it", async () => {
  asked.length = 0;
  const [page] = await map({ urls: [SIGNED_OUT], wait: { text: "Price", ms: 10_000 } });
  expect(page).toMatchObject({ ok: false, error: `redirected to sign-in at ${SSO} ("Sign In"), so it shows no what wait asked for`, failure: { code: "blocked" }, pageState: { kind: "login_wall" } });
  expect(asked).not.toContain(`wait ${SSO} for Price`);
});

test("a bot block appearing during a map wait ends it before the content deadline", async () => {
  jest.useFakeTimers();
  const start = Date.now();
  try {
    const [page] = await waited(map({ urls: [LATE_WALL], wait: { text: "Price", ms: 10_000 } }));
    expect(Date.now() - start).toBeLessThan(4_000);
    expect(page).toMatchObject({ ok: false, challenge: { kind: "cloudflare", where: "block" }, failure: { code: "blocked" } });
  } finally {
    for (const release of lateWallWaits.values()) release();
    lateWallWaits.clear();
  }
});

test("with wait, a page sent to a docs page about sign-on is a redirected miss, not a sign-in", async () => {
  const [page] = await map({ urls: [MOVED_DOCS], wait: { text: "Price" } });
  expect(page).toMatchObject({ ok: false, error: `it did not show what wait asked for; it was redirected: the tab is at ${SSO_DOCS} ("Configure single sign-on | ServiceNow")`, failure: { code: "not_content" } });
});

test("map waits for and reads a public article reached through a sign-on-looking redirect", async () => {
  const [page] = await map({ urls: [MOVED_DOCS], wait: { text: "Configure single sign-on" } });
  expect(page).toMatchObject({ ok: true, finalUrl: SSO_DOCS, value: { text: `text of ${SSO_DOCS}` } });
});

test("a map waiting for a sign-in article does not reread it on every check", async () => {
  jest.useFakeTimers();
  const before = readUrls.length;
  const [page] = await waited(map({ urls: [MOVED_DOCS], wait: { text: "Later article section" } }));
  expect(page).toMatchObject({ ok: true, finalUrl: SSO_DOCS, value: { text: `text of ${SSO_DOCS}` } });
  expect(readUrls.slice(before)).toHaveLength(3);
});

// The barred tab here also fails to close, which the page still tells.
test("a page Safari bars the extension from is read once more in a new tab, and says so", async () => {
  const before = opened.length;
  const answer = await mapPages({ urls: [BARRED_ONCE] }, callTool);
  expect(answer.pages[0]).toMatchObject({ ok: true, value: { text: `text of ${BARRED_ONCE}` }, reopened: true, closeError: "a sheet on the tab kept Safari from closing it" });
  expect(opened.length - before).toBe(2);
  expect(formatResult(answer)).toContain("read in a new tab after Safari barred the first");
});

// On 10-16, with Safari taking 4 to 13 s a call after a deploy, a wait for
// words a page showed all along answered that it never showed them.
test("with wait, a page that gives the wait no answer in time is not read, is not said to lack what wait asked for, and is waited on once more", async () => {
  asked.length = 0;
  const { pages, urls: left } = await mapPages({ urls: [SILENT], wait: { text: "Price", ms: 100 } }, callTool);
  for (const release of unanswered.splice(0)) release();
  expect(asked).toEqual([`wait ${SILENT} for Price`, `wait ${SILENT} for Price`]);
  expect(pages[0]).toMatchObject({ ok: false, error: expect.stringContaining("no answer in time") });
  expect(pages[0]).not.toMatchObject({ error: expect.stringContaining("did not show") });
  expect(left).toEqual([SILENT]);
});

test("map refuses a wait that asks for nothing before opening any page", async () => {
  const before = opened.length;
  await expect(map({ urls: urls(2), wait: {} })).rejects.toThrow(WAIT_NEEDS);
  await expect(map({ urls: urls(2), wait: "Price" })).rejects.toThrow("wait must be an object");
  expect(opened.length).toBe(before);
});

// A tab opened on text that is no address (01a0f14c passed its JSON args as
// the address) stayed blank: open answered as if it worked.
test("an address the browser cannot show fails in its place before a tab opens for it", async () => {
  const before = opened.length;
  const pages = await map({ urls: ['{"url":"https://shop.example/a"}', "https://shop.example/a"] });
  expect(pages.map((p) => p.ok)).toEqual([false, true]);
  expect(opened.length - before).toBe(1);
});

// omp's MCP client ends a call at 60 s: on 09-30 a map of six pages whose
// reads took 31.5 s each, three at once, lost all six there (01a0f031).
test("a map whose pages run long answers within 60 s with the pages it read, names the rest unfinished and gives their addresses to map next, and begins no more", async () => {
  jest.useFakeTimers();
  const before = opened.length;
  const from = loaded.length;
  const slow = Array.from({ length: 9 }, (_, i) => `${SLOW}${i}`);
  const began = performance.now();
  const { pages, urls: left } = await waited(mapPages({ urls: slow, concurrency: 3 }, callTool));
  expect(performance.now() - began).toBeLessThan(60_000);
  expect(pages.map((p) => [p.url, p.ok])).toEqual(slow.map((url, i) => [url, i < 3]));
  expect(pages.slice(3).map((p) => (p.ok ? "read" : p.error))).toEqual(Array(6).fill(expect.stringMatching(/unfinished.*again/)));
  expect(left).toEqual(slow.slice(3));
  const text = formatResult({ pages, urls: left });
  expect(text).toStartWith(`9 pages: 3 read, 0 failed, 6 not read\nmap them next (past max, no answer in time, or past map's 50 s): ${JSON.stringify({ urls: slow.slice(3) })}\n`);
  // The three still being read go on in the tabs the first three were read
  // in, each closing its tab as it ends; the three not begun never load.
  for (let i = 0; i < 40; i++) {
    await settled();
    jest.advanceTimersByTime(500);
  }
  expect(loaded.slice(from)).toHaveLength(6);
  const mine = opened.slice(before);
  expect(mine.length).toBe(3);
  expect(closed.filter((t) => mine.includes(t)).sort()).toEqual(mine.sort());
});

test("map does not dispatch an action if navigation answers after the deadline", async () => {
  jest.useFakeTimers();
  const url = "https://fixture.example/slow-load", open = Promise.withResolvers<object>(), closed = Promise.withResolvers<void>();
  const actions: string[] = [];
  const run = mapPages({ urls: [url], what: "eval", expression: "activate()" }, async (tool) => {
    if (tool === "open") return open.promise;
    if (tool === "close") { closed.resolve(); return { ok: true }; }
    actions.push(tool);
    return { result: true, source: { url } };
  });
  jest.advanceTimersByTime(50_000);
  await settled();
  open.resolve({ id: 1, url });
  const answer = await run;
  await closed.promise;
  expect(actions).toEqual([]);
  expect(answer).toMatchObject({ urls: [url], pages: [{ ok: false, failure: { effect: "none" } }] });
});

test.each([false, true])("paged map reports page two but offers it again only if the action was not dispatched (dispatched: %s)", async (sent) => {
  jest.useFakeTimers();
  const first = "https://fixture.example/one", next = "https://fixture.example/two";
  const pending = Promise.withResolvers<object>(), entered = Promise.withResolvers<void>(), closed = Promise.withResolvers<void>();
  let url = first;
  const answer = pagedPages({ urls: [first], pages: 2, what: "eval", expression: "activate()" }, async (tool, args) => {
    if (tool === "open") return { id: 1, url };
    if (tool === "close") { closed.resolve(); return { ok: true }; }
    if (tool === "goto") {
      url = String(args.url);
      if (!sent) { entered.resolve(); return pending.promise; }
      return { id: 1, url };
    }
    if (args.read) return { result: { next } };
    if (url === first) return { result: "first", source: { url } };
    entered.resolve();
    return pending.promise;
  });
  await entered.promise;
  jest.advanceTimersByTime(50_000);
  const page = await waited(answer);
  pending.resolve({ id: 1, url: next, result: "second", source: { url: next } });
  await closed.promise;
  expect(page.pages).toMatchObject([{ url: first, ok: true }, { url: next, ok: false, failure: { effect: sent ? "possibly_effected" : "none" } }]);
  expect(page.next).toEqual(sent ? undefined : [next]);
});

// A feed that grows as it scrolls links no next page: pages reads its top
// and must not leave that looking like the whole of it.
test("a paged map whose first page links no next page says a feed is read with scroll", async () => {
  const url = "https://fixture.example/feed";
  const answer = await pagedPages({ urls: [url], pages: 5, what: "eval", expression: "1", read: true }, async (tool, args) => {
    if (tool === "open") return { id: 1, url };
    if (tool === "close") return { ok: true };
    return { result: typeof args.expression === "string" && args.expression === "1" ? "top" : {}, source: { url } };
  });
  expect(answer.pages).toMatchObject([{ url, ok: true }]);
  expect(answer.note).toContain("page 1 links no next page: if it is a feed that loads more as it scrolls, read it with scroll: true");
});

// A page the answer names unfinished ends after it: with save, its read
// must leave no file that no answer names. Files are written on the real
// clock, so the fake one waits while pages 0-2's are; pages 3-5 then begin,
// to be read after the answer.
test("with save, a map past its time writes a file for each page it answers with, and none for the rest", async () => {
  jest.useFakeTimers();
  const dir = mkdtempSync(join(tmpdir(), "map-"));
  const before = opened.length;
  const from = loaded.length;
  let pages: Page[] = [];
  void map({ urls: Array.from({ length: 6 }, (_, i) => `${SLOW}${i}`), concurrency: 3, save: dir }).then((p) => {
    pages = p;
  });
  const tick = async (ms: number) => {
    for (let t = 0; t < ms; t += 500) {
      await settled();
      jest.advanceTimersByTime(500);
    }
  };
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 10_000 && !done(); i++) await settled();
  };
  await tick(33_000);
  await until(() => loaded.length - from === 6);
  await tick(33_000);
  await until(() => opened.slice(before).every((t) => closed.includes(t)));
  // A file begun after that lands on the real clock.
  jest.useRealTimers();
  await Bun.sleep(100);
  const saved = pages.map(savedPath);
  expect(saved.map((path) => path !== "")).toEqual([true, true, true, false, false, false]);
  expect(readdirSync(dir).filter((name) => name !== "index.manifest").map((name) => join(dir, name)).sort()).toEqual(saved.slice(0, 3).sort());
});

// In the two weeks of logs before 10-19 an agent copied a map's addresses
// out of the answer before into its next map 165 times, 153 of them a
// listing's: a search, then its results, took two calls.
test("map with follow reads a listing and the pages it links to in one call: matching links to its own site, each once, up to max", async () => {
  readUrls.length = 0;
  const items = ["https://shop.example/item/1", "https://shop.example/item/2", "https://www.shop.example/item/3"];
  const { pages } = (await callTool("map", { urls: [LISTING], follow: { match: "/\\/item\\/\\d+$/" } }, false)) as { pages: Listing[] };
  expect(pages).toMatchObject([{ url: LISTING, ok: true, items: items.map((url) => ({ url, ok: true, value: { text: `text of ${url}` } })) }]);
  expect(pages[0]).not.toHaveProperty("unread");
  expect(readUrls.toSorted()).toEqual([LISTING, ...items].toSorted());
  expect(formatResult({ pages })).toContain(`### ${items[2]} (`);
  readUrls.length = 0;
  const capped = (await followPages({ urls: [LISTING], follow: { match: "/\\/item\\//", max: 2 } }, callTool)).pages;
  expect(capped).toMatchObject([{ ok: true, items: items.slice(0, 2).map((url) => ({ url })), unread: 1 }]);
  expect(readUrls).toHaveLength(3);
});

test("follow's selector is waited for on each listing, and a listing that never shows it fails saying so and leads to no reads", async () => {
  asked.length = 0;
  const [found, lost] = (await followPages({ urls: [LISTING, LOST], follow: { match: "a.item" }, concurrency: 1 }, callTool)).pages;
  const links = ["https://shop.example/item/1", "https://shop.example/help", "https://shop.example/item/2", "https://www.shop.example/item/3"];
  expect(asked).toEqual([`wait ${LISTING} for a.item`, `read ${LISTING}`, `wait ${LOST} for a.item`, ...links.map((url) => `read ${url}`)]);
  expect(found).toMatchObject({ ok: true, items: links.map((url) => ({ url, ok: true })) });
  expect(lost).toMatchObject({
    url: LOST,
    title: "Page Not Found",
    ms: expect.any(Number),
    ok: false,
    error: expect.stringContaining("a.item"),
    failure: { ok: false, code: "not_content", effect: "none", retryable: false, message: expect.stringContaining("a.item") },
  });
  expect(lost).not.toHaveProperty("items");
});

test("map refuses a follow it cannot use before opening a page, and a listing with no matching link fails saying so", async () => {
  const before = opened.length;
  await expect(followPages({ urls: [LISTING], follow: "a.item" }, callTool)).rejects.toThrow('follow must be {"match"');
  await expect(followPages({ urls: [LISTING], follow: { match: "/(/" } }, callTool)).rejects.toThrow("is not a regex");
  await expect(followPages({ urls: [LISTING], follow: { match: "a.item", max: 0 } }, callTool)).rejects.toThrow('"max": how many links to read, 1 or more');
  expect(opened.length).toBe(before);
  const [none] = (await followPages({ urls: ["https://shop.example/a"], follow: { match: "/\\/item\\//" } }, callTool)).pages;
  expect(none).toMatchObject({ ok: false, error: "no link on it to its own site matched /\\/item\\//" });
  expect(opened.length - before).toBe(1);
});

// On 10-29 a category of 1,019 members over 6 pages read 20, and nothing
// told of its other 5 (completeness).
test("with follow, a listing's next page is read while max wants more links, and the one max leaves unread is named for the next map", async () => {
  const items = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `https://shop.example/p/${from + i}`);
  const all = await followPages({ urls: [`${PAGED}1`], follow: { match: "/\\/p\\//", max: 7 } }, callTool);
  expect(all.pages).toMatchObject([{ url: `${PAGED}1`, ok: true, items: items(1, 7).map((url) => ({ url, ok: true })), unread: 2 }]);
  expect(all.pages[0]).not.toHaveProperty("next");
  expect(all.urls).toEqual(items(8, 9));
  const first = await followPages({ urls: [`${PAGED}1`], follow: { match: "/\\/p\\//", max: 3 } }, callTool);
  expect(first.pages).toMatchObject([{ ok: true, items: items(1, 3).map((url) => ({ url })), next: `${PAGED}2` }]);
  expect(first.urls).toBeUndefined();
  expect(formatResult(first)).toContain(`map {"urls":["${PAGED}2"]} with the same follow`);
});

// On 10-23 saved maps counted three pages not found, three raw 404s, and
// an API's rate limit as read (K4).
test("a page that reads as an error page, or answers an HTTP error, fails, saved or not, with its read beside the error", async () => {
  const answer = await mapPages({ urls: [MISSING, "https://shop.example/a"] }, callTool);
  expect(answer.pages[0]).toMatchObject({ url: MISSING, ok: false, error: expect.stringContaining('an error page, "Page Not Found", not the page asked for'), value: { text: expect.stringContaining("has moved") } });
  expect(formatResult(answer)).toStartWith("2 pages: 1 read, 1 failed\n");
  const [fetched] = await map({ urls: [MISSING], what: "fetch" });
  expect(fetched).toMatchObject({ ok: false, error: expect.stringContaining("an error page (HTTP 404)"), failure: { code: "not_content" } });
  const [saved] = await map({ urls: [MISSING], save: mkdtempSync(join(tmpdir(), "map-")) });
  expect(saved).toMatchObject({ ok: false, value: { pageState: { kind: "error" } } });
  expect(readFileSync(savedPath(saved), "utf8")).toContain("has moved");
});

test("map rejects a file-shaped save path unless it is already a folder", async () => {
  const dir = mkdtempSync(join(tmpdir(), "map-"));
  const url = "https://shop.example/a";
  try {
    const openedBefore = opened.length;
    for (const ext of ["md", "json", "txt", "html", "csv", "tsv"]) {
      await expect(mapPages({ urls: [url], save: join(dir, `pages.${ext}`) }, callTool)).rejects.toThrow("existing directory");
    }
    expect(opened.length).toBe(openedBefore);
    const dotted = join(dir, "existing.json");
    mkdirSync(dotted);
    expect((await mapPages({ urls: [url], save: dotted }, callTool)).pages[0].ok).toBe(true);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

// In the October hunts an agent read a folder's files to learn which of
// its pages had failed, and keyed its retries on the addresses inside
// eBay's, as its files held only the expression's value (AkylHunts AH5).
test("with save to a folder, map keeps a manifest outside the page glob and an eval's file holds the page it came from", async () => {
  const dir = mkdtempSync(join(tmpdir(), "map-"));
  const answer = await mapPages({ urls: [GONE, "https://shop.example/a"], what: "eval", expression: "cards()", save: dir }, callTool);
  const [gone, read] = answer.pages as Page[];
  expect(answer.index).toBe(join(dir, "index.manifest"));
  expect(JSON.parse(readFileSync(join(dir, "index.manifest"), "utf8"))).toEqual([
    { url: GONE, title: "Page", ok: false, ms: expect.any(Number), error: gone.ok ? "" : gone.error },
    { url: "https://shop.example/a", title: "Page", ok: true, ms: expect.any(Number), saved: savedPath(read) },
  ]);
  expect(JSON.parse(readFileSync(savedPath(read), "utf8"))).toEqual({ url: "https://shop.example/a", title: "Page", ok: true, ms: read.ms, value: { cards: 2 } });
  await mapPages({ urls: [GONE], what: "eval", expression: "cards()", save: dir }, callTool);
  expect(JSON.parse(readFileSync(join(dir, "index.manifest"), "utf8")).map((e: { url: string }) => e.url)).toEqual(["https://shop.example/a", GONE]);

  expect([...new Bun.Glob("*.json").scanSync(dir)]).toEqual([basename(savedPath(read))]);
});

test("map saves the same masked read text as a direct saved read", async () => {
  const folder = mkdtempSync(join(tmpdir(), "map-save-private-"));
  const url = "https://shop.example/private-read-fixture";
  try {
    const got = await mapPages({ urls: [url], save: folder }, (tool, args) => {
      if (tool === "extract") return Promise.resolve({ url, title: "Fixture", text: "Password: Inert!Fixture581" });
      return callTool(tool, args);
    });
    expect(readFileSync(savedPath(got.pages[0] as Page), "utf8")).toBe("Password: [REDACTED:password]");
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

// A manifest map did not write is the user's: on review one holding
// [{"name":"first"},{"name":"second"}] lost its first entry to a map that
// saved beside it.
test.each([
  ['[{"name":"first"},{"name":"second"}]'],
  ['[{"url":"https://shop.example/a","title":"A"}]'],
  ['[{"url":"https://shop.example/a","ok":true,"ms":1,"notes":"mine"}]'],
  ["[]"],
])("map leaves a manifest it did not write as it is, and says so: %s", async (theirs) => {
  const dir = mkdtempSync(join(tmpdir(), "map-"));
  writeFileSync(join(dir, "index.manifest"), theirs);
  const answer = await mapPages({ urls: ["https://shop.example/a"], save: dir }, callTool);
  expect({ index: answer.index, note: answer.note, file: readFileSync(join(dir, "index.manifest"), "utf8") }).toEqual({
    index: undefined,
    note: `no index.manifest: ${join(dir, "index.manifest")} is not a map's index, so it was left as it is`,
    file: theirs,
  });
});

// A session's agents, as omp names them (omp/index.ts): its lead [session,
// agent], and each helper [a session of its own, agent, the lead's session].
const taskIn = (session: string, agent: string) => JSON.stringify(agent === "Lead" ? [session, agent] : [`${session}/${agent}`, agent, session]);
const as = (agent: string, args: Record<string, unknown>, pid = process.pid, session = "s1") => runAs(pid, () => waited(mapPages(args, callTool)), taskIn(session, agent));

// On 10-23 a kernel research task's 1526 loads covered 1016 addresses, and
// 297 of them read a page another of its agents had read (K9).
test("a page this task read in the last 10 minutes is answered from that read, saying whose; fresh, another task, or 10 minutes on loads it again", async () => {
  jest.useFakeTimers();
  const page = "https://shop.example/kept";
  readUrls.length = 0;
  await as("Lead", { urls: [page] });
  const again = await as("Helper", { urls: [page, "https://shop.example/new"] });
  expect(again.pages[0]).toMatchObject({ ok: true, ms: 0, from: expect.stringMatching(/^from Lead's read \d+ s ago$/), value: { text: `text of ${page}` } });
  expect(formatResult(again)).toStartWith("2 pages: 2 read, 0 failed; 1 from this task's reads of the last 10 minutes (fresh: true reads them again)\n");
  expect(readUrls).toEqual([page, "https://shop.example/new"]);
  await as("Helper", { urls: [page], fresh: true });
  await as("Other", { urls: [page] }, process.ppid);
  expect(readUrls).toEqual([page, "https://shop.example/new", page, page]);
  setSystemTime(new Date(Date.now() + 11 * 60_000));
  try {
    await as("Helper", { urls: [page] });
  } finally {
    setSystemTime();
  }
  expect(readUrls).toHaveLength(5);
});

// A check another agent of the task met is the agent's to solve in a tab, so map loads the site again and reports it.
test("a site that showed this task a bot check is loaded again, its check reported", async () => {
  jest.useFakeTimers();
  await as("SacCake", { urls: [WALLED] });
  const before = opened.length;
  const [page] = (await as("Lead", { urls: [WALLED] })).pages;
  expect(page).toMatchObject({ ok: false, challenge: { kind: "cloudflare", where: "page" } });
  expect(opened.length).toBe(before + 1);
});

// omp can move a process to another session (/new, /resume) within the 10
// minutes; on review a page one session read, and a site that showed it a
// check, reached the next.
test("a page or a site one session read or met is loaded again for another session of the same process", async () => {
  jest.useFakeTimers();
  const page = "https://shop.example/session";
  readUrls.length = 0;
  await as("Lead", { urls: [page] }, process.pid, "s2");
  await as("Lead", { urls: [page] }, process.pid, "s3");
  expect(readUrls).toEqual([page, page]);
  await as("Helper", { urls: [WALLED] }, process.pid, "s2");
  const before = opened.length;
  await as("Lead", { urls: [WALLED] }, process.pid, "s3");
  expect(opened.length).toBe(before + 1);
});

// On 10-22 a map of four Google searches met four reCAPTCHA pages (K12).
test("map loads a search engine's results pages one at a time, 3 s apart, and its other pages without waiting", async () => {
  jest.useFakeTimers();
  const from = loaded.length;
  const searches = ["a", "b", "c"].map((q) => `${SEARCH}${q}`);
  await waited(map({ urls: [...searches, "https://shop.example/c"] }));
  const at = new Map(loaded.slice(from));
  const when = (url: string) => at.get(url) ?? Number.NaN;
  expect(when(searches[1]) - when(searches[0])).toBeGreaterThanOrEqual(3000);
  expect(when(searches[2]) - when(searches[1])).toBeGreaterThanOrEqual(3000);
  expect(when("https://shop.example/c") - when(searches[0])).toBeLessThan(3000);
});

test("a map's searches after one that met a bot check are still loaded", async () => {
  jest.useFakeTimers();
  const from = loaded.length;
  const searches = [CAPTCHA, `${SEARCH}d`, `${SEARCH}e`];
  const { pages } = await as("Lead", { urls: searches });
  expect(pages.map((p) => [p.ok, "challenge" in p ? p.challenge?.kind : undefined])).toEqual([[false, "recaptcha"], [true, undefined], [true, undefined]]);
  expect(loaded.slice(from).map(([url]) => url)).toEqual(searches);
});

// osha.gov's check showed 34 times in 27 sessions, 25 of them one lead's
// helpers on 10-28, and Google's reCAPTCHA 21 times in 13 (SafariFriction).
test("a site whose check stays loads for another task, whose open notes the check and says to solve it in the tab", async () => {
  jest.useFakeTimers();
  await as("Lead", { urls: [CAPTCHA] }, process.pid, "s4");
  const search = `${SEARCH}f`;
  const opened = await runAs(process.ppid, () => callTool("open", { url: search, background: true }, true), taskIn("s5", "Other"));
  expect(opened).toMatchObject({ note: expect.stringMatching(/^google\.com showed this browser a recaptcha bot check \d+ s ago; if it stands, solve it in the tab with real_input/) });
  const [page] = (await as("Other", { urls: [search] }, process.ppid)).pages;
  expect(page).toMatchObject({ ok: true });
});

// In a shopping task on 10-22 three maps with follow waited for a
// listing's heading on every page they followed, and each ran out its 50 s
// (SR-1).
test("with follow, wait holds each page followed, a note says so when none of them showed it, and the links past max come back as urls", async () => {
  const answer = await followPages({ urls: [LISTING], follow: { match: "/\\/item\\//", max: 2 }, wait: { text: ABSENT } }, callTool);
  expect(answer.pages).toMatchObject([{ url: LISTING, ok: true, items: [{ ok: false }, { ok: false }], unread: 1 }]);
  expect(answer.note).toStartWith("wait holds each page followed, not the listing");
  expect(answer.urls).toEqual(["https://www.shop.example/item/3"]);
  expect(formatResult(answer)).toContain(`map them next (past max, no answer in time, or past map's 50 s): {"urls":["https://www.shop.example/item/3"]}`);
});

// On 10-23 seven map answers were cut at a reply's 30,000 characters, and
// three of their pages did not show at all (K6).
test("a map answer past a reply's length lists every page first, and gives each a share: a short page whole, a long one cut saying where", async () => {
  const long = `text ${"x".repeat(40_000)}`;
  const pages: Page[] = [
    { url: "https://shop.example/1", ok: true, ms: 5, value: long },
    { url: "https://shop.example/2", ok: true, ms: 5, value: "short" },
    { url: GONE, ok: false, ms: 5, error: "no tab" },
    { url: "https://shop.example/3", ok: true, ms: 5, value: long },
  ];
  const text = formatResult({ pages }, 30_000);
  expect(text.length).toBeLessThanOrEqual(30_000);
  expect(text).toContain(["- https://shop.example/1: read, 40005 characters", "- https://shop.example/2: read, 5 characters", `- ${GONE}: failed: no tab`, "- https://shop.example/3: read, 40005 characters"].join("\n"));
  expect(text).toContain("## https://shop.example/2 (5 ms)\nshort\n\n");
  expect(text.match(/\n…cut at \d+ of 40005 characters/g)).toHaveLength(2);
  expect(text).toContain("## https://shop.example/3 (5 ms)\ntext xxx");
});

// On 10-29 a map's list of pages gave a 237,685-byte page as about 20,000
// characters: the part its read kept, not the page.
test("a map answer past a reply's length gives a page cut at its limit its whole length and the file that holds it", () => {
  const pages: Page[] = [1, 2].map((n) => ({ url: `https://shop.example/${n}`, ok: true, ms: 5, value: { url: `https://shop.example/${n}`, title: "Item", text: `text ${"x".repeat(19_995)}`, truncated: true, total: 237_685, saved: `/saved/item-${n}.txt` } }));
  const text = formatResult({ pages }, 30_000);
  expect(text).toContain("- https://shop.example/1: read, 237685 characters, saved in /saved/item-1.txt\n- https://shop.example/2: read, 237685 characters, saved in /saved/item-2.txt");
  expect(text.match(/\n…cut at \d+ of 237685 characters/g)).toHaveLength(2);
});

test("a file its site refuses the extension's own fetch of comes through a page of that site, and the next one through the same tab", async () => {
  const out = mkdtempSync(join(tmpdir(), "refused-"));
  const fetch = (name: string) => runAs(process.pid, () => callTool("download", { url: REFUSED, out: join(out, name) }, true), taskIn("s6", "Lead"));
  const before = opened.length;
  const first = (await fetch("a.csv")) as { path: string; note?: string };
  expect(readFileSync(first.path, "utf8")).toBe(PRICES);
  expect(first.note).toMatch(/^the site refused the extension's own fetch, so the file came through your tab \d+ on refusing\.example, opened for it/);
  expect(opened.length).toBe(before + 1);
  const second = (await fetch("b.csv")) as { path: string; note?: string };
  expect(readFileSync(second.path, "utf8")).toBe(PRICES);
  expect(opened.length).toBe(before + 1);
});

test("a file refused to the extension and to the tab showing it comes through a new tab on its site, leaving that tab as it was", async () => {
  const out = mkdtempSync(join(tmpdir(), "refused-"));
  const lead = taskIn("s7", "Lead");
  const shown = (await runAs(process.pid, () => callTool("open", { url: REFUSED, background: true }, true), lead)) as { id: number };
  const got = (await runAs(process.pid, () => callTool("download", { tab: shown.id, out: join(out, "a.csv") }, true), lead)) as { path: string; note?: string };
  expect(readFileSync(got.path, "utf8")).toBe(PRICES);
  expect(got.note).toMatch(/came through your tab \d+ on refusing\.example, opened for it/);
  expect(got.note).not.toContain(`your tab ${shown.id} `);
  expect(tabs.get(shown.id)?.url).toBe(REFUSED);
});

test("a file its site refuses to a page of the site too fails saying so, and the tab opened for it closes", async () => {
  const fetching = runAs(process.pid, () => callTool("download", { url: LOCKED, out: join(mkdtempSync(join(tmpdir(), "refused-")), "a.csv") }, true), taskIn("s8", "Lead"));
  await expect(fetching).rejects.toThrow("download failed: HTTP 403, and the site refused it to a page of locked.example opened for it too");
  expect(closed).toContain(opened.at(-1));
});

// On 11-15 a map answered "3 read" for a sign-in page among its three
// (LOCK#1865), and on 11-11 one counted Slack's interstitial as read
// (LOCK#563).
test("a map counts the pages that read as no content apart from those it read", async () => {
  const answer = await mapPages({ urls: [SIGNIN, LAUNCHING, "https://shop.example/counted"] }, callTool);
  expect(formatResult(answer)).toStartWith("3 pages: 1 read, 2 not content (sign-in 1, loading 1), 0 failed\n");
  expect(formatResult(answer, 400)).toContain(`- ${SIGNIN}: sign-in page, `);
});

// On 11-13 UKG's firewall answered five evals of a map with "You’ve been
// rate limited", each counted as read (LOCK#1363, #1401).
test("an eval's page is judged by its title and address: a rate limit fails, a sign-in page is not counted as read", async () => {
  const answer = await mapPages({ urls: [RATED, SIGNIN, REFERENCE], what: "eval", expression: "cards()" }, callTool);
  const text = formatResult(answer);
  expect(text).toStartWith("3 pages: 1 read, 1 not content (sign-in 1), 1 failed\n");
  expect(text).toContain(" ms; sign-in page: sign in with passwords fill");
  expect(answer.pages).toMatchObject([
    { ok: false, error: expect.stringContaining("the site rate-limited this browser"), value: { result: { cards: 2 } } },
    { ok: true, pageState: { kind: "login_wall" }, value: { result: { cards: 2 } } },
    { ok: true, value: { result: { cards: 2 } } },
  ]);
  // an API reference's page on its login call is content, whatever its title says
  expect(answer.pages[2]).not.toHaveProperty("pageState");
});

// On 11-13 ServiceNow's "Loading application..." answered a later map from
// a kept read (LOCK#1312).
test("a page that read as no content, or as no text, is read again for this task; a page of content is answered from its read", async () => {
  jest.useFakeTimers();
  const page = "https://shop.example/kept-again";
  readUrls.length = 0;
  await as("Lead", { urls: [LAUNCHING, page] }, process.pid, "s9");
  await as("Lead", { urls: [QUIET], query: "price" }, process.pid, "s9");
  await as("Helper", { urls: [LAUNCHING, page] }, process.pid, "s9");
  await as("Helper", { urls: [QUIET], query: "price" }, process.pid, "s9");
  expect(readUrls.filter((u) => u === LAUNCHING)).toHaveLength(2);
  expect(readUrls.filter((u) => u === QUIET)).toHaveLength(2);
  expect(readUrls.filter((u) => u === page)).toHaveLength(1);
});

// On 11-13 a map with maxBytes 2000 saved two ServiceNow pages cut at
// 2,022 bytes (LOCK#1560).
test("with save, maxBytes limits only the answer: each page's file holds its whole read", async () => {
  const page = "https://shop.example/whole";
  const [saved] = await map({ urls: [page], save: mkdtempSync(join(tmpdir(), "map-")), maxBytes: 10 });
  expect(readFileSync(savedPath(saved), "utf8")).toBe(`text of ${page}`);
});

test("an eval that only reads is run again each time, never answered from this task's earlier run", async () => {
  jest.useFakeTimers();
  const page = "https://shop.example/measured";
  readUrls.length = 0;
  await as("Lead", { urls: [page], what: "eval", expression: "cards()", read: true }, process.pid, "s10");
  await as("Helper", { urls: [page], what: "eval", expression: "cards()", read: true }, process.pid, "s10");
  expect(readUrls).toEqual([page, page]);
});

test.each([
  ["map", mapPages, {}],
  ["follow", followPages, { follow: { match: "/item/", max: 1 } }],
  ["paged", pagedPages, { pages: 2 }],
] as const)("%s closes a tab whose open answers during the cleanup grace before returning", async (_, run, extra) => {
  jest.useFakeTimers();
  const url = "https://grace.example/list";
  const open = Promise.withResolvers<object>();
  const entered = Promise.withResolvers<void>();
  const closing = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const later: string[] = [];
  const result = run({ urls: [url], ...extra }, async (tool) => {
    if (tool === "open") {
      entered.resolve();
      return open.promise;
    }
    if (tool === "close") {
      closing.resolve();
      await closed.promise;
      return { ok: true };
    }
    later.push(tool);
    return {};
  });
  await entered.promise;
  jest.advanceTimersByTime(50_000);
  await settled();
  open.resolve({ id: 17, url });
  await closing.promise;
  closed.resolve();
  const answer = await result;
  expect(later).toEqual([]);
  expect(answer.pages).toMatchObject([{ ok: false }]);
  expect(answer.note ?? "").not.toContain("did not confirm");
});

test.each([
  ["map", mapPages, {}],
  ["follow", followPages, { follow: { match: "/item/", max: 1 } }],
  ["paged", pagedPages, { pages: 2 }],
] as const)("%s never sends a late close or read after cleanup has retired its unresolved worker", async (_, run, extra) => {
  jest.useFakeTimers();
  const url = "https://retired.example/list";
  const open = Promise.withResolvers<object>();
  const entered = Promise.withResolvers<void>();
  const later: string[] = [];
  const result = run({ urls: [url], ...extra }, async (tool) => {
    if (tool === "open") {
      entered.resolve();
      return open.promise;
    }
    later.push(tool);
    return { ok: true };
  });
  await entered.promise;
  jest.advanceTimersByTime(50_000);
  await settled();
  jest.advanceTimersByTime(5000);
  const answer = await result;
  expect(answer.note).toContain("some tabs did not confirm");
  open.resolve({ id: 17, url });
  await settled();
  expect(later).toEqual([]);
});

test.each([false, true])("external cancellation keeps action uncertainty after dispatch (%s)", async (effectful) => {
  jest.useFakeTimers();
  const controller = new AbortController();
  const pending = Promise.withResolvers<object>();
  const entered = Promise.withResolvers<void>();
  const url = "https://cancelled.example/";
  let received: AbortSignal | undefined;
  const result = mapPages({ urls: [url], what: "eval", expression: "readOrAct()", read: !effectful }, async (tool, args) => {
    if (tool === "open") return { id: 17, url };
    if (tool === "close") return { ok: true };
    const signal = MAP_SIGNAL in args ? args[MAP_SIGNAL] : undefined;
    received = signal instanceof AbortSignal ? signal : undefined;
    entered.resolve();
    return pending.promise;
  }, { signal: controller.signal });
  await entered.promise;
  controller.abort();
  pending.resolve({ result: "late", source: { url } });
  const answer = await result;
  expect(received?.aborted).toBe(true);
  expect(answer.pages).toMatchObject([{ ok: false, failure: { effect: effectful ? "possibly_effected" : "none" } }]);
  expect(answer.urls).toEqual(effectful ? undefined : [url]);
});

test("follow does not start another listing or item wave after its listing budget expires", async () => {
  jest.useFakeTimers();
  const first = "https://follow-budget.example/list/1";
  const slow = "https://follow-budget.example/list/slow";
  const item = "https://follow-budget.example/item/1";
  const pending = Promise.withResolvers<object>();
  const entered = Promise.withResolvers<void>();
  const loaded: string[] = [];
  const locations = new Map<number, string>();
  const result = followPages({ urls: [first, slow], follow: { match: "/item/", max: 3 } }, async (tool, args) => {
    if (tool === "close") return { ok: true };
    if (tool === "open" || tool === "goto") {
      loaded.push(String(args.url));
      const id = tool === "open" ? loaded.length : Number(args.tab);
      locations.set(id, String(args.url));
      return { id, url: args.url };
    }
    if (tool === "wait") return { found: true };
    const url = locations.get(Number(args.tab));
    if (url === slow) {
      entered.resolve();
      return pending.promise;
    }
    return { result: { links: [item], next: "https://follow-budget.example/list/2" }, source: { url } };
  });
  await entered.promise;
  await settled();
  jest.advanceTimersByTime(50_000);
  await settled();
  jest.advanceTimersByTime(5000);
  const answer = await result;
  pending.resolve({ result: { links: [item] }, source: { url: slow } });
  await settled();
  expect(loaded).toEqual([first, slow]);
  expect(answer.pages[0]).toMatchObject({ ok: true, items: [{ url: item, ok: false, failure: { effect: "none" } }] });
  expect(answer.urls).toContain(item);
});

test("a refused map close is reported with its page instead of being treated as closed", async () => {
  const url = "https://close-refusal.example/";
  const answer = await mapPages({ urls: [url] }, async (tool) => {
    if (tool === "open") return { id: 17, url };
    if (tool === "close") return { ok: false };
    return { url, title: "Article", text: "The page content." };
  });
  expect(answer.pages).toMatchObject([{ ok: true, closeError: "the browser did not confirm that the tab closed" }]);
});

test.each([
  [mapPages, { urls: ["https://invalid.example/"], what: "wrong" }],
  [mapPages, { urls: ["https://invalid.example/"], wait: {} }],
  [mapPages, { urls: ["https://invalid.example/"], what: "eval" }],
  [followPages, { urls: ["https://invalid.example/"], follow: { match: "/[/", max: 1 } }],
  [pagedPages, { urls: ["https://invalid.example/"], pages: 0 }],
] as const)("map validation reports that no action occurred", async (run, args) => {
  const opened: string[] = [];
  await expect(run(args, async (tool) => {
    opened.push(tool);
    return {};
  })).rejects.toMatchObject({ code: "invalid_argument", effect: "none" });
  expect(opened).toEqual([]);
});

test("map keeps close cancellation live during cleanup and retires an unconfirmed close without changing its returned page later", async () => {
  jest.useFakeTimers();
  const url = "https://cleanup-signal.example/";
  const entered = Promise.withResolvers<void>();
  const close = Promise.withResolvers<object>();
  let cleanup: AbortSignal | undefined;
  const result = mapPages({ urls: [url] }, async (tool, args) => {
    if (tool === "open") return { id: 17, url };
    if (tool === "close") {
      const signal = MAP_SIGNAL in args ? args[MAP_SIGNAL] : undefined;
      cleanup = signal instanceof AbortSignal ? signal : undefined;
      entered.resolve();
      return close.promise;
    }
    return { url, text: "Article content." };
  });
  await entered.promise;
  expect(cleanup?.aborted).toBe(false);
  jest.advanceTimersByTime(5000);
  const answer = await result;
  expect(cleanup?.aborted).toBe(true);
  expect(answer.note).toContain("some tabs did not confirm");
  const before = answer.pages[0].closeError;
  close.resolve({ ok: false });
  await settled();
  expect(answer.pages[0].closeError).toBe(before);
});

test("medium map pages truncated under the reply budget are saved automatically unless save is false", async () => {
  const pages = [0, 1, 2, 3].map((i) => `https://medium.example/page/${i}`);
  const answer = (await callTool("map", { urls: pages, maxBytes: 25_000 })) as { pages: Page[] };
  for (const p of answer.pages) {
    const file = savedPath(p);
    expect(file).toBeString();
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file, "utf8")).toBe(`${p.url} ${"word ".repeat(2400)}`);
  }
  const rendered = formatResult(answer, 30_000);
  for (const p of answer.pages) expect(rendered).toContain(`saved in ${savedPath(p)}`);

  const unsaved = (await callTool("map", { urls: pages, maxBytes: 25_000, save: false, fresh: true })) as { pages: Page[] };
  expect(unsaved.pages.every((p) => savedPath(p) === "")).toBe(true);
});

test("ephemeral map tabs never evict an agent's open tab and never leak on success or failure", async () => {
  const task = taskIn("s-ephemeral", "Lead");
  await runAs(process.pid, async () => {
    const explicit = (await callTool("open", { url: "https://shop.example/keep-me", background: true }, true)) as { id: number };
    const beforeTabs = new Set([...tabs.keys()]);
    await callTool("map", { urls: urls(4), concurrency: 4, fresh: true }, true);
    expect(tabs.get(explicit.id)).toMatchObject({ id: explicit.id, url: "https://shop.example/keep-me" });
    expect(new Set([...tabs.keys()])).toEqual(beforeTabs);

    const created: number[] = [];
    let count = 0;
    const partialFail = async (tool: string, args: Record<string, unknown>) => {
      if (tool === "open") {
        count++;
        if (count === 3) throw new Error("Simulated open failure");
        const openedTab = (await callTool(tool, args, true)) as { id: number };
        created.push(openedTab.id);
        return openedTab;
      }
      return callTool(tool, args, true);
    };
    const res = await mapPages({ urls: urls(4), concurrency: 4, fresh: true }, partialFail);
    expect(res.pages.some((p) => !p.ok)).toBe(true);
    for (const id of created) expect(tabs.has(id)).toBe(false);
    expect(tabs.get(explicit.id)?.url).toBe("https://shop.example/keep-me");

    await callTool("close", { tab: explicit.id }, true);
  }, task);
});

test("serial SPA hosts run one request at a time on one warm tab and retry empty SPA extracts once", async () => {
  const discordUrls = ["a", "b", "c", "d"].map((s) => `https://discord.com/channels/1/2/${s}`);
  const before = opened.length;
  const discordBatches = await heldBatches({ urls: discordUrls, concurrency: 4, fresh: true });
  expect(discordBatches.map((b) => b.length)).toEqual([1, 1, 1, 1]);
  expect(opened.length - before).toBe(1);

  const mixedUrls = [
    "https://discord.com/channels/1/2/m1",
    "https://shop.example/mix1",
    "https://discord.com/channels/1/2/m2",
    "https://shop.example/mix2",
  ];
  const mixedBatches = await heldBatches({ urls: mixedUrls, concurrency: 4, fresh: true });
  expect(mixedBatches[0]).toEqual([
    "https://discord.com/channels/1/2/m1",
    "https://shop.example/mix1",
    "https://shop.example/mix2",
  ]);
  expect(mixedBatches[1]).toEqual(["https://discord.com/channels/1/2/m2"]);

  asked.length = 0;
  notionReads.clear();
  const [notionPage] = await map({ urls: ["https://whitecircle.notion.site/page-1"], fresh: true });
  expect(asked).toContain("wait https://whitecircle.notion.site/page-1 for quiet");
  expect(notionPage).toMatchObject({ ok: true, value: { text: "Loaded Notion page content." } });
});

test("map forwards expand, scroll, a maxScrolls it was given, gatherMs, and as: chat to extract", async () => {
  extractOpts.length = 0;
  await callTool("map", { urls: ["https://gather.example/1"], as: "chat", expand: true, scroll: true, fresh: true });
  await callTool("map", { urls: ["https://gather.example/2"], scroll: true, maxScrolls: 2, fresh: true });
  expect(extractOpts).toHaveLength(2);
  expect(extractOpts[0]).toMatchObject({ as: "chat", expand: true, scroll: true });
  // No step count of map's own: the feed is scrolled for as long as gatherMs gives it.
  expect(extractOpts[0]).not.toHaveProperty("maxScrolls");
  expect((extractOpts[0] as { ms?: number }).ms).toBeGreaterThan(0);
  expect((extractOpts[0] as { ms?: number }).ms).toBeLessThanOrEqual(12_000);
  expect(extractOpts[1]).toMatchObject({ scroll: true, maxScrolls: 2 });
  expect((extractOpts[1] as { ms?: number }).ms).toBeLessThanOrEqual(12_000);
});
