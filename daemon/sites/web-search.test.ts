import { expect, setSystemTime, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Invoke } from "../call.ts";
import { PACE_TOOL } from "../pace.ts";
import { searchKey } from "../page-store.ts";
import { googleSearch, HumanCheck } from "./google-search.ts";
import { SiteKit } from "./kit.ts";
import { gws, webSearch } from "./web-search.ts";

const TEN = Array.from({ length: 10 }, (_, i) => ({ title: `Keel ${i}`, url: `https://example.com/keel/${i}`, snippet: "Bitfarms is now Keel Infrastructure." }));

// Safari as the kit sees it: Google answers with its "unusual traffic"
// page while google.blocked is set, else ten results; Bing answers with
// one. pace is the daemon's own (pace.ts) and pages the given store, by
// default one that keeps the searches it is given. Records the host of
// each results page loaded. wait holds how long each engine's next load
// would wait to start: a search asked to start sooner is told busy, as
// search-tabs.ts tells it.
function safari(pages?: (args: Record<string, unknown>) => unknown) {
  const loaded: string[] = [];
  const google: { blocked: boolean; failure?: Error } = { blocked: true };
  const asked: string[] = [];
  const wait: Record<string, number> = { "www.google.com": 0, "www.bing.com": 0 };
  const saved = new Map<string, { engine: string; results: unknown[]; at: number }>();
  const store = pages ?? ((args: Record<string, unknown>) => {
    if (args.do === "find") return { pages: [] };
    if (args.do === "searched") return saved.get(searchKey(String(args.query))) ?? null;
    if (args.do === "save_search") saved.set(searchKey(String(args.query)), { engine: String(args.engine), results: args.results as unknown[], at: Date.now() });
    return { ok: true };
  });
  const send: Invoke = async (tool, args) => {
    if (tool === "pace") return PACE_TOOL.run(args);
    if (tool === "pages") return store(args);
    if (tool === "search_page") {
      const url = new URL(String(args.url));
      asked.push(url.hostname);
      if (args.maxWait !== undefined && wait[url.hostname] > Number(args.maxWait)) return { busy: { at: Date.now() + wait[url.hostname] } };
      loaded.push(url.hostname);
      if (url.hostname === "www.bing.com") return { url: url.href, captcha: false, results: [{ title: "Keel Infrastructure", url: "https://example.com/keel", snippet: "Bitfarms is now Keel Infrastructure." }] };
      if (google.failure) throw google.failure;
      if (google.blocked) return { url: `https://www.google.com/sorry/index?continue=${encodeURIComponent(url.href)}`, captcha: true, tab: 7, results: [], next: null };
      return { url: url.href, captcha: false, results: TEN, next: null };
    }
    throw new Error(`no ${tool} here`);
  };
  return { loaded, asked, google, wait, kit: new SiteKit(send) };
}

// Each test runs hours after the last on the clock pace.ts reads, so no
// Google turn or rest of one carries into the next.
let hours = 0;
async function later(run: () => Promise<void>) {
  setSystemTime(new Date(Date.now() + ++hours * 3_600_000));
  try {
    await run();
  } finally {
    setSystemTime();
  }
}

// Bing answers first: its links carry the page's address, where Google's
// are sealed. A site: search asks Google first, as Bing answers those with
// unrelated pages.
test("a search asks Bing first and a site: search asks Google first", () => later(async () => {
  const { loaded, google, kit } = safari();
  google.blocked = false;
  expect(await webSearch(kit).search("Keel Infrastructure")).toMatchObject({ engine: "bing", results: [{ url: "https://example.com/keel" }], notes: [] });
  expect(await webSearch(kit).search("Keel Infrastructure site:example.com")).toMatchObject({ engine: "google", results: TEN, notes: [] });
  expect(loaded).toEqual(["www.bing.com", "www.google.com"]);
}));

// A search that meets Google's check after its tick (search-tabs.ts) is answered by Bing, with the tab the check stands
// in for the agent to solve it; Google is not rested, so the next search asks it again.
test("Google's human check sends the search to Bing, naming the check's tab; the next search asks Google again", () => later(async () => {
  const { loaded, wait, kit } = safari();
  wait["www.bing.com"] = 10_000;
  const search = webSearch(kit);
  expect(await search.search("Bitfarms renamed Keel Infrastructure")).toMatchObject({
    engine: "bing",
    results: [{ url: "https://example.com/keel" }],
    notes: [expect.stringMatching(/^Google search is asking for a human check at \S+ in tab 7; solve it in that tab with real_input/)],
  });
  await search.search("Keel Infrastructure ticker");
  expect(loaded).toEqual(["www.google.com", "www.bing.com", "www.google.com", "www.bing.com"]);
}));

