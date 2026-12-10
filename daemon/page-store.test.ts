import { afterAll, expect, setSystemTime, test } from "bun:test";
import { Database } from "bun:sqlite";
import { closeSync, mkdtempSync, openSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tryLock } from "./flock.ts";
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

test("a find without a limit answers every matching page with its whole stored text and title, past 200,000 characters too", () => {
  const title = `Quillwort survey ${"of the northern ponds ".repeat(30)}`;
  const text = `quillwort ${"spore count by pond ".repeat(15_000)}`;
  const urls = Array.from({ length: 5 }, (_, i) => `https://quillwort.example.test/survey/${i}`);
  for (const url of urls) expect(store.put({ url, title, text, source: "read" })).toBe(true);
  const found = store.find("quillwort spore");
  expect(found.map((p) => p.url).sort()).toEqual(urls);
  for (const page of found) expect(page).toMatchObject({ title, excerpt: text });
  expect(store.get(urls[0])?.text.length).toBe(text.length);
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

test("daemon maintenance converts a legacy WAL cache in a separate process and preserves its searches", async () => {
  const home = mkdtempSync(join(tmpdir(), "page-store-maintenance-"));
  const directory = join(home, ".local/share/browser-harness/page-store");
  const path = join(directory, "pages.sqlite");
  try {
    const pages = new PageStore(directory);
    const address = "https://example.com/observatory";
    pages.put({ url: address, title: "Observatory", text: "The observatory has a new telescope.", source: "reader" });
    pages.saveSearch("observatory", "bing", [{ title: "Observatory", url: address, snippet: "A new telescope." }]);
    pages.put({ url: "https://example.com/expired", title: "Old", text: "Disused observatory.", source: "reader" });
    pages.close();
    const legacy = new Database(path);
    try {
      legacy.exec("PRAGMA journal_mode=DELETE; PRAGMA auto_vacuum=NONE; VACUUM; PRAGMA journal_mode=WAL;");
      legacy.query("UPDATE pages SET readAt=0 WHERE url=?").run("https://example.com/expired");
      expect(legacy.query("PRAGMA auto_vacuum").get()).toEqual({ auto_vacuum: 0 });
    } finally { legacy.close(); }

    const worker = Bun.spawn([process.execPath, "-e",
      `import { startPageCacheMaintenance } from ${JSON.stringify(join(import.meta.dir, "page-store.ts"))}; startPageCacheMaintenance();`], {
      env: { ...process.env, HOME: home }, stdout: "ignore", stderr: "pipe",
    });
    const [status, diagnostics] = await Promise.all([worker.exited, new Response(worker.stderr).text()]);
    expect(diagnostics).toBe("");
    expect(status).toBe(0);
    const migrated = new Database(path, { readonly: true });
    try {
      expect(migrated.query("PRAGMA auto_vacuum").get()).toEqual({ auto_vacuum: 2 });
      expect(migrated.query("SELECT url FROM pages").all()).toEqual([{ url: address }]);
    } finally { migrated.close(); }
    const reopened = new PageStore(directory);
    try {
      expect(reopened.find("new telescope")).toMatchObject([{ url: address, title: "Observatory" }]);
      expect(reopened.searched("observatory", 86_400_000)?.results.map(({ url }) => url)).toEqual([address]);
    } finally { reopened.close(); }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("maintenance reports a WAL checkpoint held by a reader and can finish once the reader ends", async () => {
  const home = mkdtempSync(join(tmpdir(), "page-store-reader-"));
  const directory = join(home, ".local/share/browser-harness/page-store");
  const path = join(directory, "pages.sqlite");
  const pages = new PageStore(directory);
  const reader = new Database(path);
  try {
    pages.put({ url: "https://example.com/before", title: "Before", text: "Saved before the reader.", source: "reader" });
    reader.exec("BEGIN;");
    expect(reader.query("SELECT count(*) AS total FROM pages").get()).toEqual({ total: 1 });
    pages.put({ url: "https://example.com/during", title: "During", text: "Saved during the read.", source: "reader" });
    const worker = () => Bun.spawn([process.execPath, join(import.meta.dir, "page-store.ts")], {
      env: { ...process.env, HOME: home }, stdout: "ignore", stderr: "inherit",
    }).exited;
    expect(await worker()).toBe(75);
    expect(statSync(`${path}-wal`).size).toBeGreaterThan(0);
    reader.exec("COMMIT;");
    expect(await worker()).toBe(0);
    expect(statSync(`${path}-wal`).size).toBe(0);
    expect(reader.query("SELECT count(*) AS total FROM pages").get()).toEqual({ total: 2 });
  } finally {
    reader.close();
    pages.close();
    rmSync(home, { recursive: true, force: true });
  }
}, { timeout: 8_000 });

test("maintenance exits 0 cleanly without contending when another worker holds maintenance.lock", async () => {
  const home = mkdtempSync(join(tmpdir(), "page-store-lock-"));
  const directory = join(home, ".local/share/browser-harness/page-store");
  const pages = new PageStore(directory);
  const lockFd = openSync(join(directory, "maintenance.lock"), "a", 0o600);
  try {
    pages.put({ url: "https://example.com/locked", title: "Locked", text: "Page body during concurrent maintenance lock.", source: "reader" });
    expect(await tryLock(lockFd)).toBe(true);
    const worker = Bun.spawn([process.execPath, join(import.meta.dir, "page-store.ts")], {
      env: { ...process.env, HOME: home }, stdout: "ignore", stderr: "pipe",
    });
    const [status, diagnostics] = await Promise.all([worker.exited, new Response(worker.stderr).text()]);
    expect(diagnostics).toBe("");
    expect(status).toBe(0);
  } finally {
    closeSync(lockFd);
    pages.close();
    rmSync(home, { recursive: true, force: true });
  }
});
