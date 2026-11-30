// The harness as a search API for any app on this Mac: web search through
// the daemon's own Google and Bing tabs (sites/web-search.ts) and page
// reads, in the request and answer shapes of the search APIs apps already
// take a key for. Each provider's shape lives under its own prefix, so an
// app's base-URL setting picks it: /brave, /tavily, /exa, /serpapi, /jina,
// /firecrawl; /v1 is the harness's own. Every route needs the local key
// (keyFile), sent the way that provider sends its key.

import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { failureOf, HarnessError } from "./failures.ts";
import { callTool } from "./tools.ts";
import type { SearchResult } from "./sites/google-search.ts";

const KEY_FILE = join(homedir(), ".local/share/browser-harness/search-api-key");
const READ_MAX = 20_000;
const FETCH_MS = 8_000;
// A plain read with less text than this, or one that asks for script, is
// read in Harness Browser instead.
const THIN = 400;
const SCRIPT_WALL = /enable javascript|javascript is (?:required|disabled)|please turn on javascript|requires javascript/i;
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0.1 Safari/605.1.15";

// The local key, made once, 0600, outside the repository.
export function apiKey(file = KEY_FILE): string {
  if (!existsSync(file)) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    try {
      writeFileSync(file, `${randomBytes(24).toString("hex")}\n`, { flag: "wx", mode: 0o600 });
    } catch (e) {
      if (!(e instanceof Error) || !("code" in e) || e.code !== "EEXIST") throw e;
    }
  }
  chmodSync(file, 0o600);
  return readFileSync(file, "utf8").trim();
}

function sentKey(req: Request, url: URL, body: Record<string, unknown> | undefined): string | undefined {
  const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.get("authorization") ?? "")?.[1];
  const given = bearer ?? req.headers.get("x-subscription-token") ?? req.headers.get("x-api-key") ?? url.searchParams.get("api_key") ?? (typeof body?.api_key === "string" ? body.api_key : undefined);
  return given?.trim() || undefined;
}

function keyMatches(given: string | undefined, key: string): boolean {
  if (given === undefined) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(key);
  return a.length === b.length && timingSafeEqual(a, b);
}

export type Hit = { title: string; url: string; site: string; snippet: string };
export type Searched = { query: string; engine: string; results: Hit[]; notes: string[]; ms: number };
export type Read = { url: string; title: string; text: string; via: "plain" | "browser"; ms: number; truncated?: true };

const siteOf = (url: string) => URL.parse(url)?.hostname.replace(/^www\./, "") ?? "";
const hit = (r: SearchResult): Hit => ({ title: r.title, url: r.url, site: siteOf(r.url), snippet: r.snippet });

let kitPromise: Promise<{ search(q: string, o: { limit?: number }): Promise<{ engine: string; results: SearchResult[]; notes: string[] }> }> | undefined;

// The daemon's own search: its tools called in process. Site modules load
// on first use, as the CLI and MCP server never need them.
function searcher() {
  kitPromise ??= (async () => {
    const [{ SiteKit }, { webSearch }] = await Promise.all([import("./sites/kit.ts"), import("./sites/web-search.ts")]);
    return webSearch(new SiteKit((tool, args) => callTool(tool, args, false, false)));
  })();
  return kitPromise;
}

export async function search(query: string, limit = 10): Promise<Searched> {
  const t = Date.now();
  const found = await (await searcher()).search(query, { limit: Math.max(1, Math.min(10, limit)) });
  return { query, engine: found.engine, results: found.results.map(hit), notes: found.notes, ms: Date.now() - t };
}

// ---- reading a page ----

const tags = (names: string): Record<string, true> => Object.fromEntries(names.split(" ").map((n) => [n, true]));
const SKIP = tags("script style noscript template svg nav header footer aside form iframe button select canvas dialog");
const BLOCK = tags("p div section article main br tr pre blockquote figcaption dd dt table ul ol");

