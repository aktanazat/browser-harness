// Google Search for the REPL and web search: the organic results of a
// query, read off the results page the daemon loads in its own tab for
// Google (search-tabs.ts), so Google sees the owner's normal Safari
// session. Google flags bursts of queries: its results pages load one at a
// time, SEARCH_GAP_MS apart (search-tabs.ts), and a query that lands on its
// "unusual traffic" page throws, since only the owner can pass that check,
// in Safari.

import { rateLimited } from "../failures.ts";
import type { Limit } from "../pace.ts";
import type { Busy } from "../search-tabs.ts";
import type { SiteKit } from "./kit.ts";

const ORIGIN = "https://www.google.com";
const PAGE_SIZE = 10;
// How long every Google search, from any agent or session, rests after one
// meets its human check: the check shows in the one Google tab they all
// load in (search-tabs.ts), where the owner or an agent passes it.
export const GOOGLE_REST_MS = 10 * 60_000;

export type SearchResult = { title: string; url: string; snippet: string };
export type SearchPage = { query: string; start: number; results: SearchResult[]; nextStart?: number };

// Google's "unusual traffic" page, solvable in the tab it shows in.
export class HumanCheck extends Error {
  constructor(readonly url: string) {
    super(`google search is asking for a human check (its "unusual traffic" page) at ${url}; open that tab and solve it (browser guide reference bot checks), and every Google search rests 10 minutes meanwhile`);
  }
}

// A search an engine's tab could not take within its maxWait
// (search-tabs.ts): when to ask again, and since when Safari has not
// loaded that engine's results, when that is why.
export class SearchBusy extends Error {
  constructor(readonly engine: string, readonly at: number, readonly stalled?: number) {
    super(stalled === undefined ? `${engine} is busy with other searches until ${new Date(at).toISOString()}` : `Safari has not loaded ${engine}'s results since ${new Date(stalled).toISOString()}`);
  }
}

type Collected = { url: string; captcha: boolean; results: SearchResult[]; next: string | null };

// Runs in the results page (search-tabs.ts). Organic results carry
// data-rpos; the title is the h3 inside a link; the snippet is the block's
// text after the title and source lines, minus Google's own "Read more"
// and "Missing: …" notes. Class names churn, so none are used.
export const COLLECT = `(() => {
  const captcha = /^\\/sorry(?:\\/|$)/.test(location.pathname) || !!document.querySelector("form#captcha-form, form[action^='/sorry/']");
  const out = { url: location.href, captcha, results: [], next: null };
  if (captcha) return out;
  const seen = new Set();
  for (const block of document.querySelectorAll("#rso div[data-rpos], #search div[data-rpos]")) {
    if (block.parentElement.closest("div[data-rpos]")) continue;
    const h3 = block.querySelector("h3");
    const link = h3 && h3.closest("a[href]");
    if (!link || !/^https?:/.test(link.href) || seen.has(link.href)) continue;
    seen.add(link.href);
    const lines = block.innerText.split("\\n").map((l) => l.trim()).filter(Boolean);
    const title = h3.innerText.trim();
    const after = lines.indexOf(title);
    const snippet = lines.slice(after + 1).filter((l) => !/^https?:\\/\\//.test(l) && !l.startsWith(link.hostname) && l.length > 24 && !/^\\d+ days? ago$/.test(l) && !/^Missing: /.test(l)).map((l) => l.replace(/\\s*Read more$/, "")).join(" ").slice(0, 600);
    out.results.push({ title, url: link.href, snippet });
  }
  const next = document.querySelector("a#pnnext");
  out.next = next ? next.href : null;
  return out;
})()`;

// Harness Browser's Google links each go through /goto?url=<sealed> (or
// /url?…), which hides the page's address from the agent and costs it a
// hop through Google. /url carries the address in q or url; /goto answers
// one plain request with a redirect to it (130 ms on 11-30), so all of a
// page's links resolve at once. A link that does not resolve in
// RESOLVE_MS stays as Google gave it.
const RESOLVE_MS = 1500;
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0.1 Safari/605.1.15";

async function destination(href: string): Promise<string> {
  const u = URL.parse(href);
  if (!u || u.hostname !== "www.google.com" || !["/goto", "/url"].includes(u.pathname)) return href;
  const plain = u.searchParams.get("q") ?? u.searchParams.get("url");
  if (plain && /^https?:\/\//.test(plain)) return plain;
  try {
    const res = await fetch(href, { redirect: "manual", headers: { "user-agent": UA }, signal: AbortSignal.timeout(RESOLVE_MS) });
    const to = res.status >= 300 && res.status < 400 ? URL.parse(res.headers.get("location") ?? "") : null;
    // Google's own pages (its check, consent) are not the result's address.
    return to && /^https?:$/.test(to.protocol) && !/(?:^|\.)google\.[a-z.]+$/.test(to.hostname) ? to.href : href;
  } catch {
    return href;
  }
}

export function googleSearch(kit: SiteKit) {
  return {
    // One page of organic results for query; start is Google's page
    // offset (0, 10, 20, ...) and nextStart in the answer is the start of
    // the page after it, when there is one. limit caps the results kept.
    // With maxWait, a load that could not start within maxWait ms throws
    // SearchBusy. While Google rests after its check, the search fails at
    // once with rate_limited.
    async search(query: string, opts: { limit?: number; start?: number; maxWait?: number } = {}): Promise<SearchPage> {
      const q = query.trim();
      if (!q) throw new Error("search needs a query");
      const start = Math.max(0, Math.floor(opts.start ?? 0));
      const limit = opts.limit ?? PAGE_SIZE;
      const url = `${ORIGIN}/search?q=${encodeURIComponent(q)}${start ? `&start=${start}` : ""}`;
      const rest = (await kit.invoke("pace", { do: "held", host: ORIGIN })) as Limit | null;
      if (rest) throw rateLimited(rest.host, rest.resetAt, rest.guessed);
      const got = (await kit.invoke("search_page", { url, ...(opts.maxWait === undefined ? {} : { maxWait: opts.maxWait }) })) as Collected | Busy;
      if ("busy" in got) throw new SearchBusy("Google", got.busy.at, got.busy.stalled);
      if (got.captcha) {
        await kit.invoke("pace", { do: "hold", host: ORIGIN, until: Date.now() + GOOGLE_REST_MS });
        throw new HumanCheck(got.url);
      }
      const nextStart = got.next ? Number(new URL(got.next).searchParams.get("start")) : NaN;
      const results = await Promise.all(got.results.slice(0, limit).map(async (r) => ({ ...r, url: await destination(r.url) })));
      return { query: q, start, results, ...(Number.isFinite(nextStart) ? { nextStart } : {}) };
    },
  };
}
