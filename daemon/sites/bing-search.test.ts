import { expect, test } from "bun:test";
import type { Invoke } from "../call.ts";
import { bingSearch, COLLECT } from "./bing-search.ts";
import { SiteKit } from "./kit.ts";

// Bing as Safari shows it: a site: query gets unrelated pages, any other
// query the pages below, from the site asked for and from elsewhere.
function bing() {
  const asked: string[] = [];
  const send: Invoke = async (tool, args) => {
    if (tool !== "search_page") throw new Error(`no ${tool} here`);
    const url = new URL(String(args.url));
    const q = url.searchParams.get("q") ?? "";
    asked.push(q);
    const results = q.includes("site:")
      ? [{ title: "Microsoft account", url: "https://account.microsoft.com/account", snippet: "" }]
      : [
          { title: "Limits", url: "https://openrouter.ai/docs/api_reference/limits", snippet: "" },
          { title: "Pricing", url: "https://openrouter.ai/pricing", snippet: "" },
          { title: "OpenRouter 429 fixes", url: "https://markaicode.com/errors/openrouter", snippet: "" },
        ];
    return { url: url.href, captcha: false, results };
  };
  return { asked, search: bingSearch(new SiteKit(send)) };
}

test("a site: search asks Bing for the host as words and keeps only that site's pages under its path", async () => {
  const { asked, search } = bing();
  expect(await search.search('site:openrouter.ai/docs "429" rate')).toEqual({
    query: 'site:openrouter.ai/docs "429" rate',
    start: 0,
    results: [{ title: "Limits", url: "https://openrouter.ai/docs/api_reference/limits", snippet: "" }],
  });
  expect(asked).toEqual(['openrouter.ai "429" rate']);
});

// The results page as the read sees it: one result and the pager already
// there. waits counts the read's pauses (sh.wait); nows is what
// performance.now answers in turn, the page's age in ms.
async function readPage(code: string, page: { search: string; nows: number[] }) {
  let waits = 0;
  const result = { querySelector: () => ({ href: "https://example.com/a", innerText: "Example result" }), innerText: "Example result\nhttps://example.com/a\nA snippet long enough to be kept as one." };
  const document = { body: { innerText: "" }, querySelector: (s: string) => (s.includes("b_pag") ? {} : null), querySelectorAll: () => [result] };
  const location = { href: `https://www.bing.com/search?q=x${page.search}`, search: `?q=x${page.search}` };
  const performance = { now: () => page.nows.shift() ?? 10_000 };
  const sh = { wait: async () => { waits++; } };
  const out = await new Function("sh", "document", "location", "performance", `return ${code}`)(sh, document, location, performance);
  return { waits, results: out.results };
}

const EXAMPLE = [{ title: "Example result", url: "https://example.com/a", snippet: "A snippet long enough to be kept as one." }];

test("a fresh results page with its pager is read at the first look, with no wait for a reload", async () => {
  expect(await readPage(COLLECT, { search: "", nows: [0] })).toEqual({ waits: 1, results: EXAMPLE });
});

// News, image and video searches load that kind's own page in Bing's tab.
// The images page rewrites its address to add first=1 as it loads, which
// ended a read in progress (11-30), so it is asked with it.
test("a news, image or video search loads that kind's Bing page and keeps a site: search to the site", async () => {
  const pages: string[] = [];
  const send: Invoke = async (tool, args) => {
    if (tool !== "search_page") throw new Error(`no ${tool} here`);
    const url = new URL(String(args.url));
    pages.push(`${url.pathname}?${url.searchParams.toString()}`);
    return { url: url.href, captcha: false, results: [
      { title: "Postgres 19 Is Out", url: "https://www.youtube.com/watch?v=1", snippet: "", site: "YouTube", duration: "8:48", age: "1 week ago" },
      { title: "Postgres 19 notes", url: "https://www.postgresql.org/about/news/19", snippet: "Released.", age: "9 days ago" },
    ] };
  };
  const search = bingSearch(new SiteKit(send));
  expect((await search.vertical("postgres 19", "videos")).results[0]).toEqual({ title: "Postgres 19 Is Out", url: "https://www.youtube.com/watch?v=1", snippet: "", site: "YouTube", duration: "8:48", age: "1 week ago" });
  expect((await search.vertical("postgres 19 site:postgresql.org", "news")).results.map((r) => r.url)).toEqual(["https://www.postgresql.org/about/news/19"]);
  await search.vertical("golden gate", "images");
  expect(pages).toEqual([
    "/videos/search?q=postgres+19&setlang=en-US",
    "/news/search?q=postgres+19+postgresql.org&setlang=en-US",
    "/images/search?q=golden+gate&setlang=en-US&first=1",
  ]);
});

test("complex boolean queries are simplified for Bing while ordinary queries keep their wording", async () => {
  const { asked, search } = bing();
  await search.search('("CuspAI" OR "BixBench") "chemistry"');
  await search.search("rent or buy a car");
  expect(asked).toEqual(["CuspAI BixBench chemistry", "rent or buy a car"]);
});
