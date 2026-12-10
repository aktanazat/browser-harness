import { expect, test } from "bun:test";
import type { Invoke } from "../call.ts";
import { bingSearch, COLLECT, NEWS_COLLECT } from "./bing-search.ts";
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

// Until 12-09 a search without limit kept the first 10 of the results Bing had rendered.
test("a search without limit answers every result on the page, and a limit still cuts", async () => {
  const results = Array.from({ length: 15 }, (_, i) => ({ title: `Result ${i}`, url: `https://example.com/${i}`, snippet: "" }));
  const search = bingSearch(new SiteKit(async (tool, args) => ({ url: String(args.url), captcha: false, results })));
  expect((await search.search("example results")).results).toHaveLength(15);
  expect((await search.search("example results", { limit: 4 })).results).toHaveLength(4);
});

async function readPage(code: string, batch: (ms: number) => number, pager = false) {
  let elapsed = 0;
  const result = (part: string) => ({
    querySelector: () => ({ href: `https://example.com/${part}`, innerText: "Example result" }),
    innerText: `Example result\nhttps://example.com/${part}\nA snippet long enough to be kept as one.`,
    dataset: { url: `https://example.com/${part}`, title: "Example result" },
    querySelectorAll: () => [],
  });
  const rows = [result("a"), result("b")];
  const document = { querySelector: (s: string) => (pager && s.includes("b_pag") ? {} : null), querySelectorAll: () => rows.slice(0, batch(elapsed)) };
  const location = { href: "https://www.bing.com/search?q=x" };
  const clock = { now: () => elapsed };
  const sh = { wait: async (ms: number) => { elapsed += ms; } };
  const out = await new Function("sh", "document", "location", "Date", `return ${code}`)(sh, document, location, clock);
  return { elapsed, results: out.results as { url: string }[] };
}

const EXAMPLE = [{ title: "Example result", url: "https://example.com/a", snippet: "A snippet long enough to be kept as one." }];

test("a fresh results page with its pager is read at the first look, with no wait for a reload", async () => {
  expect(await readPage(COLLECT, () => 1, true)).toEqual({ elapsed: 0, results: EXAMPLE });
});

test.each([["web", COLLECT], ["news", NEWS_COLLECT]])("Bing %s collection keeps staggered results and finishes when their list is quiet", async (_kind, collector) => {
  const { elapsed, results } = await readPage(collector, (ms) => ms < 150 ? 0 : ms < 450 ? 1 : 2);
  expect(results.map(({ url }) => url)).toEqual(["https://example.com/a", "https://example.com/b"]);
  expect(elapsed).toBeLessThanOrEqual(900);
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
