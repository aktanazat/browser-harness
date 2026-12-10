// The owner's own search page at /search on the daemon's HTTP port.

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { failureOf, HarnessError } from "./failures.ts";
import { cspHash, escHtml as html } from "./page-chrome.ts";
import { localRequest } from "./requests.ts";
import type { SearchType } from "./sites/web-search.ts";
import { AGENT_TYPES, answered, apiKey, askHistory, search, searchType, type Searched } from "./web-api.ts";

export const PAGE_KEY_FILE = join(homedir(), ".local/share/browser-harness/search-page-key");
// From `browser my-search` to the page's first load.
const TICKET_MS = 60_000;
// A session copied out of the browser stops working after this.
const SESSION_MS = 30 * 86_400_000;
const SESSION_COOKIE = "browser-harness-search";
const CSRF_HEADER = "x-browser-harness-search";
// Kinds whose results are pictures, which an answer cannot be written from.
const NO_ANSWER: SearchType[] = ["images", "videos"];
const LABELS: Record<string, string> = { web: "All", news: "News", images: "Images", videos: "Videos", library: "Library", gmail: "Gmail", slack: "Slack", github: "GitHub", x: "X bookmarks", drive: "Drive", calendar: "Calendar", notion: "Notion" };
// Types the daemon cannot search itself: it has no Full Disk Access to
// read Messages, which omp's own tool reads instead.
const NOT_ON_PAGE = ["imessage"];

const tickets = new Map<string, number>();

const sign = (key: string, data: string) => createHmac("sha256", key).update(data).digest("base64url");

function same(given: string | undefined, want: string): boolean {
  if (given === undefined) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b);
}

const bearer = (req: Request) => /^Bearer\s+(\S+)$/i.exec(req.headers.get("authorization") ?? "")?.[1];

// A session is when it was made, a nonce, and the page key's signature of
// both: it outlives a daemon restart, and a new page key ends every one.
function newSession(key: string): string {
  const head = `${Date.now().toString(36)}.${randomBytes(12).toString("base64url")}`;
  return `${head}.${sign(key, head)}`;
}

function validSession(token: string | undefined, key: string): boolean {
  const m = /^([0-9a-z]+)\.([\w-]+)\.([\w-]+)$/.exec(token ?? "");
  if (!m) return false;
  const age = Date.now() - parseInt(m[1]!, 36);
  return age >= 0 && age < SESSION_MS && same(m[3], sign(key, `${m[1]}.${m[2]}`));
}

function sessionOf(req: Request, key: string): string | undefined {
  const name = `${SESSION_COOKIE}=`;
  const token = req.headers.get("cookie")?.split(";").map((part) => part.trim()).find((part) => part.startsWith(name))?.slice(name.length);
  return validSession(token, key) ? token : undefined;
}

const csrfOf = (session: string, key: string) => sign(key, `csrf:${session}`);

function newTicket(): string {
  const now = Date.now();
  for (const [t, until] of tickets) if (until <= now) tickets.delete(t);
  const ticket = randomBytes(24).toString("base64url");
  tickets.set(ticket, now + TICKET_MS);
  return ticket;
}

function spend(ticket: string | null): boolean {
  if (!ticket) return false;
  const until = tickets.get(ticket);
  tickets.delete(ticket);
  return until !== undefined && until > Date.now();
}

const json = (v: unknown, status = 200) => Response.json(v, { status, headers: { "cache-control": "no-store" } });

function refused(req: Request, url: URL): Response {
  console.log(`[browser-harness] refused ${req.method} ${url.pathname} for ${url.host}, origin ${req.headers.get("origin") ?? "(none)"}, site ${req.headers.get("sec-fetch-site") ?? "(none)"}`);
  return new Response("forbidden", { status: 403 });
}

