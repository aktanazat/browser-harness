import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { homedir, tmpdir } from "node:os";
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
function send(path: string, headers: Record<string, string> = {}, method = "GET"): Promise<{ status: number; body: string }> {
  const { promise, resolve, reject } = Promise.withResolvers<{ status: number; body: string }>();
  const req = request({ host: "127.0.0.1", port: server.port, path, method, headers }, (res) => {
    let body = "";
    res.setEncoding("utf8");
    res.on("data", (c: string) => (body += c));
    res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
  });
  req.on("error", reject);
  req.end();
  return promise;
}

const ticket = async () => (JSON.parse((await send("/search/ticket", { authorization: `Bearer ${pageKey}` }, "POST")).body) as { ticket: string }).ticket;
const sessionOf = (html: string) => /data-session="([^"]*)"/.exec(html)?.[1] ?? "";
async function signIn(): Promise<string> {
  return sessionOf((await send(`/search?ticket=${await ticket()}`, { "sec-fetch-site": "none" })).body);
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
  expect(sessionOf(html)).toMatch(/^[0-9a-z]+\.[\w-]+\.[\w-]+$/);
  expect(html).toContain("&#34;id&#34;:&#34;gmail&#34;");
  expect(html).not.toContain("&#34;id&#34;:&#34;imessage&#34;");
  expect(html).not.toContain(pageKey);
  // a ticket works once
  expect(sessionOf((await send(`/search?ticket=${t}`)).body)).toBe("");
  // other apps hold the API key, not the page key; a web page sends an Origin
  expect((await send("/search/ticket", { authorization: `Bearer ${apiKeyOfOtherApps}` }, "POST")).status).toBe(401);
  expect((await send("/search/ticket", {}, "POST")).status).toBe(401);
  expect((await send("/search/ticket", { authorization: `Bearer ${pageKey}`, origin: base, "sec-fetch-site": "same-origin" }, "POST")).status).toBe(403);
});

test("a cross-site request or another host name is refused, even with his session", async () => {
  const session = await signIn();
  const auth = { authorization: `Bearer ${session}` };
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

test("his signed-in accounts are searched only with his session: never the API key, a made-up session, or a cookie", async () => {
  const session = await signIn();
  for (const authorization of [undefined, `Bearer ${apiKeyOfOtherApps}`, `Bearer ${pageKey}`, `Bearer ${session.replace(/.$/, (c) => (c === "A" ? "B" : "A"))}`, `Bearer ${Date.now().toString(36)}.abc.def`]) {
    const res = await send("/search/results?q=invoice&type=gmail", authorization ? { authorization } : { cookie: `session=${session}` });
    expect(res.status).toBe(401);
  }
  // his session gets past the gate to the search itself: a type the page
  // does not have is the search's own refusal, and gmail is not refused
  const signedIn = await send("/search/results?q=x&type=maps", { authorization: `Bearer ${session}` });
  expect(JSON.parse(signedIn.body).error).toContain("gmail, slack, github, x");
});

// What he asked from his phone shows on his page, newest first, only to
// his session.
test("his phone's history comes newest first, and only with his session", async () => {
  const data = join(homedir(), ".local/share/browser-harness");
  mkdirSync(data, { recursive: true });
  const entry = (at: number, question: string) => JSON.stringify({ at, kind: "answer", question, query: question, type: "web", answer: "It is [1].", sources: [{ title: "A", url: "https://a.example/", site: "a.example" }], costUsd: 0.001, ms: 1 });
  writeFileSync(join(data, "ask-history.jsonl"), `${entry(1, "first")}\n${entry(2, "second")}\n`);
  expect((await send("/search/history", { authorization: `Bearer ${apiKeyOfOtherApps}` })).status).toBe(401);
  const res = await send("/search/history", { authorization: `Bearer ${await signIn()}` });
  expect((JSON.parse(res.body) as { entries: { question: string }[] }).entries.map((e) => e.question)).toEqual(["second", "first"]);
});

test("the library tab streams its results as a line of JSON, with no answer line when answers are off", async () => {
  const session = await signIn();
  const res = await send("/search/results?q=write-ahead&type=library&answer=0", { authorization: `Bearer ${session}`, "sec-fetch-site": "same-origin" });
  expect(res.status).toBe(200);
  const lines = res.body.trim().split("\n").map((l) => JSON.parse(l) as { type: string; engine: string; results: unknown[] });
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatchObject({ type: "library", engine: "library", query: "write-ahead" });
  expect(Array.isArray(lines[0]!.results)).toBe(true);
});
