import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = `
import { mkdirSync, writeFileSync, rmSync, readFileSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { bridge } from ${JSON.stringify(new URL("./bridge.ts", import.meta.url).href)};
import { connect } from ${JSON.stringify(new URL("./fake-safari.ts", import.meta.url).href)};
import { browserMemory } from ${JSON.stringify(new URL("./browser-memory.ts", import.meta.url).href)};
import { callTool, formatResult } from ${JSON.stringify(new URL("./tools.ts", import.meta.url).href)};
import { stopBrowserMemory } from ${JSON.stringify(new URL("./browser-memory-runtime.ts", import.meta.url).href)};
import { runAs } from ${JSON.stringify(new URL("./owner.ts", import.meta.url).href)};
const mode = process.env.RESEARCH_FAILURE_FIXTURE;
const directory = join(homedir(), ".local/share/browser-harness/browser-memory");
const source = { url: "https://example.com/research", title: "Public report", body: "PRIVATE_CANDIDATE_MUST_NOT_LEAK", partial: false };
mkdirSync(join(directory, ".."), { recursive: true });
if (mode === "during-read") browserMemory.configure({ researchEnabled: true, summarize: false });
else writeFileSync(directory, "fixture blocks optional memory storage");
let disrupted = false;
let reads = 0;
connect({
  send(data) {
    const { id, op, args } = JSON.parse(data);
    let value = [];
    if (op === "tabs.list") value = [{ id: 1, url: source.url, title: source.title }];
    if (op === "relay" && ["extract", "snapshot"].includes(args[1])) {
      reads++;
      if (mode === "read-error") {
        bridge.handleMessage(JSON.stringify({ id, error: "fixture page read failed" }));
        return;
      }
      if (mode === "during-read" && !disrupted) {
        disrupted = true;
        browserMemory.close();
        rmSync(directory, { recursive: true });
        writeFileSync(directory, "fixture storage failed after the read started");
      }
      value = { url: source.url, title: source.title, ...(args[1] === "extract"
        ? { text: "The report describes lithium battery recycling.", truncated: false }
        : { snapshot: '- text "The report describes lithium battery recycling."', nodes: 1, truncated: false }),
        ...(mode === "disabled" || mode === "read-error" ? {} : { memorySource: source }) };
    }
    bridge.handleMessage(JSON.stringify({ id, value }));
  },
  close() {},
});
if (mode === "read-error") {
  try { await callTool("extract", { tab: 1 }); }
  catch (error) { console.log(JSON.stringify({ reads, error: error.message })); }
} else {
  const invoke = (name, args) => runAs(process.pid, () => callTool(name, args));
  const extract = await invoke("extract", { tab: 1 });
  const snapshot = await invoke("snapshot", { tab: 1 });
  const savedExtract = await invoke("extract", { tab: 1, save: true });
  const savedSnapshot = await invoke("snapshot", { tab: 1, save: true });
  console.log(JSON.stringify({
    reads, extract, snapshot, savedExtract, savedSnapshot,
    formatted: [extract, snapshot, savedExtract, savedSnapshot].map(formatResult),
    files: [readFileSync(savedExtract.saved, "utf8"), readFileSync(savedSnapshot.saved, "utf8")],
    blockedDirectoryPreserved: lstatSync(directory).isFile(),
  }));
}
await stopBrowserMemory();
process.exit(0);
`;

