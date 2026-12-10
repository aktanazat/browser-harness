import { afterEach, expect, setSystemTime, test } from "bun:test";
import { feedPages, type FeedDeps, type NetEntry } from "./feed.ts";

const PAGE = "https://shop.example/widgets";
const rows = (from: number) => Array.from({ length: 3 }, (_, i) => ({ id: from + i, name: `Widget number ${from + i}` }));
const reply = (from: number) => JSON.stringify({ items: rows(from) });
const shown = [...rows(1), ...rows(4)].map((row) => row.name).join("\n");

// A shop whose page asked for two pages of its list, at the addresses
// given; fetches answer the next page and are recorded.
function shop(first: string, second: string) {
  const fetched: string[] = [];
  const entries: NetEntry[] = [
    { url: first, method: "GET", kind: "fetch", status: 200, t: 1, body: reply(1) },
    { url: second, method: "GET", kind: "fetch", status: 200, t: 2, body: reply(4) },
  ];
  const deps: FeedDeps = {
    entries: async () => entries,
    body: async (_tab, e) => ({ text: e.body ?? "", truncated: false, arriving: false }),
    pageUrl: async () => PAGE,
    pageText: async () => shown,
    scroll: async () => undefined,
    fetch: async (_tab, url) => {
      fetched.push(url);
      return { status: 200, url, type: "application/json", text: reply(7 + 3 * (fetched.length - 1)) };
    },
    save: async () => "/dev/null",
    sleep: async () => {},
  };
  return { deps, fetched };
}

test("net pages asks for the next page changing only the pager key", async () => {
  const { deps, fetched } = shop("https://shop.example/api/items?page=1&brand=nike&inStock=1", "https://shop.example/api/items?page=2&brand=nike&inStock=1");
  await feedPages(1, { pages: 1 }, deps);
  expect(fetched.map((url) => Object.fromEntries(new URL(url).searchParams))).toEqual([{ page: "3", brand: "nike", inStock: "1" }]);
});

// Until 12-02 net read at most 20 next pages a call; the call's 50 s is what bounds it.
test("net pages reads past 20 next pages when asked", async () => {
  const { deps, fetched } = shop("https://shop.example/api/items?page=1", "https://shop.example/api/items?page=2");
  await feedPages(1, { pages: 25 }, deps);
  expect(fetched).toHaveLength(25);
});

// Until 12-09 rows past 20,000 characters of JSON went to a file unless maxBytes was set.
test("net pages answers every row, past 20,000 characters too, and saves none", async () => {
  const { deps } = shop(`${PAGE}?page=1`, `${PAGE}?page=2`);
  const long = Array.from({ length: 3 }, (_, i) => ({ id: 7 + i, name: `Widget number ${7 + i}`, about: "x".repeat(10_000) }));
  deps.fetch = async (_tab, url) => ({ status: 200, url, type: "application/json", text: JSON.stringify({ items: long }) });
  let saves = 0;
  deps.save = async () => { saves++; return "/fixture/feed.jsonl"; };
  const result = await feedPages(1, { pages: 1 }, deps);
  expect(result).toMatchObject({ count: 9, rows: [...rows(1), ...rows(4), ...long] });
  expect(result).not.toHaveProperty("truncated");
  expect(saves).toBe(0);
});

test("net continues the selected filter, not a newer list sharing its endpoint", async () => {
  const { deps, fetched } = shop("https://shop.example/api/items?page=1&brand=nike&inStock=1", "https://shop.example/api/items?page=2&brand=nike&inStock=1");
  const base = await deps.entries(1);
  base.push(
    { ...base[0], url: "https://shop.example/api/items?page=1&brand=adidas&inStock=1", t: 3, body: reply(101) },
    { ...base[1], url: "https://shop.example/api/items?page=2&brand=adidas&inStock=1", t: 4, body: reply(104) },
  );
  for (const body of [undefined, 0]) {
    const result = await feedPages(1, { pages: 1, body }, deps);
    expect(result).toMatchObject({ observedRows: 6, rows: [...rows(1), ...rows(4), ...rows(7 + 3 * (fetched.length - 1))] });
    expect(Object.fromEntries(new URL(fetched.at(-1)!).searchParams)).toEqual({ page: "3", brand: "nike", inStock: "1" });
  }
});

