import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { searchPageRoute } from "./search-page.ts";
import { apiKey } from "./web-api.ts";

const dir = mkdtempSync(join(tmpdir(), "search-page-"));
const keyFile = join(dir, "page-key");
const pageKey = apiKey(keyFile);
const apiKeyOfOtherApps = apiKey(join(dir, "api-key"));
let server: Bun.Server<undefined>;
let base: string;

beforeAll(() => {
  // as main.ts routes it: the URL from the request's own Host header
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async (req) => (await searchPageRoute(req, new URL(req.url), keyFile)) ?? new Response("not found", { status: 404 }) });
  base = `http://127.0.0.1:${server.port}`;
});
afterAll(() => {
  server.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

// A raw request, so a test can send the Host header a rebound name would.
type Reply = { status: number; body: string; cookie?: string };
function send(path: string, headers: Record<string, string> = {}, method = "GET"): Promise<Reply> {
  const { promise, resolve, reject } = Promise.withResolvers<Reply>();
  const req = request({ host: "127.0.0.1", port: server.port, path, method, headers }, (res) => {
    let body = "";
    res.setEncoding("utf8");
    res.on("data", (c: string) => (body += c));
    res.on("end", () => resolve({ status: res.statusCode ?? 0, body, cookie: res.headers["set-cookie"]?.[0] }));
  });
  req.on("error", reject);
  req.end();
  return promise;
}

const ticket = async () => (JSON.parse((await send("/search/ticket", { authorization: `Bearer ${pageKey}` }, "POST")).body) as { ticket: string }).ticket;
const csrfOf = (html: string) => /data-csrf="([^"]*)"/.exec(html)?.[1] ?? "";
const csrfHeader = "x-browser-harness-search";
async function signIn(): Promise<Record<string, string>> {
  const res = await send(`/search?ticket=${await ticket()}`, { "sec-fetch-site": "none" });
  return { cookie: res.cookie!.split(";", 1)[0], [csrfHeader]: csrfOf(res.body) };
}

test("the page opens signed in for him once, from a ticket only his page key gets, and never in a frame", async () => {
  expect(statSync(keyFile).mode & 0o777).toBe(0o600);
  const t = await ticket();
  const res = await fetch(`${base}/search?ticket=${t}&q=wal`, { headers: { "sec-fetch-site": "none" } });
  expect(res.status).toBe(200);
  expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  expect(res.headers.get("referrer-policy")).toBe("no-referrer");
  expect(res.headers.get("access-control-allow-origin")).toBeNull();
  const html = await res.text();
  const cookie = res.headers.get("set-cookie")!;
  expect(cookie).toContain("Path=/search; HttpOnly; SameSite=Strict");
  expect(csrfOf(html)).toMatch(/^[\w-]{43}$/);
  expect(html).not.toContain(cookie.split(";", 1)[0].split("=")[1]);
  expect(html).toContain("&#34;id&#34;:&#34;gmail&#34;");
  expect(html).not.toContain("&#34;id&#34;:&#34;imessage&#34;");
  expect(html).not.toContain(pageKey);
  // a ticket works once
  expect((await send(`/search?ticket=${t}`)).cookie).toBeUndefined();
  // other apps hold the API key, not the page key; a web page sends an Origin
  expect((await send("/search/ticket", { authorization: `Bearer ${apiKeyOfOtherApps}` }, "POST")).status).toBe(401);
  expect((await send("/search/ticket", {}, "POST")).status).toBe(401);
  expect((await send("/search/ticket", { authorization: `Bearer ${pageKey}`, origin: base, "sec-fetch-site": "same-origin" }, "POST")).status).toBe(403);
});

test("opening another dashboard keeps earlier tabs signed in", async () => {
  const auth = await signIn();
  const second = await send(`/search?ticket=${await ticket()}`, { cookie: auth.cookie, "sec-fetch-site": "none" });
  expect(second.status).toBe(200);
  expect(second.cookie).toBeUndefined();
  expect(csrfOf(second.body)).toBe(auth[csrfHeader]);
  expect((await send("/search/history", auth)).status).toBe(200);
});

test("a cross-site request or another host name is refused, even with his session", async () => {
  const auth = await signIn();
  expect((await send("/search/results?q=x&type=maps", auth)).status).toBe(400);
  for (const headers of [
    { ...auth, origin: "https://evil.example", "sec-fetch-site": "cross-site" },
    { ...auth, "sec-fetch-site": "cross-site" },
    { ...auth, "sec-fetch-site": "same-site" },
    { ...auth, origin: "http://127.0.0.1:1" },
    // a name rebound to 127.0.0.1: its page's requests carry its own name
    { ...auth, host: `evil.example:${server.port}` },
    { ...auth, host: `evil.example:${server.port}`, origin: `http://evil.example:${server.port}`, "sec-fetch-site": "same-origin" },
  ]) {
    expect((await send("/search/results?q=x&type=maps", headers)).status).toBe(403);
  }
  expect((await send("/search", { host: `evil.example:${server.port}` })).status).toBe(403);
  expect((await send("/search/ticket", { authorization: `Bearer ${pageKey}`, host: `evil.example:${server.port}` }, "POST")).status).toBe(403);
});

