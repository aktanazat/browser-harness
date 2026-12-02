// Bing Search for the REPL and web search: the organic results of a query,
// read off the results page the daemon loads in its own tab for Bing
// (search-tabs.ts), as google-search.ts reads Google's. On 11-08 Bing gave
// a useful result on 18 of 20 real agent queries (Google 16) with no bot
// check in 51 loads, so web-search.ts sends a search here when Google's
// turn is far off or Google asks for its human check.

import type { Busy } from "../search-tabs.ts";
import type { SiteKit } from "./kit.ts";
import { type SearchPage, type SearchResult, SearchBusy } from "./google-search.ts";
import { simplifyForBing } from "./query-match.ts";

const ORIGIN = "https://www.bing.com";
const PAGE_SIZE = 10;
const SITE = /(^|\s)site:(\S+)/gi;

function onSite(url: string, site: string): boolean {
  const u = URL.parse(url);
  if (!u) return false;
  const slash = site.indexOf("/");
  const host = slash < 0 ? site : site.slice(0, slash);
  const path = slash < 0 ? "" : site.slice(slash);
  const h = u.hostname.toLowerCase();
  return (h === host || h.endsWith(`.${host}`)) && u.pathname.startsWith(path);
}

type Collected = { url: string; captcha: boolean; results: SearchResult[] };

const QUIET_MS = 400;

// Runs in the results page (search-tabs.ts). Bing streams its organic
// results in after the page is readable: the read waits for the pager (the
// list's end), or for the count to hold steady. Result links go
// through Bing's /ck/a redirect, whose u parameter is "a1" and the address
// in base64url. Bing reloaded a results page as itself with rdr=1 in
// Ladybird (11-29), never in Safari's engine, which both browsers the
// harness drives use now.
export const COLLECT = `(async () => {
  const challenge = "#b_captcha, .b_captcha";
  const until = Date.now() + 6000;
  let last = -1, since = Date.now();
  while (Date.now() < until) {
    await (typeof sh === "undefined" ? new Promise((r) => setTimeout(r, 150)) : sh.wait(150));
    if (document.querySelector(challenge + ", #b_results > li.b_pag, #b_results > li.b_no")) break;
    const n = document.querySelectorAll("#b_results > li.b_algo").length;
    if (n !== last) { last = n; since = Date.now(); }
    else if (n > 0 && Date.now() - since >= ${QUIET_MS}) break;
  }
  const out = { url: location.href, captcha: !!document.querySelector(challenge), results: [] };
  if (out.captcha) return out;
  const seen = new Set();
  for (const li of document.querySelectorAll("#b_results > li.b_algo")) {
    const a = li.querySelector("h2 a[href]");
    if (!a) continue;
    let href = a.href;
    const u = URL.parse(href);
    if (u && /(^|\\.)bing\\.com$/.test(u.hostname) && u.pathname.startsWith("/ck/a")) {
      const enc = u.searchParams.get("u");
      if (enc && enc.startsWith("a1")) {
        let b = enc.slice(2).replace(/-/g, "+").replace(/_/g, "/");
        while (b.length % 4) b += "=";
        try { href = new TextDecoder().decode(Uint8Array.from(atob(b), (c) => c.charCodeAt(0))); } catch {}
      }
    }
    if (!/^https?:/.test(href) || seen.has(href)) continue;
    seen.add(href);
    const title = a.innerText.trim();
    if (!title) continue;
    const lines = li.innerText.split("\\n").map((l) => l.trim()).filter(Boolean);
    const after = lines.indexOf(title);
    const snippet = lines.slice(after + 1).filter((l) => l !== title && !/^https?:\\/\\//.test(l) && !l.includes(" › ") && l.length > 24).join(" ").slice(0, 600);
    out.results.push({ title, url: href, snippet });
  }
  return out;
})()`;