test("conflicting same-page responses leave the selected feed readable without continuing", async () => {
  const { deps, fetched } = shop("https://shop.example/api/items?page=1&brand=nike", "https://shop.example/api/items?page=2&brand=nike");
  const entries = await deps.entries(1);
  entries.push({ ...entries[1], t: 3, body: reply(50) });
  const result = await feedPages(1, { pages: 1, body: 0 }, deps);
  expect(result).toMatchObject({ observedRows: 3, rows: rows(1), stopped: expect.stringContaining("could not verify") });
  expect(result).not.toHaveProperty("continue");
  expect(fetched).toEqual([]);
});

test("a request ID selects its feed even after another row takes its index", async () => {
  const { deps } = shop("https://shop.example/api/items?page=1", "https://shop.example/api/items?page=2");
  const entries = await deps.entries(1);
  const request = "req:fixture-1";
  entries[0].request = request;
  entries.unshift({ ...entries[0], request: "req:fixture-2", status: 404 });
  const result = await feedPages(1, { pages: 1, body: request }, deps);
  expect(result).toHaveProperty("rows.0", rows(1)[0]);
});

test("a filter that changes by one is not evidence of a pager", async () => {
  const { deps, fetched } = shop("https://shop.example/api/items?category=3&page=1", "https://shop.example/api/items?category=4&page=1");
  const result = await feedPages(1, { pages: 1, body: 0 }, deps);
  expect(result).toMatchObject({ observedRows: 3, rows: rows(1), stopped: expect.any(String) });
  expect(result).not.toHaveProperty("continue");
  expect(fetched).toEqual([]);
});

test("a next page with a different final query does not return unrelated rows", async () => {
  const { deps } = shop("https://shop.example/api/items?brand=nike&page=1", "https://shop.example/api/items?brand=nike&page=2");
  deps.fetch = async () => ({ status: 200, url: "https://shop.example/api/items?brand=adidas&page=3", text: reply(101) });
  const result = await feedPages(1, { pages: 1 }, deps);
  expect(result).toMatchObject({ rows: [...rows(1), ...rows(4)], stopped: expect.stringContaining("different list") });
  expect(result).not.toHaveProperty("continue");
});

test("an explicit next link can prove a continuation, but cannot change the filters", async () => {
  const { deps, fetched } = shop("https://shop.example/api/items?brand=nike&page=1", "https://shop.example/api/items?brand=adidas&page=1");
  const entries = await deps.entries(1);
  for (const brand of ["adidas", "nike"]) {
    entries[0].body = JSON.stringify({ items: rows(1), next: `?brand=${brand}&page=2` });
    const result = await feedPages(1, { pages: 1, body: 0 }, deps);
    if (brand === "adidas") {
      expect(result).toMatchObject({ rows: rows(1), stopped: expect.any(String) });
      expect(fetched).toEqual([]);
    } else {
      expect(result).toMatchObject({ rows: [...rows(1), ...rows(7)], pages: 1 });
      expect(fetched).toEqual(["https://shop.example/api/items?brand=nike&page=2"]);
    }
  }
});

test("a matching page number is insufficient if the nested filters changed", async () => {
  const addr = (variables: object) => `https://shop.example/api/items?variables=${encodeURIComponent(JSON.stringify(variables))}`;
  const { deps, fetched } = shop(addr({ page: 1, filters: { include: [] } }), addr({ page: 2, filters: {} }));
  const result = await feedPages(1, { pages: 1, body: 0 }, deps);
  expect(result).toMatchObject({ rows: rows(1), stopped: expect.any(String) });
  expect(fetched).toEqual([]);
});

test.each([["pageIndex", 1, 2, 3], ["from", 0, 3, 6]] as const)("a %s pager keeps repeated filter values and accepts a request clock", async (key, one, two, next) => {
  const t = 1_750_000_000_000;
  const addr = (value: number, clock: number) => `https://shop.example/api/items?color=red&color=blue&${key}=${value}&cb=${clock}`;
  const { deps, fetched } = shop(addr(one, t), addr(two, t + 2_000));
  const entries = await deps.entries(1);
  entries[0].t = t + 10;
  entries[1].t = t + 2_010;
  entries[0].ms = entries[1].ms = 10;
  entries.push({ ...entries[0], url: addr(one, t + 4_000), t: t + 4_010, body: reply(50) });
  const result = await feedPages(1, { pages: 1, body: 0 }, deps);
  expect(result).toMatchObject({ rows: [...rows(1), ...rows(4), ...rows(7)] });
  expect(fetched).toEqual([addr(next, t + 2_000)]);
});

