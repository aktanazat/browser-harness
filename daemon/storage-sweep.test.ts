import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sweepAgentStorage, topHost } from "./storage-sweep.ts";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 10, 23);

// A WebKit string: 32-bit length, 1 for Latin-1, the characters.
const text = (s: string) => Buffer.concat([Buffer.from(Uint32Array.of(s.length).buffer), Buffer.of(1), Buffer.from(s, "latin1")]);
// The ClientOrigin WebKit writes: top origin, then client origin, each with
// no port.
const origin = (top: string, client = top) => Buffer.concat([text("https"), text(top), Buffer.of(0), text("https"), text(client), Buffer.of(0)]);

// An origin folder as Safari keeps one, its LocalStorage last written
// daysAgo before NOW and its storage last opened openedDaysAgo before NOW;
// extra adds the other stores a folder may hold.
function folder(data: string, bucket: string, name: string, top: string, daysAgo: number, opts: { extra?: string[]; client?: string; openedDaysAgo?: number } = {}): string {
  const dir = join(data, bucket, name);
  mkdirSync(join(dir, "LocalStorage"), { recursive: true });
  for (const store of opts.extra ?? []) mkdirSync(join(dir, store));
  writeFileSync(join(dir, "origin"), origin(top, opts.client ?? top));
  const db = join(dir, "LocalStorage", "localstorage.sqlite3");
  writeFileSync(db, "");
  const at = (days: number) => (NOW - days * DAY) / 1000;
  for (const path of [db, join(dir, "LocalStorage")]) utimesSync(path, at(daysAgo), at(daysAgo));
  utimesSync(join(dir, "origin"), at(opts.openedDaysAgo ?? daysAgo), at(opts.openedDaysAgo ?? daysAgo));
  return dir;
}

test("an origin folder's top host is read from the file WebKit writes, a third-party frame's under the site that embedded it", () => {
  expect([topHost(origin("platform.experientiallabs.ai")), topHost(origin("news.example", "ads.tracker.example")), topHost(Buffer.of(5, 0, 0))]).toEqual(["platform.experientiallabs.ai", "news.example", undefined]);
});