test("a Google search from the REPL that meets the human check names its tab and holds no later search", () => later(async () => {
  const { loaded, kit } = safari();
  await expect(googleSearch(kit).search("Bitfarms renamed Keel Infrastructure")).rejects.toMatchObject({ tab: 7 });
  await expect(googleSearch(kit).search("Keel Infrastructure ticker")).rejects.toBeInstanceOf(HumanCheck);
  expect(loaded).toEqual(["www.google.com", "www.google.com"]);
}));

test("a repeat search gets the whole page the first one fetched, whatever its limit", () => later(async () => {
  const { google, kit } = safari();
  google.blocked = false;
  expect((await webSearch(kit).search("Keel site:example.com", { limit: 3 })).results).toHaveLength(3);
  expect(await webSearch(kit).search("Keel site:example.com", { limit: 10 })).toMatchObject({ engine: "stored", results: TEN });
}));

// Results pages as the engines number them: Google's start=10, 20, ...,
// Bing's first=11, 21, ...; each engine holds 30 results for the query.
function paged() {
  const loaded: string[] = [];
  const held = (host: string, at: number) => (at >= 30 ? [] : Array.from({ length: 10 }, (_, i) => ({ title: `Keel ${at + i}`, url: `https://${host}.example/keel/${at + i}`, snippet: "Bitfarms is now Keel Infrastructure." })));
  const send: Invoke = async (tool, args) => {
    if (tool === "pace") return PACE_TOOL.run(args);
    if (tool === "pages") return args.do === "find" ? { pages: [] } : args.do === "searched" ? null : { ok: true };
    if (tool !== "search_page") throw new Error(`no ${tool} here`);
    const url = new URL(String(args.url));
    loaded.push(url.pathname + url.search.replace(/^\?q=[^&]*/, ""));
    if (url.hostname === "www.google.com") return { url: url.href, captcha: false, results: held("google", Number(url.searchParams.get("start") ?? 0)), next: null };
    return { url: url.href, captcha: false, results: held("bing", Number(url.searchParams.get("first") ?? 1) - 1) };
  };
  return { loaded, kit: new SiteKit(send) };
}

test("a limit past one results page reads the engine's next pages until it has that many", () => later(async () => {
  const { loaded, kit } = paged();
  const google = await webSearch(kit).search("Keel site:example.com", { limit: 25 });
  expect(google.results.map((r) => r.url)).toEqual(Array.from({ length: 25 }, (_, i) => `https://google.example/keel/${i}`));
  expect(google.notes).toEqual([]);
  const bing = await webSearch(kit).search("Keel Infrastructure", { limit: 25 });
  expect(bing.results.map((r) => r.url)).toEqual(Array.from({ length: 25 }, (_, i) => `https://bing.example/keel/${i}`));
  expect(loaded).toEqual(["/search", "/search&start=10", "/search&start=20", "/search&setlang=en-US", "/search&setlang=en-US&first=11", "/search&setlang=en-US&first=21"]);
}));

test("a limit past what the engine holds answers all it holds and says so", () => later(async () => {
  const { kit } = paged();
  const found = await webSearch(kit).search("Keel site:example.com", { limit: 100 });
  expect(found.results).toHaveLength(30);
  expect(found.notes).toEqual(["Google has no more results for this query: 30 of the 100 asked."]);
}));

test("a failing page store leaves the search to the engines", () => later(async () => {
  const { kit } = safari(() => {
    throw new Error("database disk image is malformed");
  });
  expect(await webSearch(kit).search("Keel Infrastructure")).toMatchObject({ engine: "bing", results: [{ url: "https://example.com/keel" }], read: [] });
}));

// On 11-18 32 agents' searches waited in line up to 7.7 minutes.
test("a search neither engine can start within 45 s fails at once, saying when to search again", () => later(async () => {
  const { loaded, google, wait, kit } = safari();
  google.blocked = false;
  wait["www.google.com"] = 90_000;
  wait["www.bing.com"] = 60_000;
  await expect(webSearch(kit).search("Keel Infrastructure")).rejects.toMatchObject({ code: "rate_limited", message: expect.stringContaining("Search again in 60 s") });
  expect(loaded).toEqual([]);
}));