test.each([
  ["an endpoint that marks what it lists as seen", "https://shop.example/api/items?page=1&markSeen=1", "https://shop.example/api/items?page=2&markSeen=1"],
  ["a signed address", "https://shop.example/api/items?page=1&sig=abc123", "https://shop.example/api/items?page=2&sig=abc123"],
  ["an address the net log cut short", `https://shop.example/api/items?ids=${"x".repeat(480)}&page=1…`, `https://shop.example/api/items?ids=${"x".repeat(480)}&page=2…`],
])("net pages never asks again for %s", async (_name, first, second) => {
  const { deps, fetched } = shop(first, second);
  await expect(feedPages(1, { pages: 1 }, deps)).rejects.toThrow(/none of the JSON the page fetched holds rows the page shows/);
  expect(fetched).toEqual([]);
});

test.each([false, true])("a failed feed save does not consume the next batch, final=%s", async (final) => {
  const { deps, fetched } = shop(`${PAGE}?page=1`, `${PAGE}?page=2`);
  deps.fetch = async (_tab, url) => {
    fetched.push(url);
    const page = Number(new URL(url).searchParams.get("page"));
    return { status: 200, url, text: final && page === 5 ? '{"items":[]}' : reply(3 * page - 2) };
  };
  deps.save = async () => { throw new Error("fixture could not save"); };
  const first = await feedPages(1, { pages: 1 }, deps) as { continue: string };
  const more = { pages: final ? 2 : 1, continue: first.continue };
  await expect(feedPages(1, { ...more, maxBytes: 1 }, deps)).rejects.toThrow("fixture could not save");
  const retried = await feedPages(1, more, deps);
  expect(retried).toHaveProperty("rows", rows(10));
  if (final) {
    expect(retried).not.toHaveProperty("continue");
    await expect(feedPages(1, more, deps)).rejects.toThrow(/continue handle/);
  } else {
    expect(retried).toHaveProperty("continue", first.continue);
    expect(await feedPages(1, more, deps)).toHaveProperty("rows", rows(13));
  }
  expect(fetched.map((url) => Number(new URL(url).searchParams.get("page")))).toEqual(final ? [3, 4, 5, 4, 5] : [3, 4, 4, 5]);
});

test("another continuation cannot read past an undelivered feed batch", async () => {
  const { deps, fetched } = shop(`${PAGE}?page=1`, `${PAGE}?page=2`);
  const entered = Promise.withResolvers<void>();
  const saved = Promise.withResolvers<string>();
  deps.save = async () => { entered.resolve(); return saved.promise; };
  const first = await feedPages(1, { pages: 1 }, deps) as { continue: string };
  const more = { pages: 1, continue: first.continue };
  const delivering = feedPages(1, { ...more, maxBytes: 1 }, deps);
  await entered.promise;
  try {
    await expect(feedPages(1, more, deps)).rejects.toThrow(/already reading/);
    expect(fetched.map((url) => new URL(url).searchParams.get("page"))).toEqual(["3", "4"]);
  } finally {
    saved.resolve("/fixture/feed.jsonl");
    await delivering;
  }
  expect(await feedPages(1, more, deps)).toHaveProperty("rows", rows(13));
});

afterEach(() => setSystemTime());

// A shop whose list ends: page 6 has no rows.
function endingShop() {
  const { deps, fetched } = shop(`${PAGE}?page=1`, `${PAGE}?page=2`);
  deps.fetch = async (_tab, url) => {
    fetched.push(url);
    const page = Number(new URL(url).searchParams.get("page"));
    return { status: 200, url, text: page >= 6 ? '{"items":[]}' : reply(3 * page - 2) };
  };
  return { deps, fetched };
}