// Bing's news, image and video results pages, read the way COLLECT reads its
// web results: wait for the cards to stop arriving, up to 5 s,
// then take each card's own data. Measured on 11-30 in Harness Browser:
// news cards carry data-url, data-title and data-author, their age in a
// span's aria-label ("9 days ago"); image tiles a JSON m attribute (purl
// the page, murl the image, turl Bing's thumbnail, t the title); video
// cards a JSON mmeta (pgurl, turl) with the title, views, age, platform
// and channel as the lines of .mc_vtvc_meta.
const settle = (cards: string) => `
  const challenge = "#b_captcha, .b_captcha";
  const until = Date.now() + 5000;
  let last = -1, since = Date.now();
  while (Date.now() < until) {
    await (typeof sh === "undefined" ? new Promise((r) => setTimeout(r, 150)) : sh.wait(150));
    if (document.querySelector(challenge)) break;
    const n = document.querySelectorAll(${JSON.stringify(cards)}).length;
    if (n !== last) { last = n; since = Date.now(); }
    else if (n > 0 && Date.now() - since >= ${QUIET_MS}) break;
  }
  const out = { url: location.href, captcha: !!document.querySelector(challenge), results: [] };
  if (out.captcha) return out;
  const seen = new Set();
  const json = (text) => { try { return JSON.parse(text || "{}"); } catch { return {}; } };
  const https = (src) => !src ? undefined : src.startsWith("//") ? "https:" + src : /^https?:/.test(src) ? src : undefined;
  const hostOf = (url) => { try { return new URL(url).hostname.replace(/^www\\./, ""); } catch { return ""; } };
  const text = (node) => (node && node.innerText || "").trim();`;

export const NEWS_COLLECT = `(async () => {${settle("div.news-card.newsitem")}
  for (const card of document.querySelectorAll("div.news-card.newsitem")) {
    const url = card.dataset.url, title = (card.dataset.title || "").trim();
    if (!url || !/^https?:/.test(url) || !title || seen.has(url)) continue;
    seen.add(url);
    const age = [...card.querySelectorAll("span[aria-label]")].map((s) => s.getAttribute("aria-label")).find((l) => /\\bago$|^[A-Z][a-z]{2} \\d/.test(l || ""));
    const image = https((card.querySelector("img[data-src-hq]") || {}).getAttribute?.("data-src-hq"));
    out.results.push({ title, url, snippet: text(card.querySelector(".snippet")), site: (card.dataset.author || hostOf(url)).trim(), ...(age ? { age } : {}), ...(image ? { image } : {}) });
  }
  return out;
})()`;

export const IMAGES_COLLECT = `(async () => {${settle("a.iusc")}
  for (const a of document.querySelectorAll("a.iusc")) {
    const m = json(a.getAttribute("m"));
    const url = m.purl, image = https(m.murl);
    if (!url || !/^https?:/.test(url) || !image || seen.has(image)) continue;
    seen.add(image);
    const tile = a.closest("li") || a.parentElement;
    const size = text(tile && tile.querySelector(".img_info .nowrap")).replace(/\\s+/g, " ");
    const thumb = https(m.turl);
    out.results.push({ title: (m.t || m.desc || "").trim(), url, snippet: (m.desc && m.desc !== m.t ? m.desc : "").trim(), site: hostOf(url), image, ...(thumb ? { thumb } : {}), ...(/\\d+\\s*[×x]\\s*\\d+/.test(size) ? { size: size.match(/\\d+\\s*[×x]\\s*\\d+/)[0].replace(/\\s/g, "") } : {}) });
  }
  return out;
})()`;

export const VIDEOS_COLLECT = `(async () => {${settle("div.mc_vtvc")}
  for (const card of document.querySelectorAll("div.mc_vtvc")) {
    const m = json(card.getAttribute("mmeta"));
    const url = m.pgurl || m.murl, title = text(card.querySelector(".mc_vtvc_title"));
    if (!url || !/^https?:/.test(url) || !title || seen.has(url)) continue;
    seen.add(url);
    const lines = text(card.querySelector(".mc_vtvc_meta")).split("\\n").map((l) => l.trim()).filter((l) => l && l !== title);
    const views = lines.find((l) => /views?$/.test(l));
    const age = lines.find((l) => /\\bago$|^[A-Z][a-z]{2} \\d/.test(l));
    const rest = lines.filter((l) => l !== views && l !== age);
    const duration = text(card.querySelector(".mc_bc_rc, .vtbc .mc_bc"));
    const image = https(m.turl);
    out.results.push({ title, url, snippet: "", site: rest[0] || hostOf(url), ...(rest[1] ? { by: rest[1] } : {}), ...(views ? { views } : {}), ...(age ? { age } : {}), ...(/^\\d+(?::\\d\\d)+$/.test(duration) ? { duration } : {}), ...(image ? { image } : {}) });
  }
  return out;
})()`;