test("a cookie and its matching page header are both required to search", async () => {
  const auth = await signIn();
  const other = await signIn();
  for (const headers of [
    { authorization: `Bearer ${apiKeyOfOtherApps}` }, { authorization: `Bearer ${pageKey}` },
    { cookie: auth.cookie }, { [csrfHeader]: auth[csrfHeader] }, { cookie: auth.cookie, [csrfHeader]: other[csrfHeader] },
  ]) {
    expect((await send("/search/results?q=invoice&type=gmail", headers)).status).toBe(401);
  }
  const signedIn = await send("/search/results?q=x&type=maps", auth);
  expect(JSON.parse(signedIn.body).error).toContain("gmail, slack, github, x");
});

test("another dashboard cannot fetch the search page's CSRF header", async () => {
  const auth = await signIn();
  const requested = await send("/search", { cookie: auth.cookie, "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" });
  expect(csrfOf(requested.body)).toBe("");
  const navigation = await send("/search", { cookie: auth.cookie, "sec-fetch-mode": "navigate", "sec-fetch-dest": "document", "sec-fetch-site": "none" });
  expect(csrfOf(navigation.body)).toBe(auth[csrfHeader]);
});

// What he asked from his phone shows on his page, newest first, only to
// his session.
test("his phone's history comes newest first, and only with his session", async () => {
  const data = dir;
  const entry = (at: number, question: string) => JSON.stringify({ at, kind: "answer", question, query: question, type: "web", answer: "It is [1].", sources: [{ title: "A", url: "https://a.example/", site: "a.example" }], costUsd: 0.001, ms: 1 });
  writeFileSync(join(data, "ask-history.jsonl"), `${entry(1, "first")}\n${entry(2, "second")}\n`);
  expect((await send("/search/history", { authorization: `Bearer ${apiKeyOfOtherApps}` })).status).toBe(401);
  const res = await send("/search/history", await signIn());
  expect((JSON.parse(res.body) as { entries: { question: string }[] }).entries.map((e) => e.question)).toEqual(["second", "first"]);
});

test("history filters all retained questions and the next page survives rotation without duplicates", async () => {
  const path = join(dir, "ask-history.jsonl");
  const row = (i: number) => JSON.stringify({ at: 1000, question: `Question ${i}`, answer: `Réponse ${i % 2 ? "odd" : "even"}`, sources: [] });
  writeFileSync(path, Array.from({ length: 60 }, (_, i) => row(i) + "\n").join(""), { mode: 0o600 });
  const auth = await signIn();
  const query = new URLSearchParams({ q: "réponse odd" });
  const result = await send(`/search/history?${query}`, auth);
  expect(result.status).toBe(200);
  const page = JSON.parse(result.body) as { entries: { question: string }[]; more?: string };
  expect(page.entries.map((e) => e.question)).toEqual(Array.from({ length: 25 }, (_, i) => `Question ${59 - 2 * i}`));
  expect(page.more).toBeString();
  query.set("before", page.more!);
  renameSync(path, `${path}.previous`);
  writeFileSync(path, row(61) + "\n", { mode: 0o600 });
  const next = JSON.parse((await send(`/search/history?${query}`, auth)).body);
  expect(next.entries.map((e: { question: string }) => e.question)).toEqual(["Question 9", "Question 7", "Question 5", "Question 3", "Question 1"]);
  expect(next.more).toBeUndefined();
  rmSync(`${path}.previous`);
  expect(JSON.parse((await send(`/search/history?${query}`, auth)).body)).toEqual({ entries: [], expired: true });
  expect((await send("/search/history?before=today", auth)).status).toBe(400);
});

test("the library tab streams its results as a line of JSON, with no answer line when answers are off", async () => {
  const res = await send("/search/results?q=write-ahead&type=library&answer=0", { ...await signIn(), "sec-fetch-site": "same-origin" });
  expect(res.status).toBe(200);
  const lines = res.body.trim().split("\n").map((l) => JSON.parse(l) as { type: string; engine: string; results: unknown[] });
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatchObject({ type: "library", engine: "library", query: "write-ahead" });
  expect(Array.isArray(lines[0]!.results)).toBe(true);
});

// Until 12-09 the page showed 10 web results (30 of other kinds) and no way to see more.
test("a search asks for one page's worth of results, and More results asks for as many as it names", async () => {
  const auth = { ...await signIn(), "sec-fetch-site": "same-origin" };
  const limitOf = async (path: string) => (JSON.parse((await send(path, auth)).body.trim().split("\n")[0]!) as { limit: number }).limit;
  expect(await limitOf("/search/results?q=write-ahead&type=library&answer=0")).toBe(30);
  expect(await limitOf("/search/results?q=write-ahead&type=library&answer=0&n=90")).toBe(90);
  const html = await (await fetch(`${base}/search`)).text();
  expect(html).toContain('"More results"');
});
