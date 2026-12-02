import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { bridge } from "./bridge.ts";
import { connect } from "./fake-safari.ts";
import { callTool, formatResult } from "./tools.ts";
import { MAP_INDEX, writeIndex } from "./save.ts";

// A page longer than the 20,000 characters extract answers with by default,
// with characters UTF-8 writes in two bytes.
const TEXT = Array.from({ length: 3000 }, (_, i) => `line ${i}: café`).join("\n");
const PRIVATE_TEXT = "Private fixture follows.\nPassword: Inert!Fixture456";
const VALUES: Record<string, unknown> = { html: "<p>hi</p>", rows: [{ a: 1 }], privateText: PRIVATE_TEXT };
const ARTIFACT = "https://shop.example/api/artifact";
// An API that answers its rate limit.
const LIMITED = "https://shop.example/api/limited";
const LIMITED_BODY = '{"error":"rate limited"}';

// The page's text as content.js answers extract: up to the reply's limit
// (maxBytes), or on to whole for the saved folder, with the whole's length
// when it is past the limit.
function extractOf(opts: Record<string, unknown>) {
  const limit = Number(opts.maxBytes) || 20000;
  return { url: "https://shop.example/items", title: "Items", text: TEXT.slice(0, Math.max(limit, Number(opts.whole) || 0)), truncated: TEXT.length > limit, ...(TEXT.length > limit ? { total: TEXT.length } : {}) };
}

// A story line as content.js prints it: the comment count's address reads
// "=[3]", the age's ref, unless the read asks for every address.
function snapshotOf(opts: Record<string, unknown>) {
  const comments = opts.everyAddress === true ? "/item?id=1" : "=[3]";
  return { url: "https://news.example/", title: "News", nodes: 2, truncated: false, snapshot: `[3] link "2 hours ago" /item?id=1\n[4] link "30 comments" ${comments}` };
}

// A stand-in extension for tab 1. The ops the page is asked to run are
// noted.
const asked: string[] = [];
function answer(op: string, args: unknown[]): unknown {
  if (op !== "relay") return [];
  const [, dom, [opts]] = args as [number, string, [unknown]];
  asked.push(dom);
  if (dom === "extract") {
    const extract = opts as Record<string, unknown>;
    return extract.selector === "#none" ? { error: "no content root" } : extractOf(extract);
  }
  if (dom === "snapshot") return snapshotOf(opts as Record<string, unknown>);
  if (dom === "eval") return { ok: true, result: VALUES[String(opts)] };
  if (opts === LIMITED) return { status: 429, url: LIMITED, type: "application/json", text: LIMITED_BODY, truncated: false };
  if (opts === ARTIFACT) return {
    status: 200, url: ARTIFACT, type: "application/octet-stream", data: Buffer.from(PRIVATE_TEXT).toString("base64"), truncated: false,
  };
  return { status: 200, url: "https://shop.example/api", type: "application/json", text: "{}", truncated: false };
}
connect({
  send(data: string) {
    const { id, op, args } = JSON.parse(data) as { id: string; op: string; args: unknown[] };
    bridge.handleMessage(JSON.stringify({ id, value: answer(op, args) }));
  },
  close() {},
});

const dir = mkdtempSync(join(tmpdir(), "save-"));

test("a saved read holds the whole output, past the limit a reply is cut at", async () => {
  const path = join(dir, "whole.txt");
  await callTool("extract", { tab: 1, save: path });
  expect(readFileSync(path, "utf8")).toBe(TEXT);
});

// On 11-28 eval --save <folder> failed EISDIR.
test("a read saved to a folder that exists writes a new file in it", async () => {
  const folder = join(dir, "into");
  mkdirSync(folder);
  const reply = (await callTool("eval", { tab: 1, expression: "html", save: folder })) as { saved: string };
  expect(dirname(reply.saved)).toBe(folder);
  expect(readFileSync(reply.saved, "utf8")).toBe("<p>hi</p>");
});