const SYNC_SCRIPT = `
import { jest } from "bun:test";
import { bridge } from ${JSON.stringify(new URL("./bridge.ts", import.meta.url).href)};
import { connect } from ${JSON.stringify(new URL("./fake-safari.ts", import.meta.url).href)};
import { browserMemory } from ${JSON.stringify(new URL("./browser-memory.ts", import.meta.url).href)};
import { browserMemoryTool, startBrowserMemory, stopBrowserMemory } from ${JSON.stringify(new URL("./browser-memory-runtime.ts", import.meta.url).href)};
const settled = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };
const error = async () => (await browserMemoryTool({ do: "status" })).status.error ?? null;
const answer = (id, reply) => bridge.handleMessage(JSON.stringify({ id, ...reply }));
const held = [];
jest.useFakeTimers();
browserMemory.configure({ researchEnabled: true });
startBrowserMemory();
connect({
  send(data) {
    const { id, op } = JSON.parse(data);
    if (op === "memory.configure") held.push(id);
    else answer(id, { value: [] });
  },
  close() {},
});
await settled();
jest.advanceTimersByTime(6000);
answer(held.shift(), { value: { ok: true } });
await settled();
const late = await error();
const older = browserMemoryTool({ do: "configure", config: {} });
const newer = browserMemoryTool({ do: "configure", config: {} });
await settled();
const [olderId, newerId] = held.splice(0);
answer(newerId, { value: { ok: true } });
await newer;
answer(olderId, { error: "fixture: the older settings were refused" });
await older;
const afterOlder = await error();
const refusing = browserMemoryTool({ do: "configure", config: {} });
await settled();
answer(held.shift(), { error: "fixture: this extension has no memory settings" });
await refusing;
console.log(JSON.stringify({ late, afterOlder, refused: await error() }));
jest.useRealTimers();
await stopBrowserMemory();
process.exit(0);
`;

async function readFixture(mode: string, script = SCRIPT): Promise<Record<string, unknown>> {
  const directory = mkdtempSync(join(tmpdir(), "memory-read-failure-"));
  const child = Bun.spawn([process.execPath, "-e", script], {
    env: { ...process.env, HOME: directory, RESEARCH_FAILURE_FIXTURE: mode },
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ code, stderr }).toMatchObject({ code: 0 });
    return JSON.parse(stdout);
  } finally {
    if (child.exitCode === null) child.kill();
    await child.exited;
    rmSync(directory, { recursive: true, force: true });
  }
}

test("disabled research never opens its unavailable store or warns during ordinary real-dispatcher reads", async () => {
  const result = await readFixture("disabled");
  expect(result.reads).toBe(4);
  expect(result.blockedDirectoryPreserved).toBe(true);
  for (const key of ["extract", "snapshot", "savedExtract", "savedSnapshot"]) {
    expect(result[key]).not.toHaveProperty("memoryWarning");
    expect(result[key]).not.toHaveProperty("memoryReceipt");
  }
  expect(result.files).toEqual(["The report describes lithium battery recycling.", '- text "The report describes lithium battery recycling."']);
});

test.each(["unavailable", "during-read"])("%s research storage cannot destroy a read or expose its internal candidate", async (mode) => {
  const result = await readFixture(mode);
  expect(result.reads).toBe(4);
  expect(result.blockedDirectoryPreserved).toBe(true);
  expect(result.extract).toHaveProperty("text", "The report describes lithium battery recycling.");
  expect(result.snapshot).toHaveProperty("snapshot", '- text "The report describes lithium battery recycling."');
  for (const key of ["extract", "snapshot", "savedExtract", "savedSnapshot"]) {
    const value = result[key];
    expect(value).toHaveProperty("memoryWarning", "research memory is unavailable; check browser memory status.");
    expect(value).not.toHaveProperty("memorySource");
    expect(value).not.toHaveProperty("memoryReceipt");
  }
  const serialized = JSON.stringify(result);
  expect(serialized).not.toContain("PRIVATE_CANDIDATE_MUST_NOT_LEAK");
  expect(serialized).not.toContain("EEXIST");
  expect(result.files).toEqual(["The report describes lithium battery recycling.", '- text "The report describes lithium battery recycling."']);
  expect(result.formatted).toEqual(Array(4).fill(expect.stringContaining("memoryWarning: research memory is unavailable;")));
});

test("a real page read failure still fails instead of becoming an optional-memory warning", async () => {
  const result = await readFixture("read-error");
  expect(result).toEqual({ reads: 1, error: "fixture page read failed" });
});

test("Safari's latest answer to the memory settings decides the status: a late confirmation clears it, an older refusal does not return, and a refusal says why", async () => {
  expect(await readFixture("sync", SYNC_SCRIPT)).toEqual({
    late: null,
    afterOlder: null,
    refused: "Safari could not update memory collection: fixture: this extension has no memory settings",
  });
});

