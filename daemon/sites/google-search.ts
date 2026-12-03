// Google Search for the REPL and web search.

import { rateLimited } from "../failures.ts";
import type { Limit } from "../pace.ts";
import type { Busy } from "../search-tabs.ts";
import type { SiteKit } from "./kit.ts";

const ORIGIN = "https://www.google.com";
const PAGE_SIZE = 10;
// The longest a search waits for its load to start, and for a check its tab ticked to pass: some MCP clients end a call
// at 60 s, and the load and its read take seconds more.
export const MAX_WAIT_MS = 45_000;

// site: the result's host (for a Google result whose url is a sealed Google link, the host Google prints above its title).
export type SearchResult = {
  title: string;
  url: string;
  snippet: string;
  site?: string;
  image?: string;
  thumb?: string;
  age?: string;
  by?: string;
  // What tells this result from others when its address does not: every
  // text in a conversation shares the conversation's link.
  key?: string;
  views?: string;
  duration?: string;
  size?: string;
};
export type SearchPage = { query: string; start: number; results: SearchResult[]; nextStart?: number };

// A search engine's human check that stayed after the search ticked it, solvable in the search tab it shows in.
export class HumanCheck extends Error {
  constructor(readonly engine: string, readonly url: string, readonly tab: number) {
    super(`${engine} search is asking for a human check at ${url} in tab ${tab}; solve it in that tab with real_input (tick the box, or press, hold or drag as the check needs: browser guide reference bot checks), then search again`);
  }
}

// A search an engine's tab could not take within its maxWait (search-tabs.ts)
export class SearchBusy extends Error {
  constructor(readonly engine: string, readonly at: number, readonly stalled?: number) {
    super(stalled === undefined ? `${engine} is busy with other searches until ${new Date(at).toISOString()}` : `Safari has not loaded ${engine}'s results since ${new Date(stalled).toISOString()}`);
  }
}

// tab: the search tab, when the page is a check (search-tabs.ts).
type Collected = { url: string; results: SearchResult[]; next: string | null } & ({ captcha: false } | { captcha: true; tab: number });

// Runs in the results page (search-tabs.ts).
export const COLLECT = `(() => {
  const captcha = /^\\/sorry(?:\\/|$)/.test(location.pathname) || !!document.querySelector("form#captcha-form, form[action^='/sorry/']");
  const out = { url: location.href, captcha, results: [], next: null };
  if (captcha) return out;
  const unsealed = (link) => {
    const plain = link.hostname === "www.google.com" && link.pathname === "/url" ? new URL(link.href).searchParams.get("q") || new URL(link.href).searchParams.get("url") : null;
    return plain && /^https?:\\/\\//.test(plain) ? plain : link.href;
  };
  const hostOf = (cite) => { try { return /^https?:\\/\\//.test(cite) ? new URL(cite).hostname.replace(/^www\\./, "") : ""; } catch { return ""; } };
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
    const site = [...block.querySelectorAll("cite")].map((c) => hostOf(c.innerText.split(" ")[0])).find(Boolean) ?? "";
    out.results.push({ title, url: unsealed(link), snippet, ...(site ? { site } : {}) });
  }
  const next = document.querySelector("a#pnnext");
  out.next = next ? next.href : null;
  return out;
})()`;

export function googleSearch(kit: SiteKit) {
  return {
    // One page of organic results for query; start is Google's page offset (0, 10, 20, ...) and nextStart in the answer is the start.
    async search(query: string, opts: { limit?: number; start?: number; maxWait?: number } = {}): Promise<SearchPage> {
      const q = query.trim();
      if (!q) throw new Error("search needs a query");
      const start = Math.max(0, Math.floor(opts.start ?? 0));
      const limit = opts.limit ?? PAGE_SIZE;
      const url = `${ORIGIN}/search?q=${encodeURIComponent(q)}${start ? `&start=${start}` : ""}`;
      const held = (await kit.invoke("pace", { do: "held", host: ORIGIN })) as Limit | null;
      if (held) throw rateLimited(held.host, held.resetAt, held.guessed);
      const got = (await kit.invoke("search_page", { url, ...(opts.maxWait === undefined ? {} : { maxWait: opts.maxWait }) })) as Collected | Busy;
      if ("busy" in got) throw new SearchBusy("Google", got.busy.at, got.busy.stalled);
      if (got.captcha) throw new HumanCheck("Google", got.url, got.tab);
      const nextStart = got.next ? Number(new URL(got.next).searchParams.get("start")) : NaN;
      const results = got.results.slice(0, limit);
      return { query: q, start, results, ...(Number.isFinite(nextStart) ? { nextStart } : {}) };
    },
  };
}