// The answer to one of the page's routes; undefined for any other request.
export async function searchPageRoute(req: Request, url: URL, keyFile = PAGE_KEY_FILE, track?: (work: Promise<void>) => void): Promise<Response | undefined> {
  const path = url.pathname;
  if (path !== "/search" && !path.startsWith("/search/")) return undefined;
  // another host name (a rebound one), another origin, a cross-site request
  if (!localRequest(req, url)) return refused(req, url);
  let key: string;
  try {
    key = apiKey(keyFile);
  } catch (e) {
    return json({ error: `the search page key could not be read: ${e instanceof Error ? e.message : String(e)}` }, 500);
  }
  const route = `${req.method} ${path}`;
  if (route === "POST /search/ticket") {
    // the CLI sends no Origin; any page does on a POST
    if (req.headers.get("origin") !== null) return refused(req, url);
    if (!same(bearer(req), key)) return json({ error: "invalid or missing search page key" }, 401);
    return json({ ticket: newTicket() });
  }
  const existing = sessionOf(req, key);
  if (route === "GET /search") {
    if (spend(url.searchParams.get("ticket"))) {
      if (existing) return page(csrfOf(existing, key));
      const session = newSession(key);
      return page(csrfOf(session, key), `${SESSION_COOKIE}=${session}; Path=/search; HttpOnly; SameSite=Strict; Max-Age=${SESSION_MS / 1000}${url.protocol === "https:" ? "; Secure" : ""}`);
    }
    const navigation = req.headers.get("sec-fetch-mode") === "navigate" && req.headers.get("sec-fetch-dest") === "document";
    return page(existing && navigation ? csrfOf(existing, key) : "");
  }
  if (route === "GET /search/results" || route === "GET /search/history") {
    if (!existing || !same(req.headers.get(CSRF_HEADER) ?? undefined, csrfOf(existing, key))) {
      return json({ error: "this page's sign-in ended: open it again with browser my-search" }, 401);
    }
  }
  if (route === "GET /search/results") {
    const { promise, resolve } = Promise.withResolvers<void>();
    track?.(promise);
    return results(url.searchParams, req.signal, resolve).catch((e) => { resolve(); throw e; });
  }
  // what he asked from his phone (web-api.ts ask), newest first
  if (route === "GET /search/history") {
    try {
      return json(await askHistory(keyFile, url.searchParams.get("q") ?? "", url.searchParams.get("before")));
    } catch (error) {
      if (error instanceof HarnessError && error.code === "invalid_argument") return json({ error: error.message }, 400);
      throw error;
    }
  }
  return json({ error: `no route ${route}` }, 404);
}