test("a saved read summarizes the file's path, page address, byte size, and first 500 characters without returning the full content", async () => {
  const path = join(dir, "reply.txt");
  const reply = await callTool("extract", { tab: 1, save: path });
  expect(reply).toMatchObject({ saved: path, url: "https://shop.example/items", bytes: Buffer.byteLength(TEXT), head: TEXT.slice(0, 500) });
  expect(reply).not.toHaveProperty("text");
  expect(reply).not.toHaveProperty("result");
});

test("an expression's string value is saved as its text, any other value as JSON", async () => {
  const [html, rows, none] = [join(dir, "page.html"), join(dir, "rows.json"), join(dir, "none.json")];
  await callTool("eval", { tab: 1, expression: "html", save: html });
  await callTool("eval", { tab: 1, expression: "rows", save: rows });
  await callTool("eval", { tab: 1, expression: "none", save: none });
  expect(readFileSync(html, "utf8")).toBe("<p>hi</p>");
  expect(JSON.parse(readFileSync(rows, "utf8"))).toEqual([{ a: 1 }]);
  expect(JSON.parse(readFileSync(none, "utf8"))).toBeNull();
});

test("an explicitly saved model read hides the same value as the inline read", async () => {
  const path = join(dir, "redacted.txt");
  const args = { tab: 1, expression: "privateText" };
  const inline = await callTool("eval", args, true);
  const expected = "Private fixture follows.\nPassword: [REDACTED:password]";
  expect(inline).toMatchObject({ result: expected });
  expect(await callTool("eval", { ...args, save: path }, true)).toMatchObject({
    saved: path, head: expected, bytes: Buffer.byteLength(expected),
  });
  expect(readFileSync(path, "utf8")).toBe(expected);
});

test("an explicitly requested byte artifact is not changed by text redaction", async () => {
  const path = join(dir, "artifact.bin");
  expect(await callTool("fetch", { tab: 1, url: ARTIFACT, base64: true, save: path }, true)).toMatchObject({
    saved: path, head: "", bytes: Buffer.byteLength(PRIVATE_TEXT),
  });
  expect(readFileSync(path)).toEqual(Buffer.from(PRIVATE_TEXT));
});

// A file is searched line by line: grep for an address finds every link
// that goes there.
test("a saved snapshot gives every link's address, not the ref of a line that gave it", async () => {
  const path = join(dir, "news.txt");
  await callTool("snapshot", { tab: 1, save: path });
  expect(readFileSync(path, "utf8").split("\n").filter((line) => line.includes("/item?id=1"))).toHaveLength(2);
});

test("a page's error is preserved without reporting or writing a saved file", async () => {
  const path = join(dir, "none.txt");
  const reply = await callTool("extract", { tab: 1, selector: "#none", save: path });
  expect(reply).toMatchObject({ error: "no content root" });
  expect(reply).not.toHaveProperty("saved");
  expect(existsSync(path)).toBe(false);
});

// Saved reads hold signed-in pages' text, so the saved folder keeps a week
// of them. save.ts takes that folder from HOME as it loads, so a process of
// its own with a scratch HOME does each save. Two files there, saved 8 and
// 6 days ago; the save's own path is printed.
const homes: string[] = [];
afterAll(() => {
  for (const home of homes) rmSync(home, { recursive: true, force: true });
});
async function saveWithOldFiles(call: string): Promise<{ saved: string; folder: string; path: string }> {
  const home = mkdtempSync(join(tmpdir(), "save-home-"));
  homes.push(home);
  const saved = join(home, ".local/share/browser-harness/saved");
  const folder = join(home, "chosen");
  const day = 24 * 60 * 60;
  const now = Date.now() / 1000;
  for (const dir of [saved, folder]) {
    mkdirSync(dir, { recursive: true });
    for (const [name, days] of [["old.txt", 8], ["recent.txt", 6]] as const) {
      writeFileSync(join(dir, name), "page text");
      utimesSync(join(dir, name), now - days * day, now - days * day);
    }
  }
  const script = `const save = await import(${JSON.stringify(join(import.meta.dir, "save.ts"))});
const folder = ${JSON.stringify(folder)};
console.log(${call});`;
  const proc = Bun.spawn([process.execPath, "-e", script], { env: { ...process.env, HOME: home }, stdout: "pipe", stderr: "inherit" });
  const path = (await new Response(proc.stdout).text()).trim();
  return { saved, folder, path };
}