const CHALLENGE_SCRIPT = `
import { bridge } from ${JSON.stringify(new URL("./bridge.ts", import.meta.url).href)};
import { connect } from ${JSON.stringify(new URL("./fake-safari.ts", import.meta.url).href)};
import { browserMemory } from ${JSON.stringify(new URL("./browser-memory.ts", import.meta.url).href)};
import { callTool } from ${JSON.stringify(new URL("./tools.ts", import.meta.url).href)};
import { stopBrowserMemory } from ${JSON.stringify(new URL("./browser-memory-runtime.ts", import.meta.url).href)};
import { runAs } from ${JSON.stringify(new URL("./owner.ts", import.meta.url).href)};
const mode = process.env.RESEARCH_FAILURE_FIXTURE;
const source = { url: "https://example.com/research" + (mode === "scrubbed" ? "#token=synthetic-fixture" : ""), title: "Public report", body: "The sample reports battery recycling costs by year.", partial: false };
browserMemory.configure({ researchEnabled: true, summarize: false });
let probes = 0;
connect({
  send(data) {
    const { id, op, args } = JSON.parse(data);
    let value = [];
    if (op === "probe") {
      probes++;
      const documentId = mode === "changed" ? "new-document" : mode === "unconfirmed" ? undefined : "original-document";
      value = mode === "unanswered" && probes === 1 ? [] : [{ frame: 0, url: source.url, title: source.title, text: "", markers: [], answered: [], frames: [], documentId }];
    }
    if (op === "relay") {
      value = { url: source.url, title: source.title, memorySource: source, ...(args[1] === "snapshot"
        ? { snapshot: "Public report fixture", nodes: 1, truncated: false, documentId: "original-document" }
        : { text: "Public report fixture", truncated: false }) };
    }
    queueMicrotask(() => bridge.handleMessage(JSON.stringify({ id, value })));
  },
  close() {},
});
const result = await runAs(process.pid, () => callTool(mode === "extract" ? "extract" : "snapshot", { tab: 1 }));
console.log(JSON.stringify({ probes, receipt: !!result.memoryReceipt, candidateHidden: !("memorySource" in result) }));
await stopBrowserMemory();
`;

test.each([
  { mode: "stable", probes: 1, receipt: true },
  { mode: "changed", probes: 2, receipt: false },
  { mode: "unconfirmed", probes: 2, receipt: true },
  { mode: "scrubbed", probes: 1, receipt: true },
  { mode: "unanswered", probes: 2, receipt: true },
  { mode: "extract", probes: 1, receipt: true },
])("research memory confirms the challenge in the document it read: $mode", async ({ mode, probes, receipt }) => {
  expect(await readFixture(mode, CHALLENGE_SCRIPT)).toEqual({ probes, receipt, candidateHidden: true });
});

const FOREGROUND_SCRIPT = `
import { join } from "node:path";
import { homedir } from "node:os";
import { bridge } from ${JSON.stringify(new URL("./bridge.ts", import.meta.url).href)};
import { connect } from ${JSON.stringify(new URL("./fake-safari.ts", import.meta.url).href)};
import { BrowserMemory, browserMemory } from ${JSON.stringify(new URL("./browser-memory.ts", import.meta.url).href)};
import { browserMemoryTool, startBrowserMemory, stopBrowserMemory } from ${JSON.stringify(new URL("./browser-memory-runtime.ts", import.meta.url).href)};
const captures = [];
const configured = Promise.withResolvers();
const changed = Promise.withResolvers();
const started = Promise.withResolvers();
let revision;
const socket = {
  send(data) {
    const { id, op, args } = JSON.parse(data);
    if (op === "memory.configure") {
      if (revision !== undefined) changed.resolve(args[2]);
      revision = args[1];
      configured.resolve();
    }
    if (op === "memory.capture") {
      captures.push(args);
      if (captures.length === 1) { started.resolve({ id, url: args[1] }); return; }
      answer(id, { url: args[1], title: "Latest fixture page", body: "A sample foreground observation." });
      return;
    }
    answer(id, { ok: true });
  },
  close() {},
};
const answer = (id, value) => bridge.handleMessage(JSON.stringify({ id, value }), socket);
const visit = (tab, path, version = revision) => bridge.handleMessage(JSON.stringify({
  op: "memory", tab, url: "https://example.com/" + path, revision: version,
}), socket);
browserMemory.configure({ enabled: true, sites: ["example.com"], summarize: false });
startBrowserMemory();
connect(socket);
await configured.promise;
visit(1, "first");
const first = await started.promise;
visit(2, "middle");
visit(3, "latest");
const mode = process.env.RESEARCH_FAILURE_FIXTURE;
const forget = mode === "forget" || mode === "peer-forget";
if (mode === "forget") {
  await browserMemoryTool({ do: "forget", approved: true, all: true });
  visit(4, "stale", revision - 1);
}
if (mode === "peer-forget") {
  const peer = new BrowserMemory({ directory: join(homedir(), ".local/share/browser-harness/browser-memory") });
  peer.forget({ all: true });
  peer.close();
}
answer(first.id, forget ? { url: first.url, title: "Earlier fixture", body: "An obsolete observation." } : { skipped: true });
await new Promise((resolve) => setImmediate(resolve));
if (forget) {
  if (mode === "peer-forget" && await changed.promise !== false) throw new Error("forget should not recapture the current page");
  visit(5, "fresh");
  await new Promise((resolve) => setImmediate(resolve));
}
console.log(JSON.stringify({ captures, saved: browserMemory.list().pages.map((page) => page.url) }));
await stopBrowserMemory();
`;

