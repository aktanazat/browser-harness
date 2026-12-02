import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HarnessError } from "./failures.ts";
import { answer, answered, apiKey, apiRoute, ask, formatPypiJson, htmlText, plan, pypiJsonUrl, read, savedFacts, withText } from "./web-api.ts";

let server: Bun.Server<undefined>;
let base: string;
const dir = mkdtempSync(join(tmpdir(), "web-api-"));
const keyFile = join(dir, "key");
const key = apiKey(keyFile);

const ARTICLE = `<html><head><title>WAL &amp; you</title><script>track()</script></head><body>
<svg><title>Close icon</title></svg>
<nav>Home About</nav><header>Site name</header>
<main><article><header><h1>Write-ahead logging</h1></header><p>${"WAL lets readers and a writer work at once. ".repeat(20)}</p>
<ul><li>fast</li><li>safe</li></ul><img hidden src="x.png"><p hidden>hidden note<p>It&rsquo;s fine &mdash; really&hellip; &#99999999;</p>
<a href="/a">one</a><a href="/b">two</a><div class="related-links">More reading</div></article></main>
<footer>copyright</footer></body></html>`;

beforeAll(() => {
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/article") return new Response(ARTICLE, { headers: { "content-type": "text/html" } });
      if (path === "/away") return new Response(null, { status: 302, headers: { location: `http://127.0.0.1:${server.port}/plain` } });
      if (path === "/pypi/demo/json") {
        return Response.json({
          info: {
            name: "demo",
            version: "1.2.3",
            summary: "Demo package",
            requires_python: ">=3.10",
            license: "MIT",
            home_page: "https://demo.example",
            project_urls: { Repository: "https://github.com/me/demo" },
            requires_dist: ["httpx>=0.27", "pydantic>=2"],
            description: "# Demo\n\nFull package readme.",
          },
        });
      }
      return new Response("plain words", { headers: { "content-type": "text/plain" } });
    },
  });
  base = `http://127.0.0.1:${server.port}`;
});
afterAll(() => {
  server.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

const call = (path: string, init: RequestInit = {}) => {
  const req = new Request(`http://127.0.0.1${path}`, init);
  return apiRoute(req, new URL(req.url), keyFile);
};

test("a page's text keeps its title, article heading, paragraphs and list items and drops scripts, chrome and hidden parts", async () => {
  const { title, text } = await htmlText(ARTICLE);
  expect(title).toBe("WAL & you");
  expect(text).toStartWith("# Write-ahead logging\n\nWAL lets readers");
  expect(text).toContain("\n- fast\n- safe");
  expect(text).toContain("It’s fine — really… &#99999999;");
  expect(text).toContain("one two");
  expect(text).not.toMatch(/track\(\)|Home About|Site name|copyright|Close icon|More reading/);
  const wrapped = await htmlText(`<body><div class="page-layout__banner"><p>${"The whole page sits in a wrapper with a furniture class. ".repeat(12)}</p></div></body>`);
  expect(wrapped.text).toStartWith("The whole page sits in a wrapper");
});

test("the local key is made once, private, and every route refuses a request without it", async () => {
  expect(statSync(keyFile).mode & 0o777).toBe(0o600);
  expect(apiKey(keyFile)).toBe(key);
  expect((await call(`/v1/read?url=${base}/article`)).status).toBe(401);
  expect((await call("/jina/r/x", { headers: { authorization: "Bearer nope" } })).status).toBe(401);
});

test("a search of a kind the harness does not have, or of the owner's own accounts, is refused to other apps before any page loads", async () => {
  const res = await call("/v1/search?q=coffee&type=maps", { headers: { authorization: `Bearer ${key}` } });
  expect(res.status).toBe(400);
  expect((await res.json()).error).toContain("type must be web, news, images, videos, library");
  for (const type of ["gmail", "slack", "github", "x", "drive", "calendar", "notion", "imessage"]) {
    expect((await call(`/v1/search?q=invoice&type=${type}`, { headers: { authorization: `Bearer ${key}` } })).status).toBe(400);
  }
});

// A stand-in for the vault, the shell script given.
const RUN_WITHOUT_KEY = '#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n';
async function withVault(script: string, run: () => Promise<unknown>): Promise<void> {
  const bin = mkdtempSync(join(dir, "bin-"));
  writeFileSync(join(bin, "mem-secret"), script);
  chmodSync(join(bin, "mem-secret"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  delete process.env.SEARCH_ANSWERS_ANTHROPIC_API_KEY;
  try {
    await run();
  } finally {
    process.env.PATH = path;
  }
}
const SOURCES = () => [{ title: "WAL", url: `${base}/article`, snippet: "write-ahead logging", site: "127.0.0.1" }];

// The vault runs the call without a key it does not hold; the answer then
// names the key to add instead of sending Anthropic an empty one.
test("an answer without its key in the vault names the key to add", async () => {
  await withVault(RUN_WITHOUT_KEY, async () => {
    await expect(answer("what is WAL", SOURCES())).rejects.toThrow("answers need the key SEARCH_ANSWERS_ANTHROPIC_API_KEY in the vault: run mem-secret set SEARCH_ANSWERS_ANTHROPIC_API_KEY");
  });
});

// The owner's one way in: Haiku plans each question (a quick answer or a
// brief, the search standing alone, where to search); his own accounts only
// with his phone's key, and a plan that fails is a quick web answer.
test("a question's plan follows Haiku, keeps his accounts to his phone, and falls back to a quick web answer", async () => {
  const says = (reply: unknown) => `#!/bin/sh\nprintf '%s' '${JSON.stringify({ status: 200, body: JSON.stringify({ content: [{ type: "text", text: JSON.stringify(reply) }], usage: { input_tokens: 1, output_tokens: 1 } }) })}'\n`;
  await withVault(says({ route: "research", query: "rent or buy a car in SF", type: "web" }), async () => expect(await plan("rent or buy a car in SF", [], false)).toEqual({ route: "research", query: "rent or buy a car in SF", type: "web" }));
  await withVault(says({ route: "answer", query: "dentist appointment date", type: "calendar" }), async () => {
    expect(await plan("when is my dentist appointment", [], true)).toEqual({ route: "answer", query: "dentist appointment date", type: "calendar" });
    expect(await plan("when is my dentist appointment", [], false)).toMatchObject({ type: "web" });
  });
  await withVault(says({ route: "research", query: "my emails about rent", type: "gmail" }), async () => expect((await plan("compare my rent emails", [], true)).route).toBe("answer"));
  await withVault(RUN_WITHOUT_KEY, async () => expect(await plan("rent or buy a car in SF", [], true)).toEqual({ route: "answer", query: "rent or buy a car in SF", type: "web" }));
});

// The phone route is the one on his tailnet: a page on his home network is
// not read for it.
test("a page the phone shares from his home network is refused before any read", async () => {
  for (const address of ["http://192.168.1.1/", "http://10.0.0.2/admin", "http://localhost:37334/health", "http://nas.local/"]) {
    await expect(ask(`${address} what is on it`, true, undefined, keyFile)).rejects.toThrow("the phone cannot read an address on your home network");
  }
});

// What he tells the phone to keep is kept beside its key, and forgotten
// when he asks.
test("the phone remembers a fact and forgets it when he asks", async () => {
  const says = (reply: unknown) => `#!/bin/sh\nprintf '%s' '${JSON.stringify({ status: 200, body: JSON.stringify({ content: [{ type: "text", text: JSON.stringify(reply) }], usage: { input_tokens: 1, output_tokens: 1 } }) })}'\n`;
  const memoryDir = mkdtempSync(join(dir, "memory-"));
  const besides = join(memoryDir, "key");
  await withVault(says({ route: "remember", fact: "His tire size is 225/45R18." }), async () => {
    expect((await ask("remember my tire size is 225/45R18", true, undefined, besides)).answer).toBe("Got it. I'll remember: His tire size is 225/45R18.");
  });
  expect(savedFacts(besides).map((f) => f.fact)).toEqual(["His tire size is 225/45R18."]);
  await withVault(says({ route: "forget", index: 1 }), async () => {
    expect((await ask("forget my tire size", true, undefined, besides)).answer).toBe("Forgotten: His tire size is 225/45R18.");
  });
  expect(savedFacts(besides)).toEqual([]);
});

// A calendar event is only shown until he says yes; no adds nothing.
test("an event the phone proposes waits for his yes, and a no drops it", async () => {
  const says = (reply: unknown) => `#!/bin/sh\nprintf '%s' '${JSON.stringify({ status: 200, body: JSON.stringify({ content: [{ type: "text", text: JSON.stringify(reply) }], usage: { input_tokens: 1, output_tokens: 1 } }) })}'\n`;
  const besides = join(mkdtempSync(join(dir, "cal-")), "key");
  await withVault(says({ route: "calendar", event: { summary: "Dentist", start: "2027-01-19T08:30:00-08:00" } }), async () => {
    const proposed = await ask("add my dentist appointment on January 19 at 8:30am", true, undefined, besides);
    expect(proposed.answer).toStartWith("Add this to your calendar? Dentist, Tuesday, January 19");
    expect(proposed.answer).toEndWith("Say yes to add it.");
  });
  expect((await ask("no", true, undefined, besides)).answer).toBe("Okay, I didn't add it.");
});

// An all-day event is shown on the day it is added, wherever the Mac is.
test("an all-day event is proposed on its own date", async () => {
  const says = (reply: unknown) => `#!/bin/sh\nprintf '%s' '${JSON.stringify({ status: 200, body: JSON.stringify({ content: [{ type: "text", text: JSON.stringify(reply) }], usage: { input_tokens: 1, output_tokens: 1 } }) })}'\n`;
  const besides = join(mkdtempSync(join(dir, "allday-")), "key");
  await withVault(says({ route: "calendar", event: { summary: "Rent due", start: "2027-01-19", allDay: true } }), async () => {
    expect((await ask("add rent due on January 19", true, undefined, besides)).answer).toBe("Add this to your calendar? Rent due, Tuesday, January 19. Say yes to add it.");
  });
  expect((await ask("no", true, undefined, besides)).answer).toBe("Okay, I didn't add it.");
});

// A photo is his phone's alone, and one macOS cannot read is refused
// before any model sees it.
test("a photo needs his phone's key, and one that is not an image is refused", async () => {
  const photo = (authorization: string) => call("/v1/ask?q=what%20is%20this", { method: "POST", headers: { authorization, "content-type": "image/jpeg" }, body: new Uint8Array([1, 2, 3, 4]) });
  expect((await photo(`Bearer ${key}`)).status).toBe(401);
  const refused = await photo(`Bearer ${apiKey(join(dir, "phone-key"))}`);
  expect(refused.status).toBe(400);
  expect((await refused.json()).error).toStartWith("the photo could not be read");
});

test("his phone's key opens only the phone's route", async () => {
  const phoneKey = apiKey(join(dir, "phone-key"));
  expect((await call("/v1/search?q=coffee", { headers: { authorization: `Bearer ${phoneKey}` } })).status).toBe(401);
  expect((await call("/v1/read?url=https://example.com", { headers: { authorization: `Bearer ${phoneKey}` } })).status).toBe(401);
});

test("an answer Anthropic refused with a page instead of JSON says the status it answered", async () => {
  const sent = JSON.stringify({ status: 502, body: "<html>Bad gateway</html>" });
  await withVault(`#!/bin/sh\nprintf '%s' '${sent}'\n`, async () => {
    await expect(answer("what is WAL", SOURCES())).rejects.toThrow("Anthropic answered HTTP 502");
  });
});

test("a read follows a page's redirect and answers the address it landed on", async () => {
  const r = await read(`${base}/away`);
  expect(r).toMatchObject({ url: `${base}/plain`, text: "plain words", via: "plain" });
});

test("reads answer in each provider's shape, with the key sent the way that provider sends it", async () => {
  const own = await (await call(`/v1/read?url=${encodeURIComponent(`${base}/article`)}`, { headers: { authorization: `Bearer ${key}` } })).json();
  expect(own).toMatchObject({ url: `${base}/article`, title: "WAL & you", via: "plain" });
  const jina = await (await call(`/jina/${base}/article?api_key=${key}`)).text();
  expect(jina).toStartWith(`Title: WAL & you\n\nURL Source: ${base}/article\n\nMarkdown Content:\n# Write-ahead logging`);
  const fire = await (await call("/firecrawl/v1/scrape", { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ url: `${base}/plain` }) })).json();
  expect(fire).toMatchObject({ success: true, data: { markdown: "plain words", metadata: { sourceURL: `${base}/plain` } } });
  const tavily = await (await call("/tavily/extract", { method: "POST", body: JSON.stringify({ api_key: key, urls: [`${base}/plain`, "ftp://nope"] }) })).json();
  expect(tavily).toMatchObject({ results: [{ url: `${base}/plain`, raw_content: "plain words" }], failed_results: [{ url: "ftp://nope" }] });
  const exa = await (await call("/exa/contents", { method: "POST", headers: { "x-api-key": key }, body: JSON.stringify({ urls: [`${base}/plain`, "ftp://nope"] }) })).json();
  expect(exa.results).toEqual([{ id: `${base}/plain`, url: `${base}/plain`, title: "", text: "plain words" }]);
  expect(exa.statuses.map((s: { status: string }) => s.status)).toEqual(["success", "error"]);
});

test("zero search results short-circuit answered and answer without invoking Haiku", async () => {
  const sentinel = join(dir, "no-results-vault-called");
  await withVault(`#!/bin/sh\ntouch "${sentinel}"\nexit 1\n`, async () => {
    const out = await answered({ query: '("A" OR "B") "C"', engine: "bing", results: [], notes: [], ms: 10 }, 0, true);
    expect(out.results).toEqual([]);
    expect(out.said).toBeUndefined();
    expect(out.unanswered).toContain("no search results");
    const err = await answer("what is WAL", []).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HarnessError);
    expect((err as HarnessError).code).toBe("not_content");
    expect((err as HarnessError).message).toContain("no search results");
  });
  expect(existsSync(sentinel)).toBe(false);
});

test("off-topic web SERP results skip page reads and Haiku synthesis", async () => {
  const sentinel = join(dir, "offtopic-vault-called");
  let reads = 0;
  const offTopic = Array.from({ length: 5 }, (_, i) => ({
    title: `Best airline miles forum thread ${i}`,
    url: `https://flyertalk.com/thread/${i}`,
    snippet: "Earn points on credit cards and hotel stays.",
  }));
  await withVault(`#!/bin/sh\ntouch "${sentinel}"\nexit 1\n`, async () => {
    const out = await answered(
      { query: '("CuspAI" OR "BixBench") bio benchmark', engine: "bing", results: offTopic, notes: [], ms: 12 },
      3,
      true,
      8000,
      async () => {
        reads++;
        throw new Error("should not read off-topic page");
      },
    );
    expect(reads).toBe(0);
    expect(out.said).toBeUndefined();
    expect(out.skipped).toContain("do not match");
    expect(out.unanswered).toContain("do not match");
    expect(out.results).toEqual(offTopic);
  });
  expect(existsSync(sentinel)).toBe(false);
});

test("withText and answered backfill past failed or bot-checked candidates while keeping rank order", async () => {
  const hits = Array.from({ length: 6 }, (_, i) => ({
    title: `CuspAI benchmark result ${i}`,
    url: `https://bench.example/cuspai-${i}`,
    snippet: `CuspAI benchmark notes ${i}`,
  }));
  const attempted: string[] = [];
  const fakeReader = async (url: string) => {
    attempted.push(url);
    const idx = Number(url.split("-").at(-1));
    if (idx < 2) throw new Error("bot check");
    return { url, title: `CuspAI ${idx}`, text: `Full benchmark text ${idx}`, via: "plain" as const, ms: 5 };
  };

  const filled = await withText({ query: "CuspAI benchmark", engine: "bing", results: hits, notes: [], ms: 5 }, 2, 10_000, false, fakeReader);
  expect(attempted.length).toBeLessThanOrEqual(5);
  expect(filled.slice(0, 4).map((h) => [h.error, h.text])).toEqual([
    ["bot check", undefined],
    ["bot check", undefined],
    [undefined, "Full benchmark text 2"],
    [undefined, "Full benchmark text 3"],
  ]);
  expect(filled[5]?.text).toBeUndefined();
  expect(filled[5]?.error).toBeUndefined();

  const says = (reply: string) => `#!/bin/sh\nprintf '%s' '${JSON.stringify({ status: 200, body: JSON.stringify({ content: [{ type: "text", text: reply }], usage: { input_tokens: 1, output_tokens: 1 } }) })}'\n`;
  await withVault(says("Synthesized from backfilled pages [3][4]."), async () => {
    const out = await answered({ query: "CuspAI benchmark", engine: "bing", results: hits, notes: [], ms: 5 }, 2, true, 8000, fakeReader);
    expect(out.said?.answer).toBe("Synthesized from backfilled pages [3][4].");
    expect(out.results[0]?.error).toBe("bot check");
    expect(out.results[1]?.error).toBe("bot check");
    expect(out.results[2]?.text).toBe("Full benchmark text 2");
    expect(out.results[3]?.text).toBe("Full benchmark text 3");
    expect(out.results[4]?.text).toBeUndefined();
  });
});

test("PyPI project URLs resolve to JSON API and read fast-paths via /pypi/<pkg>/json", async () => {
  expect(pypiJsonUrl(new URL("https://pypi.org/project/demo/"))?.href).toBe("https://pypi.org/pypi/demo/json");
  expect(pypiJsonUrl(new URL("https://pypi.org/project/demo/1.2.3/"))?.href).toBe("https://pypi.org/pypi/demo/1.2.3/json");
  expect(pypiJsonUrl(new URL("https://pypi.org/project/demo/#files"))?.href).toBe("https://pypi.org/pypi/demo/json");
  expect(pypiJsonUrl(new URL("https://pypi.org/simple/demo/"))).toBeUndefined();
  expect(pypiJsonUrl(new URL("https://example.com/project/demo/"))).toBeUndefined();

  const formatted = formatPypiJson({
    info: { name: "demo", version: "1.2.3", summary: "Demo package", license: "MIT", requires_dist: ["httpx>=0.27"], description: "Readme body" },
  });
  expect(formatted).toEqual({
    title: "demo 1.2.3 · PyPI",
    text: "# demo 1.2.3\nDemo package\nLicense: MIT\nDependencies (1): httpx>=0.27\n\nReadme body",
  });

  const got = await read("https://pypi.org/project/demo/", 20_000, false, () => new URL(`${base}/pypi/demo/json`));
  expect(got).toMatchObject({
    url: "https://pypi.org/project/demo/",
    via: "plain",
    title: "demo 1.2.3 · PyPI",
  });
  expect(got.text).toContain("Requires-Python: >=3.10");
  expect(got.text).toContain("Repository: https://github.com/me/demo");
  expect(got.text).toContain("# Demo\n\nFull package readme.");
});