test("a batch of saved reads does no retention scans; the scheduled cleanup still expires old output", async () => {
  const { saved, path } = await saveWithOldFiles(`await (async () => {
    const fs = require("node:fs");
    const paths = await Promise.all([save.saveAnswer("first"), save.saveAnswer("second"), save.saveAnswer("third")]);
    const old = require("node:path").join(save.SAVED_DIR, "old.txt");
    if (!fs.existsSync(old)) return JSON.stringify({ paths, expiredOnSave: true });
    const stop = await save.startSavedCleanup();
    const startupExpired = !fs.existsSync(old);
    fs.writeFileSync(old, "expired after startup");
    fs.utimesSync(old, 1, 1);
    let contenderSkipped;
    try {
      const contender = await save.startSavedCleanup();
      contenderSkipped = fs.existsSync(old);
      await contender();
    } finally { await stop(); }
    const successor = await save.startSavedCleanup();
    await successor();
    return JSON.stringify({ paths, expiredOnSave: false, startupExpired, contenderSkipped, successorExpired: !fs.existsSync(old) });
  })()`);
  const result = JSON.parse(path) as { paths: string[]; expiredOnSave: boolean };
  expect(result).toMatchObject({ expiredOnSave: false, startupExpired: true, contenderSkipped: true, successorExpired: true });
  expect(readdirSync(saved).sort()).toEqual([...result.paths.map((item) => basename(item)), "recent.txt"].sort());
});

test("a read saved to a folder the caller named leaves that folder's old files alone", async () => {
  const { folder, path } = await saveWithOldFiles(`(await save.saveOutput("extract", { text: "new", url: "https://shop.example/" }, { dir: folder }, async () => "")).saved`);
  expect(readdirSync(folder).sort()).toEqual([basename(path), "old.txt", "recent.txt"].sort());
});

test("saved cleanup removes expired directories and evicts oldest output above its total byte allowance", async () => {
  const { saved, path } = await saveWithOldFiles(`await (async () => {
    const fs = require("node:fs");
    const path = require("node:path");
    const now = Date.now() / 1000;
    for (const [name, mib, days] of [["old-large.txt", 60, 5], ["middle.txt", 50, 4], ["newest.txt", 40, 3]]) {
      const file = path.join(save.SAVED_DIR, name);
      const fd = fs.openSync(file, "w");
      try { fs.ftruncateSync(fd, mib * 1024 ** 2); } finally { fs.closeSync(fd); }
      fs.utimesSync(file, now - days * 86400, now - days * 86400);
    }
    const expired = path.join(save.SAVED_DIR, "expired-folder");
    fs.mkdirSync(expired);
    fs.writeFileSync(path.join(expired, "read.txt"), "old output");
    fs.utimesSync(expired, 1, 1);
    const stop = await save.startSavedCleanup();
    await stop();
    return JSON.stringify(fs.readdirSync(save.SAVED_DIR).sort());
  })()`);
  expect(JSON.parse(path)).toEqual(["middle.txt", "newest.txt"]);
  expect(readdirSync(saved).sort()).toEqual(["middle.txt", "newest.txt"]);
});