test("the latest foreground visit is captured when the previous visit is skipped", async () => {
  expect(await readFixture("latest", FOREGROUND_SCRIPT)).toEqual({
    captures: [[1, "https://example.com/first", 0], [3, "https://example.com/latest", 0]],
    saved: ["https://example.com/latest"],
  });
});

test.each(["forget", "peer-forget"])("remembering resumes only from fresh events after %s", async (mode) => {
  expect(await readFixture(mode, FOREGROUND_SCRIPT)).toEqual({
    captures: [[1, "https://example.com/first", 0], [5, "https://example.com/fresh", 1]],
    saved: ["https://example.com/fresh"],
  });
});

test.each(["api", "recall"])("the memory %s route filters a task's sources and includes its helpers", async (route) => {
  const script = `
import { browserMemory } from ${JSON.stringify(new URL("./browser-memory.ts", import.meta.url).href)};
import { browserMemoryRoute, stopBrowserMemory } from ${JSON.stringify(new URL("./browser-memory-runtime.ts", import.meta.url).href)};
browserMemory.configure({ researchEnabled: true, summarize: false });
for (const [session, lead] of [["a", undefined], ["helper", "a"], ["b", undefined]]) {
  const receipt = browserMemory.holdResearch({ url: \`https://example.com/\${session}\`, title: session, body: "lithium source", partial: false }, process.pid);
  browserMemory.saveResearch(receipt.id, process.pid, "verification source", { session, agent: "main", lead });
}
const url = new URL("http://127.0.0.1:37334/memory/${route}?query=lithium&session=a");
const response = await browserMemoryRoute(new Request(url), url);
const body = await response.json();
console.log(JSON.stringify({ status: response.status, total: body.total, titles: body.pages.map((page) => page.title).sort() }));
await stopBrowserMemory();
process.exit(0);
`;
  expect(await readFixture(route, script)).toEqual({ status: 200, total: 2, titles: ["a", "helper"] });
});