// The readable text of an HTML document: title, then the main or article
// region when it holds most of the words, else the body, with headings as
// markdown and list items as bullets; scripts, navigation, and chrome out.
export async function htmlText(html: string): Promise<{ title: string; text: string }> {
  let title = "";
  let inTitle = false;
  let skip = 0;
  let main = 0;
  const all: string[] = [];
  const mainParts: string[] = [];
  const push = (s: string) => {
    all.push(s);
    if (main > 0) mainParts.push(s);
  };
  const rewriter = new HTMLRewriter()
    .on("title", { element(e) { inTitle = true; e.onEndTag(() => { inTitle = false; }); }, text(t) { if (inTitle) title += t.text; } })
    .on("*", {
      element(e) {
        const tag = e.tagName.toLowerCase();
        if (SKIP[tag] || e.getAttribute("aria-hidden") === "true" || e.hasAttribute("hidden")) {
          if (e.selfClosing || e.removed) return;
          try {
            e.onEndTag(() => { skip--; });
            skip++;
          } catch {
            // a void element (img, input) has no end tag and nothing inside
          }
          return;
        }
        if (tag === "main" || tag === "article" || e.getAttribute("role") === "main") {
          main++;
          e.onEndTag(() => { main--; });
        }
        if (skip > 0) return;
        if (/^h[1-6]$/.test(tag)) push(`\n\n${"#".repeat(Number(tag[1]))} `);
        else if (tag === "li") push("\n- ");
        else if (BLOCK[tag]) push("\n");
        else if (tag === "a" || tag === "td" || tag === "th") push(" ");
        if (/^h[1-6]$/.test(tag) || tag === "p") e.onEndTag(() => { if (skip === 0) push("\n"); });
      },
      text(t) {
        if (skip === 0 && !inTitle && t.text) push(t.text);
      },
    });
  await rewriter.transform(new Response(html)).text();
  const tidy = (parts: string[]) => parts.join("").replace(/[ \t\r\f\v]+/g, " ").replace(/ *\n */g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  const body = tidy(all);
  const region = tidy(mainParts);
  return { title: decode(title.trim()), text: decode(region.length >= body.length * 0.4 && region.length >= THIN ? region : body) };
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " " };
function decode(s: string): string {
  return s.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (m, e: string) =>
    e[0] === "#" ? String.fromCodePoint(e[1] === "x" || e[1] === "X" ? Number.parseInt(e.slice(2), 16) : Number(e.slice(1))) : ENTITIES[e.toLowerCase()] ?? m);
}

function cut(text: string, max: number): { text: string; truncated?: true } {
  return text.length <= max ? { text } : { text: text.slice(0, max), truncated: true };
}

// A page's text: one plain request first, the way most pages answer
// fastest; a page that is not HTML text, answers thin, or asks for script
// is read in Harness Browser (map), which runs its scripts with the
// owner's cookies.
export async function read(url: string, max = READ_MAX): Promise<Read> {
  const t = Date.now();
  const u = URL.parse(url);
  if (!u || !/^https?:$/.test(u.protocol)) throw new HarnessError("invalid_argument", "read needs an http or https address");
  try {
    const res = await fetch(u.href, { redirect: "follow", headers: { "user-agent": UA, accept: "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5" }, signal: AbortSignal.timeout(FETCH_MS) });
    const type = res.headers.get("content-type") ?? "";
    if (res.ok && /text\/html|application\/xhtml/.test(type)) {
      const { title, text } = await htmlText(await res.text());
      if (text.length >= THIN && !SCRIPT_WALL.test(text.slice(0, 2000))) return { url: res.url, title, via: "plain", ms: Date.now() - t, ...cut(text, max) };
    } else if (res.ok && /^text\/(plain|markdown)|application\/json/.test(type)) {
      return { url: res.url, title: "", via: "plain", ms: Date.now() - t, ...cut(await res.text(), max) };
    }
  } catch {
    // the browser read below answers for it
  }
  const mapped = (await callTool("map", { urls: [u.href], maxBytes: max }, false, false)) as { pages?: { url?: string; value?: { title?: string; text?: string; url?: string }; error?: string }[] };
  const page = mapped.pages?.[0];
  if (!page?.value) throw new HarnessError("unavailable", `could not read ${u.href}${page?.error ? `: ${page.error}` : ""}`);
  return { url: page.value.url ?? u.href, title: page.value.title ?? "", via: "browser", ms: Date.now() - t, ...cut(page.value.text ?? "", max) };
}

// The top results' text with the search, read at once.
export async function withText(found: Searched, count: number, max: number): Promise<(Hit & { text?: string; error?: string })[]> {
  return Promise.all(found.results.map(async (r, i) => {
    if (i >= count) return r;
    try {
      return { ...r, text: (await read(r.url, max)).text };
    } catch (e) {
      return { ...r, error: e instanceof Error ? e.message : String(e) };
    }
  }));
}

// ---- HTTP ----

const json = (v: unknown, status = 200, headers: Record<string, string> = {}) => Response.json(v, { status, headers });

function problem(e: unknown): Response {
  const f = failureOf(e);
  if (f.code === "rate_limited") {
    const at = e instanceof HarnessError && e.detail && typeof e.detail === "object" && "resetAt" in e.detail ? Number(e.detail.resetAt) : Date.now() + 5000;
    return json({ error: f.message }, 429, { "retry-after": String(Math.max(1, Math.ceil((at - Date.now()) / 1000))) });
  }
  return json({ error: f.message }, f.code === "invalid_argument" ? 400 : 502);
}

const PREFIXES = ["/v1/", "/brave/", "/tavily/", "/exa/", "/serpapi/", "/jina/", "/firecrawl/"];
export const isApiPath = (path: string) => PREFIXES.some((p) => path.startsWith(p));

const num = (v: unknown, d: number) => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : d);