// A read past the reply's limit saves to the saved folder unasked, so it
// runs in a process of its own with a scratch HOME, against the same page;
// it prints the reply and the saved folder's files.
async function readInScratchHome(args: Record<string, unknown>): Promise<{ reply: Record<string, unknown>; files: string[] }> {
  const home = mkdtempSync(join(tmpdir(), "save-home-"));
  homes.push(home);
  const at = (file: string) => JSON.stringify(join(import.meta.dir, file));
  const code = `import { bridge } from ${at("bridge.ts")};
import { connect } from ${at("fake-safari.ts")};
import { callTool } from ${at("tools.ts")};
import { SAVED_DIR } from ${at("save.ts")};
import { existsSync, readdirSync } from "node:fs";
const TEXT = ${JSON.stringify(TEXT)};
const extractOf = ${extractOf.toString()};
connect({ send(data) { const { id, op, args } = JSON.parse(data); bridge.handleMessage(JSON.stringify({ id, value: op === "relay" ? extractOf(args[2][0]) : [] })); }, close() {} });
const reply = await callTool("extract", ${JSON.stringify(args)});
console.log(JSON.stringify({ reply, files: existsSync(SAVED_DIR) ? readdirSync(SAVED_DIR) : [] }));`;
  const proc = Bun.spawn([process.execPath, "-e", code], { env: { ...process.env, HOME: home }, stdout: "pipe", stderr: "inherit" });
  return JSON.parse(await new Response(proc.stdout).text());
}

// On 10-29 default reads kept 3.8 to 21.7% of long pages, and said only
// that they were cut.
test("a read past the reply's limit answers with its start and the whole text's length, and saves all of it where the reply says", async () => {
  const { reply, files } = await readInScratchHome({ tab: 1 });
  expect(reply).toMatchObject({ text: TEXT.slice(0, 20000), truncated: true, total: TEXT.length });
  expect(files).toEqual([basename(String(reply.saved))]);
  expect(readFileSync(String(reply.saved), "utf8")).toBe(TEXT);
  expect(formatResult(reply)).toContain(String(reply.saved));
});

// secret.ts reads the page that shows a sign-in code so: the code must
// never reach a file.
test("a read with save: false past the limit is cut, and writes nothing", async () => {
  const { reply, files } = await readInScratchHome({ tab: 1, save: false });
  expect(reply).toMatchObject({ text: TEXT.slice(0, 20000), truncated: true });
  expect(reply).not.toHaveProperty("saved");
  expect(files).toEqual([]);
});

// A reply keeps an answer's first 30,000 characters and saves it whole, for
// the agent to read a part at a time: a link past the cut is found there by
// its address.
test("a snapshot answer saved past the reply's limit gives every link's address", async () => {
  const home = mkdtempSync(join(tmpdir(), "save-home-"));
  homes.push(home);
  const snapshot = Array.from({ length: 600 }, (_, i) => `[${2 * i + 1}] link "story ${i}" /item?id=${i}\n[${2 * i + 2}] link "${i} comments" =[${2 * i + 1}]`).join("\n");
  const code = `import { replyText } from ${JSON.stringify(join(import.meta.dir, "tools.ts"))};
console.log(/the whole answer is in (\\S+):/.exec(await replyText(${JSON.stringify({ url: "https://news.example/", title: "News", nodes: 1200, truncated: false, snapshot })}))[1]);`;
  const proc = Bun.spawn([process.execPath, "-e", code], { env: { ...process.env, HOME: home }, stdout: "pipe", stderr: "inherit" });
  const path = (await new Response(proc.stdout).text()).trim();
  expect(readFileSync(path, "utf8").split("\n").filter((line) => line.endsWith("/item?id=599"))).toHaveLength(2);
});