export type Vertical = "news" | "images" | "videos";
export const VERTICAL_PATHS: Record<Vertical, string> = { news: "/news/search", images: "/images/search", videos: "/videos/search" };
export const VERTICAL_COLLECT: Record<Vertical, string> = { news: NEWS_COLLECT, images: IMAGES_COLLECT, videos: VIDEOS_COLLECT };

export function bingSearch(kit: SiteKit) {
  return {
    // One page of organic results for query; limit caps the results kept.
    // With maxWait, a load that could not start within maxWait ms throws
    // SearchBusy (search-tabs.ts).
    async search(query: string, opts: { limit?: number; maxWait?: number } = {}): Promise<SearchPage> {
      const asked = query.trim();
      if (!asked) throw new Error("search needs a query");
      // Bing in Safari answers any site: query with unrelated pages (11-08:
      // dictionary and Microsoft account pages for site:github.com), so the
      // host goes in as words and the results are kept to the site here.
      const sites = [...asked.matchAll(SITE)].map((m) => m[2].toLowerCase().replace(/^https?:\/\//, ""));
      const q = simplifyForBing(asked.replace(SITE, (_, space: string, site: string) => `${space}${site.replace(/^https?:\/\//, "").split("/")[0]}`));
      // Bing keeps the language the last setlang chose in a cookie every
      // tab shares. After another task's searches set setlang=ru on 11-28,
      // English searches came back with Russian snippets.
      const url = `${ORIGIN}/search?q=${encodeURIComponent(q)}&setlang=en-US`;
      const got = (await kit.invoke("search_page", { url, ...(opts.maxWait === undefined ? {} : { maxWait: opts.maxWait }) })) as Collected | Busy;
      if ("busy" in got) throw new SearchBusy("Bing", got.busy.at, got.busy.stalled);
      if (got.captcha) throw new Error(`bing search is asking for a human check at ${got.url}`);
      const results = sites.length ? got.results.filter((r) => sites.some((site) => onSite(r.url, site))) : got.results;
      return { query: asked, start: 0, results: results.slice(0, opts.limit ?? PAGE_SIZE) };
    },
    // One page of news, image or video results, from the same tab and turn
    // as web results. A site: query keeps only that site's results.
    async vertical(query: string, kind: Vertical, opts: { limit?: number; maxWait?: number } = {}): Promise<SearchPage> {
      const asked = query.trim();
      if (!asked) throw new Error("search needs a query");
      const sites = [...asked.matchAll(SITE)].map((m) => m[2].toLowerCase().replace(/^https?:\/\//, ""));
      const q = simplifyForBing(asked.replace(SITE, (_, space: string, site: string) => `${space}${site.replace(/^https?:\/\//, "").split("/")[0]}`));
      // The images page rewrites its address to add first=1 as it loads,
      // which ends a read in progress (11-30); asked with it, it stays put.
      const url = `${ORIGIN}${VERTICAL_PATHS[kind]}?q=${encodeURIComponent(q)}&setlang=en-US${kind === "images" ? "&first=1" : ""}`;
      const got = (await kit.invoke("search_page", { url, ...(opts.maxWait === undefined ? {} : { maxWait: opts.maxWait }) })) as Collected | Busy;
      if ("busy" in got) throw new SearchBusy("Bing", got.busy.at, got.busy.stalled);
      if (got.captcha) throw new Error(`bing search is asking for a human check at ${got.url}`);
      const results = sites.length ? got.results.filter((r) => sites.some((site) => onSite(r.url, site))) : got.results;
      return { query: asked, start: 0, results: results.slice(0, opts.limit ?? PAGE_SIZE) };
    },
  };
}