// The signed-out copy is fetched for the one read an agent saves, not for
// every read: the fixture's public check counts its calls and answers as
// the test says.
const PUBLIC_CHECK_SCRIPT = `
import { mock } from "bun:test";
let checks = 0;
let publicCopyMatches = false;
const publicReader = { ...(await import(${JSON.stringify(new URL("./browser-memory-public.ts", import.meta.url).href)})) };
mock.module(${JSON.stringify(new URL("./browser-memory-public.ts", import.meta.url).href)}, () => ({
  ...publicReader,
  verifyPublicMemorySource: async () => { checks++; return publicCopyMatches; },
}));
const { bridge } = await import(${JSON.stringify(new URL("./bridge.ts", import.meta.url).href)});
const { connect } = await import(${JSON.stringify(new URL("./fake-safari.ts", import.meta.url).href)});
const { browserMemory } = await import(${JSON.stringify(new URL("./browser-memory.ts", import.meta.url).href)});
const { callTool, formatResult } = await import(${JSON.stringify(new URL("./tools.ts", import.meta.url).href)});
const { stopBrowserMemory } = await import(${JSON.stringify(new URL("./browser-memory-runtime.ts", import.meta.url).href)});
const { runAs } = await import(${JSON.stringify(new URL("./owner.ts", import.meta.url).href)});
const source = { url: "https://example.com/research", title: "Public report", body: "The report describes lithium battery recycling.", partial: false };
browserMemory.configure({ researchEnabled: true, summarize: false });
connect({
  send(data) {
    const { id, op, args } = JSON.parse(data);
    let value = [];
    if (op === "tabs.list") value = [{ id: 1, url: source.url, title: source.title }];
    if (op === "probe") value = [{ frame: 0, url: source.url, title: source.title, text: source.body, markers: [], answered: [], frames: [] }];
    if (op === "relay" && args[1] === "extract") value = { url: source.url, title: source.title, text: source.body, truncated: false, memorySource: source };
    bridge.handleMessage(JSON.stringify({ id, value }));
  },
  close() {},
});
const invoke = (name, args) => runAs(process.pid, () => callTool(name, args));
const read = await invoke("extract", { tab: 1, save: false });
const checksDuringRead = checks;
const reason = "Used the report's recycling figures.";
const refused = await invoke("save_source", { receipt: read.memoryReceipt?.id, reason }).then(() => "saved", (error) => error.message);
const savedAfterRefusal = browserMemory.list().total;
publicCopyMatches = true;
const saved = await invoke("save_source", { receipt: read.memoryReceipt?.id, reason });
console.log(JSON.stringify({ checksDuringRead, line: formatResult(read).split("\\n").at(-1), receipt: read.memoryReceipt?.id, refused, savedAfterRefusal, saved: saved.page.url, checks }));
await stopBrowserMemory();
process.exit(0);
`;

test("a read holds its receipt without fetching the page signed out; save_source refuses a page whose signed-out copy differs", async () => {
  const result = await readFixture("public-check", PUBLIC_CHECK_SCRIPT);
  expect(result).toMatchObject({
    checksDuringRead: 0,
    refused: expect.stringContaining("signed-out visitor"),
    savedAfterRefusal: 0,
    saved: "https://example.com/research",
    checks: 2,
  });
  expect(result.line).toBe(`memoryReceipt: ${result.receipt}`);
});

test("memory routes enforce timing-safe page token on POST and browser GET /memory/api with security headers", async () => {
  const script = `
import { browserMemory } from ${JSON.stringify(new URL("./browser-memory.ts", import.meta.url).href)};
import { browserMemoryRoute, stopBrowserMemory } from ${JSON.stringify(new URL("./browser-memory-runtime.ts", import.meta.url).href)};
browserMemory.configure({ researchEnabled: true, summarize: false });
const pageUrl = new URL("http://127.0.0.1:37334/memory");
const pageRes = await browserMemoryRoute(new Request(pageUrl), pageUrl);
const html = await pageRes.text();
const token = /data-token="([^"]+)"/.exec(html)?.[1] ?? "";
const apiUrl = new URL("http://127.0.0.1:37334/memory/api");
const browserNoToken = await browserMemoryRoute(new Request(apiUrl, { headers: { "sec-fetch-site": "same-origin" } }), apiUrl);
const browserWithToken = await browserMemoryRoute(new Request(apiUrl, { headers: { "sec-fetch-site": "same-origin", "x-memory-token": token } }), apiUrl);
const directLocal = await browserMemoryRoute(new Request(apiUrl), apiUrl);
const postWrong = await browserMemoryRoute(new Request(apiUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "edit", id: "missing", token: "wrong" }) }), apiUrl);
const postRight = await browserMemoryRoute(new Request(apiUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "forget", all: true, token }) }), apiUrl);
console.log(JSON.stringify({
  hasToken: token.length > 0,
  xfo: pageRes.headers.get("x-frame-options"),
  coop: pageRes.headers.get("cross-origin-opener-policy"),
  corp: pageRes.headers.get("cross-origin-resource-policy"),
  browserNoToken: browserNoToken.status,
  browserWithToken: browserWithToken.status,
  directLocal: directLocal.status,
  postWrong: postWrong.status,
  postRight: postRight.status,
}));
await stopBrowserMemory();
process.exit(0);
`;
  expect(await readFixture("auth", script)).toEqual({
    hasToken: true,
    xfo: "DENY",
    coop: "same-origin",
    corp: "same-origin",
    browserNoToken: 403,
    browserWithToken: 200,
    directLocal: 200,
    postWrong: 403,
    postRight: 200,
  });
});
