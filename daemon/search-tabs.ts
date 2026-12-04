// The tab each web search engine's results load in (sites/web-search.ts, and the REPL's googleSearch)

import { challengeOf } from "./challenge.ts";
import { HarnessError, rateLimited } from "./failures.ts";
import { INPUT_TOOLS } from "./input.ts";
import { MAX_WAIT_MS, nextTurn, SEARCH_GAP_MS, turn, turnAt } from "./pace.ts";
import { met } from "./reads.ts";
import { requireAgentBrowser } from "./spaces.ts";
import { closeTab, evaluate, heldSearchTab, navigate, openSearchTab, resolveTab } from "./tools.ts";

// Each results page a search loads, by host and path, and the read that collects it, loaded as the engine is first searched.
const bing = () => import("./sites/bing-search.ts");
const READS: Record<string, () => Promise<{ COLLECT: string }>> = {
  "www.google.com/search": () => import("./sites/google-search.ts"),
  "www.bing.com/search": bing,
  "www.bing.com/news/search": () => bing().then((m) => ({ COLLECT: m.NEWS_COLLECT })),
  "www.bing.com/images/search": () => bing().then((m) => ({ COLLECT: m.IMAGES_COLLECT })),
  "www.bing.com/videos/search": () => bing().then((m) => ({ COLLECT: m.VIDEOS_COLLECT })),
};
const ENGINES = new Set(Object.keys(READS).map((page) => page.slice(0, page.indexOf("/"))));

// Whether url is a page a search loads on its engine's site: its results, or its robot check.
export function onSearchEngine(url: string | undefined): boolean {
  const u = url === undefined ? null : URL.parse(url);
  return u !== null && ENGINES.has(u.hostname) && (Object.hasOwn(READS, `${u.hostname}${u.pathname}`) || u.pathname.startsWith("/sorry/"));
}

// A failure of the tab, not of the search: the tab is gone, its page stopped answering (background.js), or the extension's link.
const SPENT = /^that tab is gone|did not answer.*; reload it with goto and retry$|^the Safari extension (?:disconnected|restarted) before it answered/;

// A failure of Safari, not of the page: the extension answered nothing in
// time (bridge.ts).
const UNANSWERED = /^extension request \S+ timed out after|^extension stuck:/;
// The results page moved on while it was read: Bing reloads a results page as itself with rdr=1 after it loads.
const MOVED = /navigated while eval was running|realm was destroyed while awaiting/i;
// A results page loads in about a second; one still loading this long
// means Safari is not answering it. On 11-18 each load gave up after 52 s.
const STALL_MS = 15_000;
// When a search turned away by a stall is told to come back.
const STALL_RETRY_MS = 60_000;
// A load this long may have been held by Safari and sent only as it answered.
const HELD_MS = 2 * SEARCH_GAP_MS;

// waiting: searches queued and not yet loading; loading: since when the current load runs; stalled.
type Engine = { tab?: number; queue: Promise<unknown>; waiting: number; loading?: number; stalled?: { since: number; found: number } };
const engines = new Map<string, Engine>();

// A search not queued: when to ask again, and since when Safari has not
// answered this engine's loads, when that is why.
export type Busy = { busy: { at: number; stalled?: number } };

// Since when Safari has not answered this engine's loads: one timed out
// and none answered since, or the one loading now has run past STALL_MS.
function stalledSince(engine: Engine, now: number): number | undefined {
  return engine.stalled?.since ?? (engine.loading !== undefined && now - engine.loading > STALL_MS ? engine.loading : undefined);
}