// Until 12-09 a continue without pages read one page.
test("a continue without pages reads every page to the list's end", async () => {
  const { deps, fetched } = endingShop();
  const first = await feedPages(1, { pages: 1 }, deps) as { continue: string };
  const rest = await feedPages(1, { continue: first.continue }, deps);
  expect(rest).toMatchObject({ pages: 2, rows: [...rows(10), ...rows(13)], ended: expect.stringContaining("no rows") });
  expect(fetched.map((url) => new URL(url).searchParams.get("page"))).toEqual(["3", "4", "5", "6"]);
});

// Until 12-09 a call that ran out of its 50 s gave no continue handle.
test("a call that runs out of its time answers a continue handle that reads on", async () => {
  const { deps } = endingShop();
  const fetch = deps.fetch;
  let now = Date.UTC(2026, 11, 9, 12);
  setSystemTime(now);
  deps.fetch = async (tab, url) => { now += 30_000; setSystemTime(now); return fetch(tab, url); };
  const first = await feedPages(1, { pages: 10 }, deps) as { continue?: string; paused?: string; rows: unknown[] };
  expect(first.paused).toContain("50 s ran out");
  expect(first.continue).toEqual(expect.any(String));
  const rest = await feedPages(1, { continue: first.continue }, deps);
  expect(rest).toHaveProperty("rows.0", rows(13)[0]);
});

test("a page the site rate-limits answers a continue handle to read on after the wait", async () => {
  const { deps } = endingShop();
  const fetch = deps.fetch;
  let limited = true;
  deps.fetch = async (tab, url) => {
    if (limited) { limited = false; return { status: 429, url, headers: [["Retry-After", "30"]] }; }
    return fetch(tab, url);
  };
  const first = await feedPages(1, { pages: 1 }, deps) as { continue?: string; paused?: string };
  expect(first.paused).toContain("HTTP 429, retry after 30");
  expect(await feedPages(1, { pages: 1, continue: first.continue }, deps)).toHaveProperty("rows", rows(7));
});

// Until 12-09 a handle ran out after 10 minutes idle.
test("a continue handle still reads on after an hour", async () => {
  const { deps } = endingShop();
  setSystemTime(Date.UTC(2026, 11, 9, 12));
  const first = await feedPages(1, { pages: 1 }, deps) as { continue: string };
  setSystemTime(Date.UTC(2026, 11, 9, 13));
  expect(await feedPages(1, { pages: 1, continue: first.continue }, deps)).toHaveProperty("rows", rows(10));
});

// Until 12-09 only the last 12 eligible requests were looked at.
test("the list's request is found behind more than 12 later JSON requests", async () => {
  const { deps } = shop(`${PAGE}?page=1`, `${PAGE}?page=2`);
  const entries = await deps.entries(1);
  for (let i = 0; i < 15; i++) entries.push({ url: `https://shop.example/api/other${i}`, method: "GET", kind: "fetch", status: 200, t: 10 + i, body: '{"config":[{"flag":"unrelated setting"}]}' });
  expect(await feedPages(1, { pages: 1 }, deps)).toHaveProperty("rows.6", rows(7)[0]);
});

// Until 12-09 the error named the first 5.
test("a feed that cannot be read names every request it refused", async () => {
  const { deps } = shop(`${PAGE}?page=1`, `${PAGE}?page=2`);
  const entries = await deps.entries(1);
  entries.splice(0, entries.length, ...Array.from({ length: 7 }, (_, i) => ({ url: `https://shop.example/api/list${i}?sig=abc`, method: "GET", kind: "fetch", status: 200, t: i, body: reply(1) })));
  const error = await feedPages(1, { pages: 1 }, deps).catch((e: Error) => e.message);
  for (let i = 0; i < 7; i++) expect(error).toContain(`/api/list${i}: its query carries a signed`);
});

// Until 12-09 a path past 500 characters was refused.
test("a feed whose path is past 500 characters is read", async () => {
  const path = `${PAGE}/${"seg/".repeat(130)}list`;
  const { deps, fetched } = shop(`${path}?page=1`, `${path}?page=2`);
  await feedPages(1, { pages: 1 }, deps);
  expect(fetched).toEqual([`${path}?page=3`]);
});