export async function apiRoute(req: Request, url: URL, key = apiKey()): Promise<Response> {
  let body: Record<string, unknown> | undefined;
  if (req.method === "POST") {
    try { body = (await req.json()) as Record<string, unknown>; } catch { return json({ error: "bad json" }, 400); }
  }
  if (!keyMatches(sentKey(req, url, body), key)) return json({ error: "invalid or missing API key" }, 401);
  const p = url.pathname;
  const q = url.searchParams;
  try {
    // the harness's own
    if (p === "/v1/search") {
      const found = await search(String(q.get("q") ?? body?.q ?? ""), num(q.get("count") ?? body?.count, 10));
      const n = num(q.get("read") ?? body?.read, 0);
      return json(n > 0 ? { ...found, results: await withText(found, n, num(q.get("max") ?? body?.max, READ_MAX)) } : found);
    }
    if (p === "/v1/read") return json(await read(String(q.get("url") ?? body?.url ?? ""), num(q.get("max") ?? body?.max, READ_MAX)));
    // Brave Search API: GET /res/v1/web/search?q=&count=
    if (p === "/brave/res/v1/web/search") {
      const found = await search(q.get("q") ?? "", num(q.get("count"), 10));
      return json({ type: "search", query: { original: found.query }, web: { type: "search", results: found.results.map((r) => ({ type: "search_result", title: r.title, url: r.url, description: r.snippet, meta_url: { hostname: r.site } })) } });
    }
    // Tavily: POST /search {query, max_results, include_raw_content}
    if (p === "/tavily/search") {
      const found = await search(String(body?.query ?? ""), num(body?.max_results, 5));
      const rows = body?.include_raw_content ? await withText(found, found.results.length, READ_MAX) : found.results;
      return json({ query: found.query, answer: null, images: [], results: rows.map((r, i) => ({ title: r.title, url: r.url, content: r.snippet, score: 1 - i / Math.max(rows.length, 1), raw_content: "text" in r ? r.text ?? null : null })), response_time: found.ms / 1000 });
    }
    if (p === "/tavily/extract") {
      const urls = Array.isArray(body?.urls) ? body.urls.map(String) : typeof body?.urls === "string" ? [body.urls] : [];
      type Outcome = { url: string; read?: Read; error?: string };
      const done = await Promise.all(urls.map((u): Promise<Outcome> => read(u).then((r) => ({ url: u, read: r }), (e: unknown) => ({ url: u, error: e instanceof Error ? e.message : String(e) }))));
      return json({ results: done.flatMap((d) => (d.read ? [{ url: d.read.url, raw_content: d.read.text }] : [])), failed_results: done.flatMap((d) => (d.read ? [] : [{ url: d.url, error: d.error }])) });
    }
    // Exa: POST /search {query, numResults, contents: {text}}, POST /contents {urls|ids}
    if (p === "/exa/search") {
      const found = await search(String(body?.query ?? ""), num(body?.numResults, 10));
      const wantText = !!(body?.contents && typeof body.contents === "object" && "text" in body.contents) || body?.text === true;
      const rows = wantText ? await withText(found, found.results.length, READ_MAX) : found.results;
      return json({ requestId: crypto.randomUUID(), resolvedSearchType: "keyword", results: rows.map((r) => ({ id: r.url, url: r.url, title: r.title, ...("text" in r && r.text !== undefined ? { text: r.text } : {}), summary: r.snippet })) });
    }
    if (p === "/exa/contents") {
      const urls = [...(Array.isArray(body?.urls) ? body.urls : []), ...(Array.isArray(body?.ids) ? body.ids : [])].map(String);
      const done = await Promise.all(urls.map((u) => read(u).then((r) => ({ id: u, url: r.url, title: r.title, text: r.text }), () => null)));
      return json({ requestId: crypto.randomUUID(), results: done.filter(Boolean) });
    }
    // SerpAPI: GET /search.json?q=&num=
    if (p === "/serpapi/search.json" || p === "/serpapi/search") {
      const found = await search(q.get("q") ?? "", num(q.get("num"), 10));
      return json({ search_metadata: { status: "Success", total_time_taken: found.ms / 1000 }, search_parameters: { q: found.query, engine: "google" }, organic_results: found.results.map((r, i) => ({ position: i + 1, title: r.title, link: r.url, displayed_link: r.site, snippet: r.snippet, source: r.site })) });
    }
    // Jina Reader: GET /r/<url>
    if (p.startsWith("/jina/r/")) {
      const target = decodeURIComponent(p.slice("/jina/r/".length)) + url.search;
      const r = await read(target);
      return new Response(`Title: ${r.title}\n\nURL Source: ${r.url}\n\nMarkdown Content:\n${r.text}\n`, { headers: { "content-type": "text/plain; charset=utf-8" } });
    }
    // Firecrawl: POST /v1/scrape {url}
    if (p === "/firecrawl/v1/scrape" || p === "/firecrawl/v2/scrape") {
      const r = await read(String(body?.url ?? ""));
      return json({ success: true, data: { markdown: r.text, metadata: { title: r.title, sourceURL: r.url, url: r.url, statusCode: 200 } } });
    }
    return json({ error: `no route ${p}` }, 404);
  } catch (e) {
    return problem(e);
  }
}
