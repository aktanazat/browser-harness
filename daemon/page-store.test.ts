import { afterAll, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PageStore } from "./page-store.ts";

const dir = mkdtempSync(join(tmpdir(), "page-store-"));
const store = new PageStore(dir);
afterAll(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

// A search is answered from pages agents read only when a page has every
// word of it, and a site: search only from pages at that site; on 11-08
// a query's site: was dropped and any site's page answered it.
test("a find returns pages with every word of the query, at the site: it names", () => {
  store.put({ url: "https://openrouter.ai/docs/api-reference/errors?utm_source=x#429", title: "Errors", text: "A 429 status means you hit the rate limit for the model.", source: "read" });
  store.put({ url: "https://news.example.com/openrouter-rate", title: "OpenRouter rate limits", text: "Users report 429 rate limit errors on OpenRouter.", source: "read" });
  store.put({ url: "https://openrouter.ai/docs/quickstart", title: "Quickstart", text: "Send your first request.", source: "read" });
  expect(store.find("site:openrouter.ai/docs 429 rate").map((p) => p.url)).toEqual(["https://openrouter.ai/docs/api-reference/errors"]);
  expect(store.find("429 rate limit").map((p) => p.url).sort()).toEqual(["https://news.example.com/openrouter-rate", "https://openrouter.ai/docs/api-reference/errors"]);
  expect(store.find("site:github.com 429 rate")).toEqual([]);
});

test("site filters match complete host labels and optional path segments", () => {
  const fixture = [
    "https://docs.example.test/guide/start",
    "https://api.docs.example.test/guide",
    "https://docs.example.test:8443/guide",
    "https://docs.example.test/guidebook",
    "https://docs.example.test.extra.test/guide",
    "https://notdocs.example.test/guide",
    "https://elsewhere.example.test/path/.docs.example.test/guide",
  ];
  for (const url of fixture) expect(store.put({ url, title: "Solstice fixture", text: "solstice redwood", source: "read" })).toBe(true);
  expect(store.find("site:https://DOCS.example.test/guide solstice", 20).map(({ url }) => url).sort()).toEqual(fixture.slice(0, 3).sort());
  expect(store.find("site:docs.example.test solstice", 20).map(({ url }) => url).sort()).toEqual(fixture.slice(0, 4).sort());
  for (const filter of ["%", "do_s.example.test", "docs.example.test?token=fixture", "docs.example.test@elsewhere.example.test", ""]) {
    expect(() => store.find(`site:${filter} solstice`)).toThrow("site: needs a hostname");
  }
});

// Every omp session on the Mac sees what the store holds, so a page from
// this Mac's network or a link carrying a credential never goes in.
test("pages on private addresses or with a credential in the link are refused", () => {
  const text = "zebracrossing private page text";
  for (const url of ["http://100.101.102.103:8080/", "http://aktans-ipad:8000/logs", "http://[fd7a:115c:a1e0::1]:8080/", "http://app.localhost:3000/", "http://router.lan/", "http://localhost./", "http://router.home.arpa./", "https://device.tailnet.ts.net./", "https://bucket.s3.amazonaws.com/i.pdf?X-Amz-Signature=abc", "https://maps.googleapis.com/maps/api/geocode/json?address=Davis&key=AIza"]) {
    expect(store.put({ url, title: "Private", text, source: "read" })).toBe(false);
  }
  expect(store.find("zebracrossing")).toEqual([]);
});

test("expired cached pages and searches are not returned between maintenance writes", () => {
  const now = Date.now();
  const url = "https://retention.example.test/expired";
  try {
    setSystemTime(now);
    store.put({ url, title: "Retention fixture", text: "distinctive retention fixture", source: "read" });
    store.saveSearch("retention fixture", "example", [{ url, title: "Retention fixture", snippet: "distinctive retention fixture" }]);
    expect(store.get(url)?.url).toBe(url);
    expect(store.find("distinctive retention").map(p => p.url)).toEqual([url]);
    expect(store.searched("retention fixture", Infinity)?.results[0].url).toBe(url);
    setSystemTime(now + 31 * 24 * 60 * 60 * 1000);
    expect(store.get(url)).toBeUndefined();
    expect(store.find("distinctive retention")).toEqual([]);
    expect(store.searched("retention fixture", Infinity)).toBeUndefined();
  } finally {
    setSystemTime();
  }
});