test("a search takes whichever engine starts it first", () => later(async () => {
  const { asked, google, wait, kit } = safari();
  google.blocked = false;
  wait["www.google.com"] = 10_000;
  wait["www.bing.com"] = 30_000;
  expect(await webSearch(kit).search("Keel Infrastructure")).toMatchObject({ engine: "google", notes: ["Bing was busy with other searches, so Google answered."] });
  expect(asked).toEqual(["www.bing.com", "www.google.com", "www.google.com"]);
}));

test("a preferred engine that cannot read its results still leaves the other engine usable", () => later(async () => {
  const { loaded, google, kit } = safari();
  google.failure = new Error("the results page closed");
  expect(await webSearch(kit).search("Keel site:example.com")).toMatchObject({
    engine: "bing", notes: ["Google could not answer (the results page closed)."],
  });
  expect(loaded).toEqual(["www.google.com", "www.bing.com"]);
}));

// The library answers from the pages agents already read, with no browser.
test("a library search answers from pages already read, with how long ago each was read, and loads no results page", () => later(async () => {
  const asked: unknown[] = [];
  const { loaded, kit } = safari((args) => {
    asked.push(args);
    return { pages: [{ url: "https://sqlite.org/wal.html", title: "Write-Ahead Logging", readAt: Date.now() - 3 * 86_400_000, excerpt: "checkpoint starvation …" }] };
  });
  expect(await webSearch(kit).search("wal checkpoint", { type: "library", limit: 20 })).toEqual({
    engine: "library",
    results: [{ title: "Write-Ahead Logging", url: "https://sqlite.org/wal.html", snippet: "checkpoint starvation …", age: "3 days ago" }],
    notes: [],
    read: [],
  });
  expect(asked).toEqual([{ do: "find", query: "wal checkpoint", limit: 20 }]);
  expect(loaded).toEqual([]);
}));

test("repeat bookmark searches reuse discovery only within the same browser session", async () => {
  const sessions: { tab: number; discovered: boolean }[] = [];
  let tab = 0;
  const invoke: Invoke = async (tool, args) => {
    if (tool === "open") return { id: ++tab };
    if (tool === "pace") return { ok: true };
    if (tool !== "eval") throw new Error(`unexpected tool ${tool}`);
    const expression = String(args.expression);
    const at = expression.lastIndexOf("\nreturn run(");
    const job = JSON.parse(expression.slice(at + "\nreturn run(".length, expression.lastIndexOf(");})()")));
    sessions.push({ tab: Number(args.tab), discovered: job.op !== null });
    return { result: { status: 200, op: { queryId: "fixture", features: {}, toggles: {} }, body: {} } };
  };
  const opts = { type: "x" as const };
  const first = new SiteKit(invoke);
  expect((await webSearch(first).search("first", opts)).results).toEqual([]);
  expect((await webSearch(first).search("later", opts)).results).toEqual([]);
  expect((await webSearch(new SiteKit(invoke)).search("new session", opts)).results).toEqual([]);
  expect(sessions).toEqual([{ tab: 1, discovered: false }, { tab: 1, discovered: true }, { tab: 2, discovered: false }]);
});