// What the engine's read collected from url, a results page of Google or Bing, loaded in that engine's tab.
export async function searchPage(url: string, maxWait?: number): Promise<unknown> {
  const u = URL.parse(url);
  const read = u && u.protocol === "https:" && u.port === "" && !u.username && !u.password && Object.hasOwn(READS, `${u.hostname}${u.pathname}`) ? READS[`${u.hostname}${u.pathname}`] : undefined;
  if (!u || read === undefined) throw new HarnessError("invalid_argument", "url must be a results page of Google or Bing: https://www.google.com/search?q=…, or https://www.bing.com/search, /news/search, /images/search or /videos/search?q=…");
  requireAgentBrowser();
  const engine = engines.get(u.hostname) ?? { queue: Promise.resolve(), waiting: 0 };
  engines.set(u.hostname, engine);
  const asked = Date.now();
  const startsAt = (now = Date.now()) => Math.max(now, nextTurn(u.hostname), engine.loading === undefined ? 0 : engine.loading + SEARCH_GAP_MS) + engine.waiting * SEARCH_GAP_MS;
  const busy = (now: number): Busy => {
    const stalled = stalledSince(engine, now);
    return stalled === undefined ? { busy: { at: startsAt(now) } } : { busy: { at: now + STALL_RETRY_MS, stalled } };
  };
  if (maxWait !== undefined) {
    if (stalledSince(engine, asked) !== undefined && (engine.waiting > 0 || engine.loading !== undefined)) return busy(asked);
    if (startsAt(asked) - asked > maxWait) return busy(asked);
  }
  engine.waiting++;
  // A load ahead of it may hang for the extension's whole limit (52 s on
  // 11-18), so a search with maxWait leaves the line when it runs out.
  let left: Busy | undefined;
  const late = Promise.withResolvers<Busy>();
  const timer = maxWait === undefined ? undefined : setTimeout(() => {
    engine.waiting--;
    left = busy(Date.now());
    late.resolve(left);
  }, asked + maxWait - Date.now());
  const loaded = engine.queue.then(async () => {
    if (left) return left;
    clearTimeout(timer);
    engine.waiting--;
    if (maxWait !== undefined && (engine.stalled !== undefined && asked < engine.stalled.found || nextTurn(u.hostname) > asked + maxWait)) return busy(Date.now());
    const t = turn(u.hostname, SEARCH_GAP_MS);
    // A hold that began while it waited (a rate limit the engine named):
    // one that can go elsewhere is told when the hold ends.
    if ("resetAt" in t) {
      if (maxWait !== undefined) return { busy: { at: t.resetAt } } satisfies Busy;
      throw rateLimited(t.host, t.resetAt, t.guessed);
    }
    if (t.at > Date.now()) await Bun.sleep(t.at - Date.now());
    const since = Date.now();
    engine.loading = since;
    try {
      const result = await load(engine, url, (await read()).COLLECT, asked + MAX_WAIT_MS);
      engine.stalled = undefined;
      return result;
    } catch (e) {
      if (e instanceof Error && UNANSWERED.test(e.message)) engine.stalled ??= { since, found: Date.now() };
      throw e;
    } finally {
      engine.loading = undefined;
      // Safari may have sent a load it held only as it answered: the next
      // one waits a gap from then.
      if (Date.now() - since > HELD_MS) turnAt(u.hostname, SEARCH_GAP_MS);
    }
  });
  engine.queue = loaded.catch(() => {});
  return timer === undefined ? loaded : Promise.race([loaded, late.promise]);
}

// A check the page shows stands after its tick until the search's deadline, until: the answer then carries the tab, which
// the agent solves the check in (HumanCheck in sites/google-search.ts).
async function load(engine: Engine, url: string, read: string, until: number): Promise<unknown> {
  for (let again = false; ; again = true) {
    const held = engine.tab === undefined ? undefined : heldSearchTab(engine.tab);
    try {
      engine.tab = held === undefined ? await openSearchTab(url) : (await navigate(await resolveTab(held), url)).id;
      let result = await readPage(engine.tab, read);
      if (result.captcha) result = await tickCheck(engine.tab, read, result, until);
      // a check a model's open of the engine meets next, or none (reads.ts)
      met(result.url, result.captcha ? await challengeOf(engine.tab) : null);
      return result.captcha ? { ...result, tab: engine.tab } : result;
    } catch (e) {
      if (again || !(e instanceof Error && SPENT.test(e.message))) throw e;
      // closed as an idle tab is, unless the user has it in front or has
      // typed in it
      const spent = engine.tab === undefined ? undefined : heldSearchTab(engine.tab);
      if (spent !== undefined) void closeTab(spent, "as it stopped answering searches", "idle").catch(() => {});
      engine.tab = undefined;
    }
  }
}

