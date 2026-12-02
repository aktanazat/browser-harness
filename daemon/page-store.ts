// A local, searchable store of public pages agents have read and of the
// result lists their web searches got, so a search can answer from pages
// already read, with no browser, and still answer when every engine fails.
// Only public text goes in: pages an agent fetched anonymously (omp's read
// of a URL) and search result lists. Signed-in Safari reads stay in
// browser memory (browser-memory.ts), which has its own consent and expiry.

import { Database } from "bun:sqlite";
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { publicHostname } from "./browser-memory-public.ts";
import type { Tool } from "./tools.ts";

const DIRECTORY = join(homedir(), ".local/share/browser-harness/page-store");
const DATABASE = "pages.sqlite";
const MAINTENANCE_BUSY = 75;
const RETRY_IDLE_MS = 10_000;
let retryMaintenance: (() => void) | undefined;
let retryTimer: ReturnType<typeof setTimeout> | undefined;

function scheduleRetryMaintenance(): void {
  if (!retryMaintenance) return;
  clearTimeout(retryTimer);
  retryTimer = setTimeout(() => {
    retryTimer = undefined;
    retryMaintenance?.();
  }, RETRY_IDLE_MS);
  retryTimer.unref();
}

// A page's text kept, at most; past it the page is cut.
const TEXT_MAX = 200_000;
// Pages kept, newest read first; older ones are dropped on the next put.
// Replaying 2,628 searches of 11-01..08 against the pages read before each:
// 20,000 pages (337 MB) gave 13.4% of them a page already read, 10,000
// (177 MB) 12.8%, 5,000 (97 MB) 10.5%.
const PAGES_MAX = 10_000;
// Result lists kept, newest first.
const SEARCHES_MAX = 5_000;
const KEEP_MS = 30 * 24 * 60 * 60 * 1000;
const MAINTENANCE_WRITES = 64;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS pages (id INTEGER PRIMARY KEY, url TEXT NOT NULL UNIQUE, title TEXT NOT NULL, text TEXT NOT NULL, source TEXT NOT NULL, readAt INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS pages_read ON pages(readAt);
CREATE VIRTUAL TABLE IF NOT EXISTS pages_fts USING fts5(title, text, content='pages', content_rowid='id', tokenize='unicode61 remove_diacritics 2');
CREATE TRIGGER IF NOT EXISTS pages_ai AFTER INSERT ON pages BEGIN INSERT INTO pages_fts(rowid, title, text) VALUES (new.id, new.title, new.text); END;
CREATE TRIGGER IF NOT EXISTS pages_ad AFTER DELETE ON pages BEGIN INSERT INTO pages_fts(pages_fts, rowid, title, text) VALUES ('delete', old.id, old.title, old.text); END;
CREATE TRIGGER IF NOT EXISTS pages_au AFTER UPDATE ON pages BEGIN INSERT INTO pages_fts(pages_fts, rowid, title, text) VALUES ('delete', old.id, old.title, old.text); INSERT INTO pages_fts(rowid, title, text) VALUES (new.id, new.title, new.text); END;
CREATE TABLE IF NOT EXISTS searches (query TEXT PRIMARY KEY, engine TEXT NOT NULL, results TEXT NOT NULL, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS searches_at ON searches(at);
`;

export type StoredResult = { title: string; url: string; snippet: string };
export type PageHit = { url: string; title: string; readAt: number; excerpt: string };

const IP_HOST = /^(?:\[.*\]|\d+\.\d+\.\d+\.\d+\.*)$/;
// Query keys that carry a credential: a link with one is someone's access.
const SECRET_KEY = /^(?:.*token|.*key|sig|signature|x-amz-.*|x-goog-.*|code|auth|session|password|secret)$/i;

// The address a public page is kept under: no fragment, no tracking
// parameters. Undefined for a page that is not public, so nothing private
// reaches the store whoever calls it.
function canonicalUrl(raw: string): string | undefined {
  const url = URL.parse(raw);
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password || IP_HOST.test(url.hostname) || !publicHostname(url.hostname)) return undefined;
  url.hash = "";
  const keys = [...url.searchParams.keys()];
  if (keys.some((key) => SECRET_KEY.test(key))) return undefined;
  for (const key of keys) if (/^(utm_\w+|fbclid|gclid|srsltid|mc_cid|mc_eid)$/i.test(key)) url.searchParams.delete(key);
  return url.href;
}

// A query as searches are kept under: lower case, spacing collapsed.
export function searchKey(query: string): string {
  return query.trim().replace(/\s+/g, " ").toLowerCase();
}

// A web query's words as an FTS5 match: every word, quoted, so operators
// and punctuation are text; search operators (site:, after:) are dropped.
export function matchOf(query: string): string | undefined {
  const words = query
    .split(/\s+/)
    .filter((w) => !/^-|^\w+:/.test(w))
    .flatMap((w) => w.match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter((w) => w.length > 1 && !/^(or|and|the|a|an|of|to|in|for|on|with|is|how|what)$/i.test(w));
  return words.length ? [...new Set(words.map((w) => w.toLowerCase()))].map((w) => `"${w}"`).join(" ") : undefined;
}

const hostName = (url: URL) => url.hostname.replace(/\.$/, "");

function siteOf(query: string): { host: string; path: string } | undefined {
  const found = /(?:^|\s)site:([^\s]*)/i.exec(query);
  if (!found) return;
  const raw = found[1];
  const authority = raw.replace(/^https?:\/\//i, "").split("/", 1)[0];
  const url = authority && !/[?#%]/.test(authority) && !raw.includes("\\") &&
    URL.parse(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  if (!url || url.username || url.password || url.search || url.hash ||
      !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/.test(hostName(url))) {
    throw new Error("site: needs a hostname and, optionally, a path");
  }
  if (/(?:^|\s)site:/i.test(query.slice(found.index + found[0].length))) throw new Error("name just one site: filter");
  return { host: hostName(url), path: url.pathname.replace(/\/+$/, "") };
}

function addressOnSite(raw: string, host: string, path: string): number {
  const url = URL.parse(raw);
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) return 0;
  const name = hostName(url);
  return Number((name === host || name.endsWith(`.${host}`)) &&
    (!path || url.pathname === path || url.pathname.startsWith(`${path}/`)));
}

function pruneCache(db: Database, now: number): void {
  db.transaction(() => {
    db.query("DELETE FROM pages WHERE readAt < ?").run(now - KEEP_MS);
    db.query("DELETE FROM searches WHERE at < ?").run(now - KEEP_MS);
    db.query("DELETE FROM pages WHERE id IN (SELECT id FROM pages ORDER BY readAt DESC, id DESC LIMIT -1 OFFSET ?)").run(PAGES_MAX);
    db.query("DELETE FROM searches WHERE query IN (SELECT query FROM searches ORDER BY at DESC LIMIT -1 OFFSET ?)").run(SEARCHES_MAX);
  }).immediate();
}

export class PageStore {
  private readonly db: Database;
  private writesUntilMaintenance = MAINTENANCE_WRITES;

  constructor(private readonly directory = DIRECTORY) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const folder = lstatSync(directory);
    if (!folder.isDirectory() || folder.isSymbolicLink()) throw new Error("the page store needs a private regular directory");
    chmodSync(directory, 0o700);
    const path = join(directory, DATABASE);
    if (!existsSync(path)) {
      try { closeSync(openSync(path, "wx", 0o600)); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    this.db = new Database(path, { readwrite: true, strict: true });
    try {
      this.db.exec("PRAGMA busy_timeout=250; PRAGMA auto_vacuum=INCREMENTAL; PRAGMA journal_mode=WAL; PRAGMA journal_size_limit=8388608; PRAGMA synchronous=NORMAL;");
      this.db.exec(SCHEMA);
      this.db.function("address_on_site", { deterministic: true }, addressOnSite);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private maintain(now: number): void {
    if (this.writesUntilMaintenance <= 1) {
      pruneCache(this.db, now);
      this.writesUntilMaintenance = MAINTENANCE_WRITES;
    } else {
      this.writesUntilMaintenance--;
    }
    if (this.directory === DIRECTORY) scheduleRetryMaintenance();
  }

  put(page: { url: string; title: string; text: string; source: string; readAt?: number }): boolean {
    const url = canonicalUrl(page.url);
    const text = page.text.slice(0, TEXT_MAX);
    const now = Date.now();
    const readAt = page.readAt ?? now;
    if (!url || !text.trim() || readAt < now - KEEP_MS) return false;
    this.db.query("INSERT INTO pages(url,title,text,source,readAt) VALUES(?,?,?,?,?) ON CONFLICT(url) DO UPDATE SET title=excluded.title, text=excluded.text, source=excluded.source, readAt=excluded.readAt WHERE excluded.readAt >= pages.readAt")
      .run(url, page.title.slice(0, 500), text, page.source, readAt);
    this.maintain(now);
    return true;
  }

  // Pages whose title or text has every word of query, best first, each
  // with the part of its text around the words; with site:, only pages at
  // that site.
  find(query: string, limit = 3): PageHit[] {
    const site = siteOf(query);
    const match = matchOf(query);
    if (!match) return [];
    return this.db.query<PageHit, [string, number, string | null, string | null, string | null, number]>(
      "SELECT p.url, p.title, p.readAt, snippet(pages_fts, 1, '', '', ' … ', 32) AS excerpt FROM pages_fts JOIN pages p ON p.id = pages_fts.rowid WHERE pages_fts MATCH ? AND p.readAt >= ? AND (? IS NULL OR address_on_site(p.url, ?, ?)) ORDER BY bm25(pages_fts, 4.0, 1.0) LIMIT ?",
    ).all(match, Date.now() - KEEP_MS, site?.host ?? null, site?.host ?? null, site?.path ?? null, limit);
  }

  get(url: string): { url: string; title: string; text: string; readAt: number } | undefined {
    const key = canonicalUrl(url);
    if (!key) return undefined;
    return this.db.query<{ url: string; title: string; text: string; readAt: number }, [string, number]>("SELECT url, title, text, readAt FROM pages WHERE url = ? AND readAt >= ?").get(key, Date.now() - KEEP_MS) ?? undefined;
  }

  // The results a search for query got, if no older than maxAge ms.
  searched(query: string, maxAge: number): { engine: string; results: StoredResult[]; at: number } | undefined {
    const row = this.db.query<{ engine: string; results: string; at: number }, [string, number]>("SELECT engine, results, at FROM searches WHERE query = ? AND at >= ?").get(searchKey(query), Date.now() - Math.min(maxAge, KEEP_MS));
    return row ? { engine: row.engine, results: JSON.parse(row.results) as StoredResult[], at: row.at } : undefined;
  }

  saveSearch(query: string, engine: string, results: StoredResult[]): void {
    if (!results.length) return;
    const now = Date.now();
    this.db.query("INSERT INTO searches(query,engine,results,at) VALUES(?,?,?,?) ON CONFLICT(query) DO UPDATE SET engine=excluded.engine, results=excluded.results, at=excluded.at")
      .run(searchKey(query), engine, JSON.stringify(results), now);
    this.maintain(now);
  }

  close(): void {
    this.db.close();
  }
}

async function compactCache(): Promise<void> {
  const path = join(DIRECTORY, DATABASE);
  const folder = lstatSync(DIRECTORY, { throwIfNoEntry: false });
  if (!folder?.isDirectory() || folder.isSymbolicLink()) return;
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (!file?.isFile() || file.isSymbolicLink() || file.nlink !== 1) return;
  const lockPath = join(DIRECTORY, "maintenance.lock");
  const lockInfo = lstatSync(lockPath, { throwIfNoEntry: false });
  if (lockInfo?.isSymbolicLink()) return;
  const lockFd = openSync(lockPath, "a", 0o600);
  try {
    const { tryLock } = await import("./flock.ts");
    if (!(await tryLock(lockFd))) return;
    const db = new Database(path, { readwrite: true, strict: true });
    try {
      db.exec("PRAGMA busy_timeout=3000;");
      pruneCache(db, Date.now());
      const mode = db.query<{ auto_vacuum: number }, []>("PRAGMA auto_vacuum").get()?.auto_vacuum;
      db.exec("PRAGMA auto_vacuum=INCREMENTAL;");
      if (mode === 0) db.exec("VACUUM;");
      else db.exec("PRAGMA incremental_vacuum;");
      const checkpoint = db.query<{ busy: number }, []>("PRAGMA wal_checkpoint(TRUNCATE)").get();
      if (checkpoint?.busy) process.exitCode = MAINTENANCE_BUSY;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "SQLITE_BUSY") process.exitCode = MAINTENANCE_BUSY;
      else throw error;
    } finally {
      db.close();
    }
  } finally {
    closeSync(lockFd);
  }
}

if (import.meta.main) await compactCache();

export function startPageCacheMaintenance(): () => Promise<void> {
  let child: ReturnType<typeof Bun.spawn> | undefined;
  const compact = () => {
    if (child || !existsSync(join(DIRECTORY, DATABASE))) return;
    clearTimeout(retryTimer);
    retryTimer = undefined;
    retryMaintenance = undefined;
    const current = child = Bun.spawn([process.execPath, import.meta.path], { stdout: "ignore", stderr: "ignore" });
    void current.exited.then((status) => {
      if (child !== current) return;
      child = undefined;
      if (status === MAINTENANCE_BUSY) retryMaintenance = compact;
      else if (status !== 0) console.warn("[browser-harness] could not compact the public page cache");
    });
  };
  const timer = setInterval(compact, 7 * 24 * 60 * 60 * 1000).unref();
  compact();
  return async () => {
    clearInterval(timer);
    clearTimeout(retryTimer);
    retryTimer = undefined;
    retryMaintenance = undefined;
    const current = child;
    if (!current) return;
    child = undefined;
    current.kill("SIGTERM");
    await current.exited;
  };
}

let store: PageStore | undefined;
const opened = () => (store ??= new PageStore());

const str = (value: unknown, name: string) => {
  if (typeof value !== "string" || !value) throw new Error(`pages needs ${name}`);
  return value;
};

export const PAGES_TOOL: Tool = {
  desc: "The local store of public pages agents read and of web search result lists (page-store.ts): put, find, get, searched, save_search.",
  params: {
    do: { type: "string", enum: ["put", "find", "get", "searched", "save_search"] },
    url: { type: "string" },
    title: { type: "string" },
    text: { type: "string" },
    source: { type: "string", description: "put: where the text came from" },
    readAt: { type: "number", description: "put: epoch ms the page was read" },
    query: { type: "string" },
    limit: { type: "number" },
    maxAge: { type: "number", description: "searched: ms" },
    engine: { type: "string" },
    results: { type: "array", items: { type: "object" } },
  },
  required: ["do"],
  hidden: true,
  run: async (a) => {
    const pages = opened();
    switch (a.do) {
      case "put":
        return { stored: pages.put({ url: str(a.url, "url"), title: typeof a.title === "string" ? a.title : "", text: str(a.text, "text"), source: str(a.source, "source"), ...(typeof a.readAt === "number" ? { readAt: a.readAt } : {}) }) };
      case "find":
        return { pages: pages.find(str(a.query, "query"), typeof a.limit === "number" ? a.limit : 3) };
      case "get":
        return pages.get(str(a.url, "url")) ?? null;
      case "searched":
        return pages.searched(str(a.query, "query"), typeof a.maxAge === "number" ? a.maxAge : 3_600_000) ?? null;
      case "save_search": {
        const results = Array.isArray(a.results) ? a.results.filter((r): r is StoredResult => !!r && typeof r === "object" && typeof r.title === "string" && typeof r.url === "string" && typeof r.snippet === "string") : [];
        pages.saveSearch(str(a.query, "query"), str(a.engine, "engine"), results);
        return { ok: true };
      }
      default:
        throw new Error("pages do must be put, find, get, searched, or save_search");
    }
  },
};