// GitHub goes through the owner's gh login. On 11-30 a query starting with
// --web was read by gh as its own flag and opened his browser, and a query
// of several words reached gh as one quoted phrase.
test("a github search hands gh each word after --, so a leading dash stays a word and qualifiers stay qualifiers", async () => {
  const { mkdtempSync, writeFileSync, chmodSync, readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(join(tmpdir(), "fake-gh-"));
  writeFileSync(join(dir, "gh"), `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/args"\necho '[{"title":"Crash on start","url":"https://github.com/me/app/issues/7","body":"It crashes","updatedAt":"not a date","repository":{"nameWithOwner":"me/app"},"author":{"login":"aktan"}}]'\n`);
  chmodSync(join(dir, "gh"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${dir}:${path}`;
  try {
    const { kit } = safari();
    expect(await webSearch(kit).search("--web repo:me/app crash", { type: "github", limit: 5 })).toEqual({
      engine: "github",
      results: [{ title: "Crash on start", url: "https://github.com/me/app/issues/7", snippet: "It crashes", site: "me/app", by: "aktan" }],
      notes: [],
      read: [],
      signedIn: true,
    });
    expect(readFileSync(join(dir, "args"), "utf8").trim().split("\n")).toEqual(["search", "issues", "--include-prs", "--limit", "5", "--json", "title,url,body,updatedAt,repository,author", "--", "--web", "repo:me/app", "crash"]);
  } finally {
    process.env.PATH = path;
  }
});

// Until 12-09 a GitHub issue's snippet kept 300 characters of its body.
test("a github search result carries its issue's whole body", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fake-gh-"));
  const body = "word ".repeat(200).trim();
  writeFileSync(join(dir, "gh"), `#!/bin/sh\necho '${JSON.stringify([{ title: "Long", url: "https://github.com/me/app/issues/8", body }])}'\n`);
  chmodSync(join(dir, "gh"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${dir}:${path}`;
  try {
    const { kit } = safari();
    expect((await webSearch(kit).search("long", { type: "github", limit: 5 })).results[0]?.snippet).toBe(body);
  } finally {
    process.env.PATH = path;
  }
});

// Drive and Calendar go through the owner's gws login. A stand-in gws on
// PATH records its arguments and answers with what the test gives.
async function withGws(answer: string, code: number, run: (args: () => string[]) => Promise<void>): Promise<void> {
  const { mkdtempSync, writeFileSync, chmodSync, readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(join(tmpdir(), "fake-gws-"));
  writeFileSync(join(dir, "answer"), answer);
  writeFileSync(join(dir, "gws"), `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/args"\ncat "${dir}/answer"\nexit ${code}\n`);
  chmodSync(join(dir, "gws"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${dir}:${path}`;
  try {
    await run(() => readFileSync(join(dir, "args"), "utf8").trim().split("\n"));
  } finally {
    process.env.PATH = path;
  }
}

test("account command workers release blocked children on cancellation and daemon exit", async () => {
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { createServer } = await import("node:net");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "search-proc-"));
  const endpoint = join(dir, "control");
  const previous = process.env.PATH;
  const firstWave = Promise.withResolvers<void>();
  const lastReady = Promise.withResolvers<void>();
  const daemonChildReady = Promise.withResolvers<import("node:net").Socket>();
  const started = new Set<number>();
  const sockets = new Map<number, import("node:net").Socket>();
  const server = createServer((socket) => {
    socket.on("error", () => {});
    socket.once("data", (data) => {
      const id = Number(data.toString());
      started.add(id);
      sockets.set(id, socket);
      if (started.size === 5) firstWave.resolve();
      if (id === 7) lastReady.resolve();
      if (id === 8) daemonChildReady.resolve(socket);
    });
  });
  const active = new AbortController();
  const queued = new AbortController();
  const cleanup = new AbortController();
  const work: Promise<unknown>[] = [];
  try {
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(endpoint, resolve));
    writeFileSync(join(dir, "gws"), `#!${process.execPath}
import { createConnection } from "node:net";
const socket = createConnection(${JSON.stringify(endpoint)});
socket.once("connect", () => socket.write(String(JSON.parse(process.argv.at(-1)).id)));
socket.once("data", () => { console.log("{}"); socket.end(); });
`, { mode: 0o700 });
    process.env.PATH = `${dir}:${previous}`;
    for (let id = 1; id <= 7; id++) {
      const signal = id === 1 ? active.signal : id === 6 ? queued.signal : cleanup.signal;
      work.push(gws("Gmail", ["gmail", "users", "threads", "get"], { id }, undefined, AbortSignal.any([signal, cleanup.signal])));
    }
    const settled = Promise.allSettled(work);
    await firstWave.promise;
    expect([...started].sort()).toEqual([1, 2, 3, 4, 5]);
    queued.abort(new DOMException("no longer needed", "AbortError"));
    active.abort(new DOMException("deadline elapsed", "TimeoutError"));
    await lastReady.promise;
    for (const [id, socket] of sockets) if (id !== 1) socket.end("done");
    const result = await settled;
    expect(result[0]).toMatchObject({ status: "rejected", reason: { code: "timeout", effect: "none" } });
    expect(result[5]).toMatchObject({ status: "rejected", reason: { name: "AbortError" } });
    expect(result[6]).toEqual({ status: "fulfilled", value: {} });
    expect([...started].sort()).toEqual([1, 2, 3, 4, 5, 7]);

    const parent = Bun.spawn([process.execPath, "-e", `
      import { gws } from ${JSON.stringify(join(import.meta.dir, "web-search.ts"))};
      process.on("SIGTERM", () => process.exit(0));
      await gws("Gmail", ["gmail", "users", "threads", "get"], { id: 8 });
    `], { env: { ...process.env, PATH: `${dir}:${previous}` }, stdout: "ignore", stderr: "inherit" });
    try {
      const socket = await Promise.race([daemonChildReady.promise, parent.exited.then(() => { throw new Error("fixture daemon exited before the child started"); })]);
      const closed = (await import("node:events")).once(socket, "close", { signal: AbortSignal.timeout(1_500) });
      parent.kill("SIGTERM");
      expect(await parent.exited).toBe(0);
      await closed;
    } finally {
      if (parent.exitCode === null && parent.signalCode === null) parent.kill("SIGTERM");
      await parent.exited;
    }
  } finally {
    cleanup.abort();
    await Promise.allSettled(work);
    for (const socket of sockets.values()) socket.destroy();
    server.close();
    process.env.PATH = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a drive search asks Drive for every word, a quote in a word staying inside its term", async () => {
  await withGws('{"files":[{"id":"f1","name":"Budget","mimeType":"application/vnd.google-apps.spreadsheet","webViewLink":"https://docs.google.com/spreadsheets/d/f1/edit","owners":[{"displayName":"Aktan"}]}]}', 0, async (args) => {
    const { kit } = safari();
    const found = await webSearch(kit).search("o'neil budget", { type: "drive", limit: 5 });
    expect(found.results).toEqual([{ title: "Budget", url: "https://docs.google.com/spreadsheets/d/f1/edit", snippet: "Google Sheets file owned by Aktan", site: "Google Sheets", by: "Aktan" }]);
    expect(JSON.parse(args().at(-1) ?? "{}").q).toBe("fullText contains 'o\\'neil' and fullText contains 'budget' and trashed = false");
  });
});

test("a drive search without a gws login fails saying how to sign in", async () => {
  await withGws("", 2, async () => {
    const { kit } = safari();
    await expect(webSearch(kit).search("budget", { type: "drive" })).rejects.toThrow("not signed in to Google Drive through gws; run gws-personal auth login in a terminal, then try again");
  });
});

// Gmail goes through gws too: the thread's first subject, its last sender
// and snippet, and a link into his own mailbox by address.
test("a gmail search names each thread by its subject, last sender and snippet, linked in his own mailbox", async () => {
  const { mkdtempSync, writeFileSync, chmodSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(join(tmpdir(), "fake-gws-"));
  const thread = { id: "t1", messages: [
    { internalDate: String(Date.now() - 3_600_000), snippet: "first", payload: { headers: [{ name: "Subject", value: "Invoice 42" }, { name: "From", value: "Shop <shop@example.com>" }] } },
    { internalDate: String(Date.now() - 60_000), snippet: "Paid &amp; done &#39;today&#39;", payload: { headers: [{ name: "Subject", value: "Re: Invoice 42" }, { name: "From", value: "\"Ann Lee\" <ann@example.com>" }] } },
  ] };
  writeFileSync(join(dir, "profile"), JSON.stringify({ emailAddress: "me@example.com" }));
  writeFileSync(join(dir, "list"), JSON.stringify({ threads: [{ id: "t1" }] }));
  writeFileSync(join(dir, "thread"), JSON.stringify(thread));
  writeFileSync(join(dir, "gws"), `#!/bin/sh\ncase "$5 $6" in\n  "getProfile "*) cat "${dir}/profile" ;;\n  "threads list") cat "${dir}/list" ;;\n  "threads get") cat "${dir}/thread" ;;\n  *) exit 9 ;;\nesac\n`);
  chmodSync(join(dir, "gws"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${dir}:${path}`;
  try {
    const { kit } = safari();
    const found = await webSearch(kit).search("invoice", { type: "gmail", limit: 5 });
    expect(found.results).toEqual([{ title: "Invoice 42", url: "https://mail.google.com/mail/u/me%40example.com/#all/t1", snippet: "Paid & done 'today'", site: "Gmail", by: "Ann Lee", age: "1 minute ago" }]);
  } finally {
    process.env.PATH = path;
  }
});

test("a calendar search answers each recurring event once, at its occurrence nearest now, nearest first", async () => {
  setSystemTime(new Date("2026-11-30T12:00:00Z"));
  try {
    const items = [
      { id: "w1", recurringEventId: "w", summary: "Standup", start: { dateTime: "2026-11-23T17:00:00Z" } },
      { id: "w2", recurringEventId: "w", summary: "Standup", start: { dateTime: "2026-11-30T17:00:00Z" } },
      { id: "w3", recurringEventId: "w", summary: "Standup", start: { dateTime: "2026-12-07T17:00:00Z" } },
      { id: "d", summary: "Dentist", htmlLink: "https://www.google.com/calendar/event?eid=d", start: { date: "2026-12-02" } },
    ];
    await withGws(JSON.stringify({ items }), 0, async () => {
      const { kit } = safari();
      const found = await webSearch(kit).search("standup dentist", { type: "calendar", limit: 5 });
      expect(found.results.map((r) => r.title)).toEqual(["Standup", "Dentist"]);
      expect(found.results[1]).toMatchObject({ url: "https://www.google.com/calendar/event?eid=d", site: "Google Calendar", age: "Dec 2, 2026" });
    });
  } finally {
    setSystemTime();
  }
});

test("complex boolean OR queries route to Google first while lowercase natural or stays on Bing", () => later(async () => {
  const { loaded, google, kit } = safari();
  google.blocked = false;
  await webSearch(kit).search('("CuspAI" OR "BixBench") benchmark');
  await webSearch(kit).search("Keel rent or buy");
  expect(loaded).toEqual(["www.google.com", "www.bing.com"]);
}));

test("off-topic Bing results fall through to Google when open, and return as fallback if Google cannot answer", () => later(async () => {
  const { loaded, google, kit } = safari();
  google.blocked = false;
  const fromGoogle = await webSearch(kit).search("CuspAI BixBench benchmark");
  expect(fromGoogle).toMatchObject({
    engine: "google",
    results: TEN,
    notes: ["Bing returned off-topic results; trying Google."],
  });
  expect(loaded).toEqual(["www.bing.com", "www.google.com"]);

  google.blocked = true;
  const fallback = await webSearch(kit).search("CuspAI proteomics benchmark");
  expect(fallback).toMatchObject({
    engine: "bing",
    results: [{ url: "https://example.com/keel" }],
    notes: [
      "Bing returned off-topic results; trying Google.",
      expect.stringMatching(/^Google search is asking for a human check at \S+ in tab 7; .*; this search went on without Google\.$/),
    ],
  });
}));

// Until 12-09 a calendar search saw a year back and a year ahead, one page of 2,500.
test("a calendar search reads every page of matches, over all time", async () => {
  const { mkdtempSync, writeFileSync, chmodSync, readFileSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(join(tmpdir(), "fake-gws-"));
  writeFileSync(join(dir, "page1"), JSON.stringify({ items: [{ id: "old", summary: "Lease signing", start: { date: "2019-05-01" } }], nextPageToken: "next" }));
  writeFileSync(join(dir, "page2"), JSON.stringify({ items: [{ id: "far", summary: "Lease renewal", start: { date: "2031-05-01" } }] }));
  writeFileSync(join(dir, "gws"), `#!/bin/sh\nfor a in "$@"; do last="$a"; done\nprintf '%s\\n' "$last" >> "${dir}/params"\ncase "$last" in *pageToken*) cat "${dir}/page2" ;; *) cat "${dir}/page1" ;; esac\n`);
  chmodSync(join(dir, "gws"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${dir}:${path}`;
  try {
    const { kit } = safari();
    const found = await webSearch(kit).search("lease", { type: "calendar", limit: 5 });
    expect(found.results.map((r) => r.title).toSorted()).toEqual(["Lease renewal", "Lease signing"]);
    const params = readFileSync(join(dir, "params"), "utf8").trim().split("\n").map((p) => JSON.parse(p) as Record<string, unknown>);
    expect(params.map((p) => [p.timeMin, p.timeMax, p.pageToken])).toEqual([[undefined, undefined, undefined], [undefined, undefined, "next"]]);
  } finally {
    process.env.PATH = path;
    rmSync(dir, { recursive: true, force: true });
  }
});

// Until 12-09 a web search listed 3 of the pages agents already read.
test("a web search asks the page store for every page agents already read that matches", () => later(async () => {
  const finds: Record<string, unknown>[] = [];
  const { kit } = safari((args) => {
    if (args.do === "find") { finds.push(args); return { pages: [] }; }
    return args.do === "searched" ? null : { ok: true };
  });
  await webSearch(kit).search("Keel rent");
  expect(finds).toEqual([{ do: "find", query: "Keel rent" }]);
}));