// The results as one line of JSON, then, when asked, the answer as a
// second: results never wait for the answer. n: how many results, from
// the page's More results; a first search asks for one engine page's worth.
async function results(q: URLSearchParams, request: AbortSignal, finished: () => void): Promise<Response> {
  let found: Searched;
  let type: SearchType;
  let limit: number;
  try {
    request.throwIfAborted();
    type = searchType(q.get("type"), true);
    const n = Number(q.get("n"));
    limit = Number.isSafeInteger(n) && n > 0 ? n : type === "web" ? 10 : 30;
    found = await search(q.get("q") ?? "", limit, type);
    request.throwIfAborted();
  } catch (e) {
    finished();
    const f = failureOf(e);
    return json({ error: f.message }, f.code === "invalid_argument" ? 400 : f.code === "rate_limited" ? 429 : 502);
  }
  const ask = q.get("answer") === "1" && !NO_ANSWER.includes(type) && found.results.length > 0;
  const line = (v: unknown) => new TextEncoder().encode(`${JSON.stringify(v)}\n`);
  const controller = new AbortController();
  const signal = AbortSignal.any([request, controller.signal]);
  const body = new ReadableStream<Uint8Array>({
    async start(out) {
      try {
        signal.throwIfAborted();
        out.enqueue(line({ type, limit, ...found }));
        if (ask) {
          const { said, unanswered } = await answered(found, 0, true, undefined, signal);
          signal.throwIfAborted();
          out.enqueue(line(said ? { answer: said } : { unanswered }));
        }
        out.close();
      } catch (e) {
        try { out.error(e); } catch {}
      } finally {
        finished();
      }
    },
    cancel(reason) {
      controller.abort(reason);
    },
  });
  return new Response(body, { headers: { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" } });
}

const STYLE = `
:root {
  color-scheme: light dark;
  --bg: oklch(98.6% 0.002 250); --text: oklch(21% 0.012 255); --text2: oklch(38% 0.01 255); --muted: oklch(50% 0.01 255);
  --edge: oklch(89% 0.005 255); --wash: oklch(96% 0.004 255); --chip: oklch(91.5% 0.006 255);
  --link: oklch(42% 0.1 258); --visited: oklch(43% 0.06 290); --accent: oklch(48% 0.11 258);
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: oklch(17% 0.005 255); --text: oklch(94% 0.004 255); --text2: oklch(81% 0.006 255); --muted: oklch(67% 0.008 255);
    --edge: oklch(31% 0.008 255); --wash: oklch(21.5% 0.007 255); --chip: oklch(30% 0.01 255);
    --link: oklch(81% 0.07 250); --visited: oklch(77% 0.05 290); --accent: oklch(74% 0.09 250);
  }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--text); font: 15px/1.5 -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif; -webkit-font-smoothing: antialiased; }
main { max-width: 760px; padding: 28px 24px 64px; margin: 0 0 0 max(24px, calc(50vw - 520px)); }
form { margin: 0; }
#q { width: 100%; height: 48px; padding: 0 16px; border: 1px solid var(--edge); border-radius: 12px; background: var(--bg); color: var(--text); font: inherit; font-size: 17px; outline: none; transition: border-color 120ms, box-shadow 120ms; }
#q:focus { border-color: var(--accent); box-shadow: 0 0 0 3px color-mix(in oklch, var(--accent) 22%, transparent); }
.bar { display: flex; align-items: flex-start; gap: 16px; margin: 6px 0 22px; border-bottom: 1px solid var(--edge); }
#tabs { display: flex; flex-wrap: wrap; gap: 0 2px; flex: 1; }
#tabs button { min-height: 44px; padding: 0 10px; border: 0; background: none; color: var(--muted); font: inherit; font-size: 14px; white-space: nowrap; cursor: pointer; box-shadow: inset 0 -2px 0 transparent; transition: color 120ms, box-shadow 120ms; }
#tabs button:hover { color: var(--text); }
#tabs button[aria-selected="true"] { color: var(--text); font-weight: 600; box-shadow: inset 0 -2px 0 var(--text); }
.more-history { min-height: 44px; padding: 0 14px; border: 1px solid var(--edge); border-radius: 8px; background: var(--bg); color: var(--text); font: inherit; cursor: pointer; }
.more-history:hover { background: var(--wash); }
.more-history:focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; }
.more-history:disabled { color: var(--muted); cursor: progress; }
.toggle { display: flex; align-items: center; gap: 6px; min-height: 44px; color: var(--muted); font-size: 13px; cursor: pointer; white-space: nowrap; }
.toggle input { accent-color: var(--accent); margin: 0; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 4px; }
#q:focus-visible { outline: none; border-radius: 12px; }
#status { min-height: 20px; margin: 0 0 14px; color: var(--muted); font-size: 13px; }
#status.error { color: var(--text); }
#answer { margin: 0 0 30px; padding: 16px 20px; background: var(--wash); border-radius: 12px; font-size: 16px; line-height: 1.6; }
#answer p { margin: 0 0 8px; text-wrap: pretty; }
#answer ul { margin: 0 0 8px; padding-left: 20px; }
#answer .by { margin: 10px 0 0; color: var(--muted); font-size: 12.5px; }
#answer .none { color: var(--muted); font-size: 14px; margin: 0; }
.cite { display: inline-block; min-width: 18px; margin: 0 1px; padding: 0 5px; border-radius: 6px; background: var(--chip); color: var(--text2); font-size: 11.5px; line-height: 18px; text-align: center; text-decoration: none; vertical-align: 2px; }
.cite:hover { background: var(--accent); color: var(--bg); }
.asked { margin: 2px 0 6px; font-size: 18px; line-height: 1.35; }
.said { margin: 0 0 6px; color: var(--text2); font-size: 14.5px; text-wrap: pretty; }
.wait { height: 12px; margin: 6px 0 12px; border-radius: 6px; background: var(--chip); animation: pulse 1.2s ease-in-out infinite alternate; }
.wait.short { width: 60%; }
@keyframes pulse { from { opacity: 0.45; } to { opacity: 1; } }
@media (prefers-reduced-motion: reduce) { .wait { animation: none; } }
ol.hits { list-style: none; margin: 0; padding: 0; }
.hit { display: flex; gap: 14px; margin: 0 0 26px; }
.hit > div { min-width: 0; }
.meta { margin: 0 0 2px; color: var(--muted); font-size: 13px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.meta .n { display: inline-block; min-width: 14px; color: var(--text2); font-variant-numeric: tabular-nums; }
.title { color: var(--link); font-size: 18px; line-height: 1.35; text-decoration: none; overflow-wrap: anywhere; }
.title:visited { color: var(--visited); }
.title:hover { text-decoration: underline; text-underline-offset: 3px; }
.snippet { margin: 4px 0 0; color: var(--text2); font-size: 14.5px; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; }
.thumb { flex: none; width: 128px; aspect-ratio: 16 / 9; border-radius: 8px; object-fit: cover; background: var(--chip); outline: 1px solid color-mix(in oklch, var(--text) 8%, transparent); outline-offset: -1px; }
.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(170px, 1fr)); gap: 18px 14px; margin: 0; padding: 0; list-style: none; }
.grid a { display: block; color: var(--text2); text-decoration: none; font-size: 12.5px; }
.grid img { display: block; width: 100%; aspect-ratio: 4 / 3; margin: 0 0 6px; border-radius: 8px; object-fit: cover; background: var(--chip); outline: 1px solid color-mix(in oklch, var(--text) 8%, transparent); outline-offset: -1px; transition: opacity 120ms; }
.grid a:hover img { opacity: 0.85; }
.grid span { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.grid .site { color: var(--muted); }
.note { color: var(--text2); font-size: 15px; }
code { padding: 1px 6px; border-radius: 6px; background: var(--chip); font: 13.5px ui-monospace, "SF Mono", monospace; }
.keys { margin-top: 28px; color: var(--muted); font-size: 13px; }
@media (max-width: 600px) { main { margin: 0; padding: 16px 16px 48px; } .thumb { width: 96px; } }
`;

const SCRIPT = String.raw`
const ANSWERS = "search-answers";
const body = document.body;
try { localStorage.removeItem("search-session"); } catch {}
const csrf = body.dataset.csrf;
const types = JSON.parse(body.dataset.types);
const noAnswer = JSON.parse(body.dataset.noanswer);
const form = document.getElementById("form");
const input = document.getElementById("q");
const tabs = document.getElementById("tabs");
const toggle = document.getElementById("answers");
const status = document.getElementById("status");
const answerEl = document.getElementById("answer");
const out = document.getElementById("out");
let type = types[0].id;
let current;

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}
function safeUrl(u) {
  try {
    const x = new URL(u);
    return x.protocol === "https:" || x.protocol === "http:" ? x.href : null;
  } catch {
    return null;
  }
}
function say(text, error) {
  status.textContent = text;
  status.className = error ? "error" : "";
  status.setAttribute("role", error ? "alert" : "status");
}

for (const [i, t] of types.entries()) {
  const b = el("button", "", t.label);
  b.type = "button";
  b.id = "tab-" + t.id;
  b.dataset.type = t.id;
  b.setAttribute("role", "tab");
  b.setAttribute("aria-controls", "out");
  if (i < 9) {
    b.setAttribute("aria-keyshortcuts", "Alt+" + (i + 1));
    b.title = "Option-" + (i + 1);
  }
  b.addEventListener("click", () => choose(t.id));
  tabs.append(b);
}
function paintTabs() {
  for (const b of tabs.children) {
    const on = b.dataset.type === type;
    b.setAttribute("aria-selected", String(on));
    b.tabIndex = on ? 0 : -1;
  }
}
function choose(id) {
  if (id === type) return;
  type = id;
  paintTabs();
  if (input.value.trim() || type === "history") go(true);
}
// the tab before or after this one, for tabs past the ninth too
function step(by) {
  const i = types.findIndex((t) => t.id === type);
  return types[(i + by + types.length) % types.length].id;
}
tabs.addEventListener("keydown", (e) => {
  if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
  e.preventDefault();
  const next = step(e.key === "ArrowRight" ? 1 : -1);
  choose(next);
  document.getElementById("tab-" + next).focus();
});

toggle.checked = localStorage.getItem(ANSWERS) !== "off";
toggle.addEventListener("change", () => {
  localStorage.setItem(ANSWERS, toggle.checked ? "on" : "off");
  if (toggle.checked && input.value.trim() && answerEl.hidden && !noAnswer.includes(type)) go(false);
});

function move(by) {
  const links = [...out.querySelectorAll("a.title, .grid a")];
  if (!links.length) return;
  const at = links.indexOf(document.activeElement);
  links[at < 0 ? (by > 0 ? 0 : links.length - 1) : Math.max(0, Math.min(links.length - 1, at + by))].focus();
}
document.addEventListener("keydown", (e) => {
  if (e.metaKey || e.ctrlKey) return;
  const typing = e.target === input;
  const digit = /^Digit([1-9])$/.exec(e.code);
  if (digit && (e.altKey || !typing)) {
    const t = types[Number(digit[1]) - 1];
    if (t) {
      e.preventDefault();
      choose(t.id);
    }
    return;
  }
  const bracket = e.code === "BracketLeft" ? -1 : e.code === "BracketRight" ? 1 : 0;
  if (bracket && (e.altKey || !typing)) {
    e.preventDefault();
    choose(step(bracket));
    return;
  }
  if (typing) {
    if (e.key === "Escape") input.blur();
    return;
  }
  if (e.altKey) return;
  if (e.key === "/") {
    e.preventDefault();
    input.focus();
    input.select();
  } else if (e.key === "j" || e.key === "k") {
    e.preventDefault();
    move(e.key === "j" ? 1 : -1);
  } else if (e.key === "a" && e.target !== toggle) {
    toggle.click();
  }
});

function signedOut() {
  say("");
  answerEl.hidden = true;
  const p = el("p", "note", "This page needs a fresh sign-in. In Terminal, run ");
  p.append(el("code", "", "browser my-search"), ".");
  out.replaceChildren(p);
}

function waiting(ask) {
  answerEl.hidden = !ask;
  if (ask) answerEl.replaceChildren(el("div", "wait"), el("div", "wait"), el("div", "wait short"));
  const rows = el("div");
  for (let i = 0; i < 4; i++) rows.append(el("div", "wait short"), el("div", "wait"));
  out.replaceChildren(rows);
}

let shown = [];
function meta(r, i) {
  const m = el("p", "meta");
  if (i !== undefined) m.append(el("span", "n", String(i + 1)), "  ");
  m.append([r.site, r.age, r.by, r.duration, r.views].filter(Boolean).join(" · "));
  return m;
}
function showResults(found) {
  shown = found.results;
  const secs = (found.ms / 1000).toFixed(1);
  const count = found.results.length;
  say([count + (count === 1 ? " result" : " results"), secs + " s", ...found.notes].join(" · "));
  // As many results as asked came back: there may be more, a click away.
  const more = count && count >= found.limit ? el("button", "more-history", "More results") : null;
  if (more) {
    more.type = "button";
    more.addEventListener("click", () => {
      more.disabled = true;
      go(false, found.limit + (found.type === "web" ? 10 : 30));
    });
  }
  if (!count) {
    out.replaceChildren(el("p", "note", "Nothing found. Try other words or another tab."));
    return;
  }
  if (found.type === "images") {
    const grid = el("ul", "grid");
    for (const r of found.results) {
      const href = safeUrl(r.url);
      const src = safeUrl(r.thumb || r.image);
      const a = el("a");
      if (href) a.href = href;
      a.rel = "noreferrer";
      if (src) {
        const img = el("img");
        img.src = src;
        img.alt = r.title || "";
        img.loading = "lazy";
        a.append(img);
      }
      a.append(el("span", "", r.title || ""), el("span", "site", [r.site, r.size].filter(Boolean).join(" · ")));
      const li = el("li");
      li.append(a);
      grid.append(li);
    }
    out.replaceChildren(grid, ...(more ? [more] : []));
    return;
  }
  const list = el("ol", "hits");
  found.results.forEach((r, i) => {
    const li = el("li", "hit");
    li.id = "r" + (i + 1);
    const thumb = found.type === "videos" || found.type === "news" ? safeUrl(r.thumb || r.image) : null;
    if (thumb) {
      const img = el("img", "thumb");
      img.src = thumb;
      img.alt = "";
      img.loading = "lazy";
      li.append(img);
    }
    const text = el("div");
    const a = el("a", "title", r.title || r.url);
    const href = safeUrl(r.url);
    if (href) a.href = href;
    a.rel = "noreferrer";
    text.append(meta(r, i), a);
    if (r.snippet) text.append(el("p", "snippet", r.snippet));
    li.append(text);
    list.append(li);
  });
  out.replaceChildren(list, ...(more ? [more] : []));
}

function withCitations(line, into) {
  const parts = line.replace(/\*\*/g, "").split(/\[(\d+)\]/);
  parts.forEach((part, i) => {
    if (i % 2 === 0) {
      if (part) into.append(part);
      return;
    }
    const r = shown[Number(part) - 1];
    const href = r && safeUrl(r.url);
    if (!href) {
      into.append("[" + part + "]");
      return;
    }
    const a = el("a", "cite", part);
    a.href = href;
    a.rel = "noreferrer";
    a.title = r.title || r.site || href;
    into.append(a);
  });
}
function showAnswer(said) {
  const parts = [];
  let list;
  for (const raw of said.answer.split("\n")) {
    const line = raw.trim();
    if (!line) {
      list = undefined;
      continue;
    }
    const bullet = /^[-•*]\s+(.*)$/.exec(line);
    if (bullet) {
      if (!list) parts.push((list = el("ul")));
      const li = el("li");
      withCitations(bullet[1], li);
      list.append(li);
    } else {
      list = undefined;
      const p = el("p");
      withCitations(line, p);
      parts.push(p);
    }
  }
  const by = ["Claude Haiku", "$" + said.costUsd.toFixed(4), (said.ms / 1000).toFixed(1) + " s"];
  if (said.addressedToAI) by.push("some sources had text aimed at AI, so check what matters");
  parts.push(el("p", "by", by.join(" · ")));
  answerEl.replaceChildren(...parts);
  answerEl.hidden = false;
}

// What he asked from his phone, filtered by the words in the box.
async function showHistory(q, ctl, page) {
  answerEl.hidden = true;
  say("Loading…");
  const params = new URLSearchParams({ q });
  if (page) params.set("before", page.more);
  const res = await fetch("/search/history?" + params, { headers: { "${CSRF_HEADER}": csrf }, signal: ctl.signal, cache: "no-store" });
  ctl.signal.throwIfAborted();
  if (type !== "history") return;
  if (res.status === 401) return signedOut();
  if (!res.ok) return say("Your history did not load (HTTP " + res.status + ").", true);
  const { entries: hits, more, expired } = await res.json();
  ctl.signal.throwIfAborted();
  if (type !== "history") return;
  if (page && expired) {
    page.button.remove();
    say("These older questions are no longer available.");
    return;
  }
  if (!page && !hits.length) {
    out.replaceChildren();
    say(q ? "Nothing in your history matches." : "Nothing asked yet.");
    return;
  }
  const list = page ? page.list : el("ol", "hits");
  let first;
  for (const e of hits) {
    const li = el("li", "hit");
    first ||= li;
    const d = el("div");
    const kind = ({ research: "Research", page: "Page summary", photo: "Photo", memory: "Saved facts", action: "Action" })[e.kind] || "Answer";
    d.append(el("p", "meta", [new Date(e.at).toLocaleString(), kind, e.type !== "web" ? e.type : ""].filter(Boolean).join(" · ")), el("p", "asked", e.question));
    shown = e.sources;
    for (const line of e.answer.split("\n")) {
      if (!line.trim()) continue;
      const p = el("p", "said");
      withCitations(line.trim(), p);
      d.append(p);
    }
    const from = el("p", "meta");
    e.sources.forEach((s, i) => {
      const a = el("a", "cite", String(i + 1));
      const href = safeUrl(s.url);
      if (href) a.href = href;
      a.rel = "noreferrer";
      a.title = s.title;
      from.append(a, " " + (s.site || "") + "  ");
    });
    d.append(from);
    li.append(d);
    list.append(li);
  }
  if (page) page.button.remove();
  else out.replaceChildren(list);
  if (more) {
    const button = el("button", "more-history", "Older questions");
    button.type = "button";
    button.addEventListener("click", async () => {
      button.disabled = true;
      try {
        await showHistory(q, ctl, { more, list, button });
      } catch (e) {
        if (e.name !== "AbortError") say("Your history did not load: " + e.message, true);
      } finally { button.disabled = false; }
    });
    out.append(button);
  }
  const count = list.childElementCount;
  say(count + (count === 1 ? " question" : " questions") + (q ? " matching" : "") + (more ? " loaded" : ""));
  if (page && first) {
    first.tabIndex = -1;
    first.focus();
  }
}

// more: how many results to ask for, from More results, which keeps the answer shown.
async function go(push, more) {
  const q = input.value.trim();
  if (!q && type !== "history") return;
  const params = new URLSearchParams({ q, type });
  if (push && location.search !== "?" + params) history.pushState(null, "", "/search?" + params);
  document.title = (q || "History") + " – Search";
  if (current) current.abort();
  const ctl = (current = new AbortController());
  if (!csrf) return signedOut();
  if (type === "history") {
    try {
      return await showHistory(q, ctl);
    } catch (e) {
      if (e.name !== "AbortError") say("Your history did not load: " + e.message, true);
      return;
    }
  }
  const ask = !more && toggle.checked && !noAnswer.includes(type);
  params.set("answer", ask ? "1" : "0");
  if (more) params.set("n", String(more));
  say("Searching…");
  if (!more) waiting(ask);
  let answeredYet = Boolean(more);
  try {
    const res = await fetch("/search/results?" + params, { headers: { "${CSRF_HEADER}": csrf }, signal: ctl.signal, cache: "no-store" });
    if (res.status === 401) {
      return signedOut();
    }
    if (!res.ok) {
      const e = await res.json().catch(() => ({}));
      answerEl.hidden = true;
      out.replaceChildren();
      return say(e.error || "The search failed (HTTP " + res.status + ").", true);
    }
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += value;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const msg = JSON.parse(buf.slice(0, i));
        buf = buf.slice(i + 1);
        if (msg.results) showResults(msg);
        else if (msg.answer) {
          answeredYet = true;
          showAnswer(msg.answer);
        } else if ("unanswered" in msg) {
          answeredYet = true;
          answerEl.replaceChildren(el("p", "none", "No answer this time: " + msg.unanswered));
        }
      }
    }
    if (!answeredYet) answerEl.hidden = true;
  } catch (e) {
    if (e.name === "AbortError") return;
    answerEl.hidden = true;
    say("The search did not finish: " + e.message, true);
  }
}

form.addEventListener("submit", (e) => {
  e.preventDefault();
  go(true);
});
function fromAddress() {
  const params = new URLSearchParams(location.search);
  const asked = params.get("type");
  type = types.some((t) => t.id === asked) ? asked : types[0].id;
  input.value = params.get("q") || "";
  paintTabs();
}
window.addEventListener("popstate", () => {
  fromAddress();
  if (input.value.trim() || type === "history") go(false);
});

const start = new URLSearchParams(location.search);
if (start.has("ticket")) {
  start.delete("ticket");
  history.replaceState(null, "", "/search" + (start.size ? "?" + start : ""));
}
fromAddress();
input.focus();
if (!csrf) signedOut();
else if (input.value.trim() || type === "history") go(false);
`;

const HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "content-security-policy": `default-src 'none'; script-src ${cspHash(SCRIPT)}; style-src ${cspHash(STYLE)}; connect-src 'self'; img-src https: http: data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "cross-origin-opener-policy": "same-origin",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
};

function page(csrf: string, cookie?: string): Response {
  const types = [...Object.keys(AGENT_TYPES).filter((id) => !NOT_ON_PAGE.includes(id)).map((id) => ({ id, label: LABELS[id] ?? id[0]!.toUpperCase() + id.slice(1) })), { id: "history", label: "History" }];
  const doc = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"><title>Search</title><style>${STYLE}</style></head>`
    + `<body data-types="${html(JSON.stringify(types))}" data-noanswer="${html(JSON.stringify(NO_ANSWER))}" data-csrf="${html(csrf)}"><main>`
    + `<form id="form" role="search"><input id="q" type="search" name="q" aria-label="Search" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="search"></form>`
    + `<div class="bar"><div id="tabs" role="tablist" aria-label="What to search"></div><label class="toggle" title="A"><input id="answers" type="checkbox" aria-keyshortcuts="A">Answers</label></div>`
    + `<p id="status" role="status" aria-live="polite"></p><section id="answer" aria-label="Answer" aria-live="polite" hidden></section><div id="out" role="tabpanel"></div>`
    + `<p class="keys">Enter searches. / goes to the search box, 1 to 9 pick a tab and [ and ] step through them (with Option in the box), J and K move through results, A turns answers on or off.</p>`
    + `</main><script>${SCRIPT}</script></body></html>`;
  return new Response(doc, { headers: cookie ? { ...HEADERS, "set-cookie": cookie } : HEADERS });
}