// 11-23: 4,850 origins, nearly all from agents' browsing, made each
// navigation to a site with no cookies wait 650-1,300 ms.
test("the sweep removes LocalStorage only agents' sites wrote and left a week, and keeps his sites, recent use, and other stores", () => {
  const data = mkdtempSync(join(tmpdir(), "storage-sweep-"));
  try {
    writeFileSync(join(data, "salt"), "");
    const agents = folder(data, "a", "1", "research.example", 10);
    const agentsFrame = folder(data, "a", "2", "research.example", 10, { client: "cdn.example" });
    const his = folder(data, "b", "1", "mail.his.example", 30);
    const hisOtherHost = folder(data, "b", "2", "www.his.example", 30);
    const written = folder(data, "c", "1", "fresh.example", 3);
    const opened = folder(data, "c", "2", "reader.example", 30, { openedDaysAgo: 2 });
    const indexed = folder(data, "d", "1", "app.example", 30, { extra: ["IndexedDB"] });
    const result = sweepAgentStorage({ now: NOW, data, hosts: {
      agent: new Map(["research.example", "fresh.example", "reader.example", "app.example", "mail.his.example"].map(host => [host, NOW - 31 * DAY])),
      user: new Set(["his.example"]),
    } });
    expect({
      result,
      gone: [agents, agentsFrame].map(existsSync),
      kept: [his, hisOtherHost, written, opened, indexed].map(existsSync),
      left: readdirSync(data).sort(),
    }).toEqual({ result: { removed: 2, kept: 5 }, gone: [false, false], kept: [true, true, true, true, true], left: ["b", "c", "d", "salt"] });
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});

test("a dry run counts what the sweep would remove and removes nothing", () => {
  const data = mkdtempSync(join(tmpdir(), "storage-sweep-"));
  try {
    const agents = folder(data, "a", "1", "research.example", 10);
    expect([sweepAgentStorage({ now: NOW, data, hosts: { agent: new Map([["research.example", NOW - 11 * DAY]]), user: new Set() }, dryRun: true }), existsSync(agents)]).toEqual([{ removed: 1, kept: 0 }, true]);
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});

test("the sweep separates registrable sites and private hosting tenants", () => {
  const data = mkdtempSync(join("/private/var/tmp", "storage-sites-"));
  try {
    const first = folder(data, "a", "1", "reader.news.co.uk", 10);
    const second = folder(data, "a", "2", "reader.other.github.io", 10);
    const own = folder(data, "a", "3", "cdn.mine.github.io", 10);
    const result = sweepAgentStorage({ now: NOW, data, hosts: {
      agent: new Map([["reader.news.co.uk", 1], ["reader.other.github.io", 1], ["cdn.mine.github.io", 1]]),
      user: new Set(["mail.bbc.co.uk", "mine.github.io"]),
    } });
    expect(result).toEqual({ removed: 2, kept: 1 });
    expect([first, second, own].map(existsSync)).toEqual([false, false, true]);
  } finally { rmSync(data, { recursive: true, force: true }); }
});

test("missing stores and unreadable origins leave other storage intact", () => {
  const data = mkdtempSync(join("/private/var/tmp", "storage-missing-"));
  try {
    const incomplete = join(data, "a", "incomplete");
    mkdirSync(join(incomplete, "LocalStorage"), { recursive: true });
    mkdirSync(join(incomplete, "origin"));
    expect(sweepAgentStorage({ now: NOW, data, hosts: { agent: new Map(), user: new Set() } })).toEqual({ removed: 0, kept: 1 });
    expect(existsSync(incomplete)).toBe(true);
    expect(sweepAgentStorage({ data: join(data, "missing"), hosts: { agent: new Map(), user: new Set() } })).toEqual({ removed: 0, kept: 0 });
  } finally { rmSync(data, { recursive: true, force: true }); }
});

test("the Safari storage sweep uses Safari history even when Harness Browser is selected", () => {
  const home = mkdtempSync(join(tmpdir(), "storage-mode-"));
  try {
    const data = join(home, "Library/Containers/com.apple.Safari/Data/Library/WebKit/WebsiteData/Default");
    const mine = folder(data, "a", "1", "read.example", 10);
    const user = folder(data, "a", "2", "mail.example", 10);
    const unknown = folder(data, "a", "3", "unknown.example", 10);
    const older = folder(data, "a", "4", "older.example", 10);
    const late = statSync(older).birthtimeMs + 60_000;
    const at = NOW - 10 * DAY;
    const agentUrl = "https://read.example/";
    const safari = join(home, "Library/Safari");
    mkdirSync(safari, { recursive: true });
    const history = new Database(join(safari, "History.db"));
    history.run("CREATE TABLE history_items (id INTEGER PRIMARY KEY, url TEXT)");
    history.run("CREATE TABLE history_visits (id INTEGER PRIMARY KEY, history_item INTEGER, visit_time REAL, redirect_destination INTEGER)");
    history.run("INSERT INTO history_items VALUES (1, ?1), (2, 'https://mail.example/')", [agentUrl]);
    history.run("INSERT INTO history_visits VALUES (1, 1, ?1, NULL), (2, 2, ?1, NULL)", [(at - Date.UTC(2001, 0, 1)) / 1000]);
    history.run("INSERT INTO history_items VALUES (3, 'https://older.example/')");
    history.run("INSERT INTO history_visits VALUES (3, 3, ?1, NULL)", [(late - Date.UTC(2001, 0, 1)) / 1000]);
    history.close();
    const stage = join(home, ".local/share/browser-harness");
    mkdirSync(stage, { recursive: true });
    writeFileSync(join(stage, "loads-37334.jsonl"), [
      { from: at, to: at, urls: [agentUrl] },
      { from: late, to: late, urls: ["https://older.example/"] },
    ].map(load => JSON.stringify(load)).join("\n") + "\n");
    const webkit = join(home, "Library/WebKit/at.aktan.browser-harness.webkit/WebsiteData/Default");
    const webkitAgent = folder(webkit, "a", "1", "webkit.example", 10);
    const webkitUser = folder(webkit, "a", "2", "mail.example", 10);
    writeFileSync(join(stage, "loads-37336.jsonl"), [
      { from: at, to: at, urls: ["https://webkit.example/", "https://mail.example/"] },
    ].map(load => JSON.stringify(load)).join("\n") + "\n");
    const processResult = Bun.spawnSync([process.execPath, "-e",
      `import { weeklySweep } from ${JSON.stringify(join(import.meta.dir, "storage-sweep.ts"))}; weeklySweep(${late + 8 * DAY});`], {
      env: { ...process.env, HOME: home, BROWSER_HARNESS_MODE: "webkit" },
      stdout: "pipe", stderr: "pipe",
    });

    expect(processResult.stderr.toString()).toBe("");
    expect(processResult.exitCode).toBe(0);
    expect([existsSync(mine), existsSync(user), existsSync(unknown), existsSync(older)]).toEqual([false, true, true, true]);
    expect([existsSync(webkitAgent), existsSync(webkitUser)]).toEqual([false, true]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