type Page = { url: string; captcha: boolean };
type Point = { x: number; y: number };
const isPoint = (v: unknown): v is Point => !!v && typeof v === "object" && "x" in v && typeof v.x === "number" && "y" in v && typeof v.y === "number";

// What an engine's read collected from the tab's page: the read's own answer, whose shape its COLLECT sets.
async function readPage(tab: number, read: string): Promise<Page> {
  const answer = (await readResults(tab, read)) as { result: Page };
  return answer.result;
}

// Where a checkbox check's box can be clicked: the frame of Google's reCAPTCHA (its /sorry/ page), hCaptcha, or Cloudflare's
// Turnstile, which Bing shows, or the parent of Turnstile's answer field when it draws no frame. Each box's checkbox sits
// 26 px in from its left edge, at its middle.
export const CHECKBOX = `(() => {
  const box = document.querySelector("iframe[src*='/recaptcha/'][src*='anchor']:not([src*='size=invisible']), iframe[src*='hcaptcha.com'][src*='checkbox'], iframe[src*='challenges.cloudflare.com']")
    ?? document.querySelector("[name='cf-turnstile-response']")?.parentElement;
  if (!box) return null;
  box.scrollIntoView({ block: "center" });
  const r = box.getBoundingClientRect();
  return { x: Math.round(r.left + 26), y: Math.round(r.top + r.height / 2) };
})()`;

// Whether the tick was answered with a picture puzzle: reCAPTCHA's challenge frame, which sits hidden far above the page
// until then (seen on Google's /sorry/ page 12-04: hidden at top -9999 before the tick, visible at top 11 after it).
export const PUZZLE = `[...document.querySelectorAll("iframe[src*='/recaptcha/'][src*='bframe']")].some((f) => getComputedStyle(f).visibility !== "hidden" && f.getBoundingClientRect().bottom > 0)`;

// The page the tab shows once its checkbox check is ticked, as an agent ticks one (docs/REFERENCE.md, Bot checks: a real
// click, since scripted ones are ignored), read again each second until it is no longer a check or until passes; or the
// check page, page, when it stands: no checkbox to tick, a puzzle after the tick, or a click the browser cannot make.
// A puzzle ends the wait at once: no tick passes it, and on 12-04 each search that met Google's waited out its whole
// 45 s on one, which filled Google's line, read as a stalled Safari, and left the search no time for Bing.
async function tickCheck(tab: number, read: string, page: Page, until: number): Promise<Page> {
  try {
    const found = await evaluate({ tab, expression: CHECKBOX });
    const at = found && typeof found === "object" && "result" in found && isPoint(found.result) ? found.result : undefined;
    if (!at) return page;
    await INPUT_TOOLS.real_input.run({ tab, do: "click", x: at.x, y: at.y });
    // Google sends the search on from its /sorry/ page as the box ticks.
    for (;;) {
      page = await readPage(tab, read);
      if (!page.captcha || Date.now() >= until) return page;
      const puzzle = await evaluate({ tab, expression: PUZZLE });
      if (puzzle && typeof puzzle === "object" && "result" in puzzle && puzzle.result === true) return page;
      await Bun.sleep(1000);
    }
  } catch (e) {
    if (!(e instanceof HarnessError)) throw e;
    return page;
  }
}

// The page the results page moved to is read once more: reading changes
// nothing.
async function readResults(tab: number, read: string): Promise<unknown> {
  try {
    return await evaluate({ tab, expression: read });
  } catch (e) {
    if (!(e instanceof Error && MOVED.test(e.message))) throw e;
    return evaluate({ tab, expression: read });
  }
}