// A reply past its limit ends the page's fence before its cut line, and the
// whole answer it saves to the saved folder carries the same fence id.
test("a reply cut at its limit ends the page's fence, and the whole answer it saved carries the same id", async () => {
  const home = mkdtempSync(join(tmpdir(), "save-home-"));
  homes.push(home);
  const code = `const { replyText } = await import(${JSON.stringify(join(import.meta.dir, "tools.ts"))});
console.log(await replyText({ url: "https://shop.example/", title: "Shop", nodes: 1, truncated: false, snapshot: "word ".repeat(10000) }));`;
  const proc = Bun.spawn([process.execPath, "-e", code], { env: { ...process.env, HOME: home }, stdout: "pipe", stderr: "inherit" });
  const reply = await new Response(proc.stdout).text();
  const id = /\n<<<page ([0-9a-f]{8}): /.exec(reply)?.[1];
  expect(reply).toContain(`\n<<<end page ${id}>>>\n…cut at `);
  const saved = /the whole answer is in (\S+):/.exec(reply)?.[1];
  expect(readFileSync(String(saved), "utf8")).toContain(`\n<<<page ${id}: `);
});

// The daemon's folder is not the caller's; and a request that changes
// something must not be sent for a save that cannot happen.
test("a save path that is not absolute is refused before the page gets any request", async () => {
  asked.length = 0;
  const post = callTool("fetch", { tab: 1, url: "https://shop.example/api/order", method: "POST", body: "{}", save: "order.json" });
  await expect(post).rejects.toThrow("save must be true or an absolute file path");
  expect(asked).toEqual([]);
});

// On 10-23 saved reads of three pages not found and of an API's rate limit
// answered like any other (K4).
test("a saved read keeps the page's status, type, and state: an API's rate limit is saved, and says it is an error", async () => {
  const path = join(dir, "limited.json");
  const reply = await callTool("fetch", { tab: 1, url: LIMITED, save: path });
  expect(reply).toMatchObject({ saved: path, status: 429, type: "application/json", pageState: { kind: "error" } });
  expect(readFileSync(path, "utf8")).toBe(LIMITED_BODY);
});

test("manifest merges serialize even when writers name the same folder differently", async () => {
  const folder = join(dir, "shared-results");
  const alias = join(dir, "shared-alias");
  mkdirSync(folder);
  symlinkSync(folder, alias);
  const first = { url: "https://list.example/first", ok: true, ms: 10 };
  const second = { url: "https://list.example/second", ok: true, ms: 11 };
  await Promise.all([writeIndex(folder, [first]), writeIndex(alias, [second])]);
  const path = join(folder, MAP_INDEX);
  const captured = JSON.parse(readFileSync(path, "utf8")) as { url: string }[];
  expect(captured.map(({ url }) => url).sort()).toEqual([first.url, second.url]);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(readdirSync(folder)).toEqual([MAP_INDEX]);
});

test("two process-level writers retain both rows in one manifest", async () => {
  const folder = join(dir, "two-process-results");
  const urls = ["https://list.example/safari", "https://list.example/ladybird"];
  const module = JSON.stringify(new URL("./save.ts", import.meta.url).href);
  const children = urls.map((url) => Bun.spawn([process.execPath, "-e", `
    import { writeIndex } from ${module};
    console.log("ready");
    await new Response(Bun.stdin.stream()).text();
    await writeIndex(${JSON.stringify(folder)}, ${JSON.stringify([{ url, ok: true, ms: 1 }])});
  `], { stdin: "pipe", stdout: "pipe", stderr: "pipe" }));
  try {
    const ready = await Promise.all(children.map(async (child) => {
      const stream = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
      try { return (await stream.read()).value; }
      finally { stream.releaseLock(); }
    }));
    expect(ready).toEqual(urls.map(() => "ready\n"));
    for (const child of children) child.stdin.end();
    const responses = await Promise.all(children.map(async (child) => ({ exit: await child.exited, error: await new Response(child.stderr).text() })));
    expect(responses).toEqual(urls.map(() => ({ exit: 0, error: "" })));
    const rows = JSON.parse(readFileSync(join(folder, MAP_INDEX), "utf8")) as { url: string }[];
    expect(rows.map(({ url }) => url).sort()).toEqual([...urls].sort());
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill();
    await Promise.all(children.map((child) => child.exited));
  }
});
