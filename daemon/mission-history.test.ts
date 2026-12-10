import { afterEach, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import * as files from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { crc32, deflateSync, inflateSync } from "node:zlib";
import { saveCapture, verifyEvidence, type CaptureResult } from "./evidence.ts";
import { captureSummaries, MissionHistory } from "./mission-history.ts";
import { captureFixture } from "./fake-safari.ts";
import { TOOLS } from "./tools.ts";

const knownTool = (name: string) => Object.hasOwn(TOOLS, name);

const directories: string[] = [];
const folder = () => {
  const path = mkdtempSync(join(tmpdir(), "mission-history-"));
  directories.push(path);
  return path;
};
afterEach(() => { for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true }); });
const now = Date.UTC(2026, 9, 21);
const mission = (extra: Record<string, unknown> = {}) => ({ id: randomUUID(), owner: 120, process: "bun", since: now, active: now, raised: 1, status: "working", calls: [], ...extra });
const summary = { sha256: "a".repeat(64), capturedAt: new Date(now).toISOString(), width: 1, height: 1, masked: 1, url: "https://example.com" };
const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const capture = (out: string) => saveCapture({ data: PIXEL, source: { url: "https://example.com/?token=not-in-history", title: "Private title", capturedAt: new Date(now).toISOString(), width: 1, height: 1, viewport: { width: 1, height: 1, devicePixelRatio: 1 }, privacy: { masked: 1 } } }, out);

function picture(id: string, saved: CaptureResult) {
  return { id, receipt: saved.evidence.path, bytes: Buffer.from(PIXEL, "base64").byteLength, capture: captureSummaries(saved)[0] };
}

test("a fresh process reads durable calls as read-only interrupted history, never as live controls", async () => {
  const path = join(folder(), "history.json");
  const history = new MissionHistory(knownTool, path, () => now);
  const tools = ["click", "harvest", "memory", "pages", "save_source", "search_page"];
  const entry = mission({ spaces: [randomUUID()], pictures: true, calls: [...tools, "follow", "constructor"].map((tool) => ({ t: now, tool, tab: 4, outcome: "running" })) });
  await history.save(entry);
  const script = `import { MissionHistory } from ${JSON.stringify(new URL("./mission-history.ts", import.meta.url).href)}; import { TOOLS } from ${JSON.stringify(new URL("./tools.ts", import.meta.url).href)}; console.log(JSON.stringify(new MissionHistory((name) => Object.hasOwn(TOOLS, name), ${JSON.stringify(path)}, () => ${now}).list()));`;
  const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
  try {
    const [text, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ code, error }).toEqual({ code: 0, error: "" });
    expect(JSON.parse(text)).toEqual([expect.objectContaining({ id: entry.id, controls: false, status: "ended", interrupted: true, calls: [...tools, "unknown", "unknown"].map((tool) => expect.objectContaining({ tool, outcome: "interrupted" })) })]);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(path)).mode & 0o777).toBe(0o700);
  } finally {
    if (child.exitCode === null) { child.kill(); await child.exited; }
  }
});

test.each([false, true])("restart restores inspection-only restrictions only for interrupted work, ended=%s", async (ended) => {
  const path = join(folder(), "history.json");
  const missionUrl = new URL("./mission.ts", import.meta.url).href;
  const historyUrl = new URL("./mission-history.ts", import.meta.url).href;
  const script = `
    import { randomUUID } from "node:crypto";
    import { MissionHistory } from ${JSON.stringify(historyUrl)};
    import { openMissionHistory, watched } from ${JSON.stringify(missionUrl)};
    const now = Date.now();
    const history = new MissionHistory(() => false, ${JSON.stringify(path)});
    await history.save({id:randomUUID(),owner:process.pid,process:"bun",since:now,active:now,raised:0,status:${JSON.stringify(ended ? "ended" : "working")},${ended ? "ended:now," : ""}inspectionOnly:true,calls:[]});
    openMissionHistory(${JSON.stringify(path)});
    let dispatched = 0;
    let code = null;
    try { await watched(process.pid, "eval", {}, async () => { dispatched++; }); }
    catch (error) { code = error.code; }
    console.log(JSON.stringify({dispatched,code}));
  `;
  const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
  try {
    const [text, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ code, error }).toEqual({ code: 0, error: "" });
    expect(JSON.parse(text)).toEqual(ended ? { dispatched: 1, code: null } : { dispatched: 0, code: "blocked" });
  } finally {
    if (child.exitCode === null) { child.kill(); await child.exited; }
  }
});

test("a burst of calls leaves the history file alone until the process exits, which writes every call", async () => {
  const path = join(folder(), "history.json");
  const missionUrl = new URL("./mission.ts", import.meta.url).href;
  const script = `
    import { statSync } from "node:fs";
    import { openMissionHistory, watched } from ${JSON.stringify(missionUrl)};
    openMissionHistory(${JSON.stringify(path)});
    const before = statSync(${JSON.stringify(path)}, { throwIfNoEntry: false })?.ino ?? null;
    for (const tool of [...Array(18).fill("eval"), "search_page", "real_input", "private-label"]) await watched(undefined, tool, {}, async () => ({ ok: true }));
    console.log(JSON.stringify({ before, after: statSync(${JSON.stringify(path)}, { throwIfNoEntry: false })?.ino ?? null }));
    process.exit(0);
  `;
  const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
  try {
    const [text, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ code, error }).toEqual({ code: 0, error: "" });
    const { before, after } = JSON.parse(text);
    expect(after).toBe(before);
    const stored: { missions: { calls: { tool: string; outcome: string }[] }[] } = JSON.parse(readFileSync(path, "utf8"));
    const calls = stored.missions.flatMap((m) => m.calls);
    expect(calls.map((c) => c.tool)).toEqual([...Array(18).fill("eval"), "search_page", "real_input", "unknown"]);
    expect(calls.every((c) => c.outcome === "done")).toBe(true);
  } finally {
    if (child.exitCode === null) { child.kill(); await child.exited; }
  }
});

test("durable history defaults to structural fields and drops typed values, page text, query tokens, titles, paths, and capabilities", async () => {
  const path = join(folder(), "history.json");
  const history = new MissionHistory(knownTool, path, () => now);
  const address = new URL("https://example.com/private/secret?token=query-secret#fragment");
  address.username = "fixture-user";
  address.password = "fixture-password";
  await history.save(mission({ process: "secret-process-name", secret: "page-control-token", calls: [{
    t: now, tool: "type", tab: 7, args: "text=typed-password", text: "typed-password", error: "body-secret", outcome: "failed", code: "invalid_argument",
    evidence: [{ ...summary, url: address.href, title: "page-title-secret", path: "/private/screenshot-secret.png" }],
    screenshot: PIXEL,
  }, { t: now + 1, tool: "tool-name-secret", args: "another secret", outcome: "done" }] }));
  const saved = readFileSync(path, "utf8");
  for (const value of ["typed-password", "body-secret", "query-secret", "page-title-secret", "screenshot-secret", "page-control-token", "fixture-user", "fixture-password", "tool-name-secret", "secret-process-name", PIXEL]) expect(saved).not.toContain(value);
  const shown = history.list()[0];
  expect(shown.process).toBeNull();
  expect(shown.calls[0]).toMatchObject({ tool: "type", args: "tab=7", code: "invalid_argument", evidence: [{ ...summary, url: "https://example.com" }] });
  expect(shown.calls[1].tool).toBe("unknown");
});

test("a failed call retains the HTTP failure and error class without private page details", async () => {
  const path = join(folder(), "history.json");
  const history = new MissionHistory(knownTool, path, () => now);
  await history.save(mission({ calls: [{
    t: now, ms: 100, tool: "click", tab: 7, outcome: "failed", code: "stale_view",
    failureContext: {
      at: now + 100, tab: 7, page: "https://fixture.example/private/profile?token=hidden",
      network: [{ t: now + 90, method: "GET", url: "https://fixture.example/api/private?key=hidden", status: 503 }],
      console: [{ t: now + 95, uncaught: true, error: "TypeError: private-balance" }], unavailable: [],
    },
  }] }));
  const context = history.list()[0].calls[0].failureContext;
  expect(context).toMatchObject({
    page: { origin: "https://fixture.example", path: "/…/…" },
    network: [{ method: "GET", path: "/…/…", status: 503 }],
    console: [{ error: "TypeError" }],
    unavailable: [],
  });
  const saved = readFileSync(path, "utf8");
  for (const secret of ["private", "profile", "hidden", "private-balance"]) expect(saved).not.toContain(secret);
  expect(new MissionHistory(knownTool, path, () => now + 200).list()[0].calls[0].failureContext).toEqual(context);
});

test("capture summaries come only from actual evidence results and never collect screenshot bytes or page text", () => {
  const evidence = { ...summary, privacy: { masked: 2 }, title: "not retained", path: "/private/raw.png", url: "https://example.com/path?token=not-retained" };
  expect(captureSummaries({ snapshot: "page text", data: PIXEL, sha256: summary.sha256 })).toEqual([]);
  expect(captureSummaries({ steps: [{ value: { evidence, data: PIXEL } }, { value: { evidence } }] })).toEqual([{ ...summary, masked: 2, url: "https://example.com" }]);
  expect(captureSummaries({ files: [{ evidence }], pages: [{ evidence }] })).toEqual([{ ...summary, masked: 2, url: "https://example.com" }]);
});

// Until 12-09 a run kept 16 capture receipts from the first 100 items, 6 levels deep.
test("capture summaries walk the whole result, past 16 receipts, 100 items and 6 levels", () => {
  const sha = (i: number) => i.toString(16).padStart(64, "0");
  const many = Array.from({ length: 150 }, (_, i) => ({ evidence: { ...summary, sha256: sha(i + 1) } }));
  let deep: Record<string, unknown> = { evidence: { ...summary, sha256: sha(999) } };
  for (let i = 0; i < 10; i++) deep = { value: deep };
  const cyclic: Record<string, unknown> = { evidence: { ...summary, sha256: sha(1000) } };
  cyclic.value = cyclic;
  expect(captureSummaries({ results: [...many, deep, cyclic] }).map((s) => s.sha256)).toEqual([...many.map((m) => m.evidence.sha256), sha(999), sha(1000)]);
});

// Until 12-09 a failed call kept the last 5 failing requests and 3 console errors, and a context past 4 KB was dropped.
test("a failed call keeps every failing request and console error in its window", async () => {
  const history = new MissionHistory(knownTool, join(folder(), "history.json"), () => now);
  const network = Array.from({ length: 60 }, (_, i) => ({ t: now + 10 + i, method: "GET", url: `https://fixture.example/api/${i}`, status: 503 }));
  const console = Array.from({ length: 40 }, (_, i) => ({ t: now + 10 + i, uncaught: true, error: "TypeError: broken" }));
  await history.save(mission({ calls: [{ t: now, ms: 100, tool: "click", tab: 7, outcome: "failed", failureContext: { at: now + 100, tab: 7, page: "https://fixture.example/", network, console, unavailable: [] } }] }));
  const context = history.list()[0].calls[0].failureContext;
  expect(context?.network).toHaveLength(60);
  expect(context?.console).toHaveLength(40);
});

// Until 12-09 duration was clamped to a day, tiles to 1,000, sizes to 100,000 pixels, and a picture past 16 MiB was dropped.
test("a call records its real duration, tile count, capture size and picture size", async () => {
  const path = join(folder(), "history.json");
  const history = new MissionHistory(knownTool, path, () => now);
  const entry = mission();
  const id = randomUUID();
  const saved = await capture(history.pictureOutput(entry.id, id));
  const big = { ...summary, height: 250_000, tiles: 2_000 };
  await history.save({ ...entry, calls: [{ t: now, ms: 3 * 86_400_000, tool: "shot", outcome: "done", evidence: [big], picture: { ...picture(id, saved), bytes: 40 * 1024 * 1024 } }] });
  const call = new MissionHistory(knownTool, path, () => now).list()[0].calls[0];
  expect(call).toMatchObject({ ms: 3 * 86_400_000, evidence: [{ height: 250_000, tiles: 2_000 }], picture: { id, bytes: 40 * 1024 * 1024 } });
});

// Until 12-09 history kept 100 sessions of 200 calls, 2 MiB on disk, for 30 days.
test("history keeps every session and call, past 100 sessions, 200 calls, 2 MiB and 30 days", async () => {
  let time = now;
  const path = join(folder(), "history.json");
  const history = new MissionHistory(knownTool, path, () => time);
  for (let i = 0; i < 105; i++) history.save(mission({ active: now + i, calls: Array.from({ length: 205 }, (_, j) => ({ t: now + j, tool: "click", tab: j + 1, outcome: "done" })) }));
  const evidence = Array.from({ length: 16 }, () => summary);
  for (let i = 0; i < 8; i++) history.save(mission({ active: now + 200 + i, calls: Array.from({ length: 200 }, (_, j) => ({ t: now + j, tool: "shot", outcome: "done", evidence })) }));
  await history.flush();
  expect(statSync(path).size).toBeGreaterThan(2 * 1024 * 1024);
  time += 31 * 24 * 60 * 60_000;
  expect(history.list()).toHaveLength(113);
  expect(history.list().filter((m) => m.calls.length === 205)).toHaveLength(105);
  await history.cleanup();
  expect(new MissionHistory(knownTool, path, () => time).list()).toHaveLength(113);
});

test("overlapping saves leave the last complete history on disk, including an exit during an unfinished write", async () => {
  const path = join(folder(), "history.json");
  const history = new MissionHistory(knownTool, path, () => now);
  const entry = mission();
  const read = () => JSON.parse(readFileSync(path, "utf8")).missions[0];
  await history.save(entry);
  const secondWrite = Promise.withResolvers<void>();
  const finishSecond = Promise.withResolvers<void>();
  const open = files.open;
  let attempts = 0;
  const writer = spyOn(files, "open").mockImplementation(async (...args) => {
    const fd = await open(...args);
    if (String(args[0]).startsWith(`${path}.`) && ++attempts === 2) {
      secondWrite.resolve();
      await finishSecond.promise;
    }
    return fd;
  });
  try {
    const first = history.save({ ...entry, raised: 2 });
    expect(read().raised).toBe(1);
    const latest = history.save({ ...entry, raised: 3 });
    await secondWrite.promise;
    try { expect(read().raised).toBe(2); }
    finally {
      finishSecond.resolve();
      await Promise.all([first, latest]);
    }
    expect(read().raised).toBe(3);
  } finally {
    finishSecond.resolve();
    writer.mockRestore();
  }
  const pending = history.save({ ...entry, raised: 4 });
  history.flushOnExit();
  expect(read().raised).toBe(4);
  await pending;
  expect(read().raised).toBe(4);
});

test("retained action pictures survive a fresh store while arbitrary local paths and picture traversal are refused", async () => {
  const path = join(folder(), "history.json");
  const history = new MissionHistory(knownTool, path, () => now);
  const entry = mission();
  const id = randomUUID();
  const saved = await capture(history.pictureOutput(entry.id, id));
  await history.save({ ...entry, calls: [{ t: now, tool: "click", outcome: "done", picture: picture(id, saved) }, { t: now + 1, tool: "click", outcome: "done", picture: { ...picture(randomUUID(), saved), receipt: "/etc/passwd" } }] });
  const restored = new MissionHistory(knownTool, path, () => now);
  const calls = restored.list()[0].calls;
  expect(calls[0].picture).toMatchObject({ id, capture: { ...summary, sha256: saved.evidence.sha256 } });
  expect(calls[1].picture).toBeUndefined();
  expect(() => history.pictureOutput("../outside", id)).toThrow();
  expect(() => history.pictureOutput(entry.id, "../outside")).toThrow();
  await restored.cleanup();
  const kept = calls[0].picture;
  if (!kept || !("receipt" in kept)) throw new Error("retained picture missing");
  expect((await verifyEvidence(kept.receipt)).image).toEqual(Buffer.from(PIXEL, "base64"));
});

// Until 12-09 pictures past the newest 100 were expired and deleted.
test("every action picture is kept, past 100, and cleanup removes only unreferenced bundles", async () => {
  const path = join(folder(), "history.json");
  const history = new MissionHistory(knownTool, path, () => now);
  const entry = mission();
  const calls = [];
  let first: CaptureResult | undefined;
  for (let i = 0; i < 101; i++) {
    const id = randomUUID();
    const saved = await capture(history.pictureOutput(entry.id, id));
    first ??= saved;
    calls.push({ t: now + i, tool: "click", outcome: "done", picture: picture(id, saved) });
  }
  const orphan = await capture(history.pictureOutput(entry.id, randomUUID()));
  await history.save({ ...entry, calls });
  expect(history.list()[0].calls.filter((c) => c.picture && "receipt" in c.picture)).toHaveLength(101);
  const unrelated = join(dirname(history.pictureOutput(entry.id, randomUUID())), "unrelated.txt");
  writeFileSync(unrelated, "keep this");
  await new MissionHistory(knownTool, path, () => now).cleanup();
  if (!first) throw new Error("first picture fixture missing");
  expect(existsSync(first.evidence.path)).toBe(true);
  expect(existsSync(orphan.evidence.path)).toBe(false);
  expect(readFileSync(unrelated, "utf8")).toBe("keep this");
});

// Until 12-09 pictures were deleted after 30 days.
test("pictures stay past 30 days", async () => {
  let time = now;
  const path = join(folder(), "history.json");
  const history = new MissionHistory(knownTool, path, () => time);
  const entry = mission();
  const id = randomUUID();
  const saved = await capture(history.pictureOutput(entry.id, id));
  await history.save({ ...entry, calls: [{ t: now, tool: "click", outcome: "done", picture: picture(id, saved) }] });
  time += 31 * 24 * 60 * 60_000;
  const restarted = new MissionHistory(knownTool, path, () => time);
  await restarted.cleanup();
  expect(restarted.list()[0].calls[0].picture).toMatchObject({ id, receipt: saved.evidence.path });
  expect(existsSync(saved.evidence.path)).toBe(true);
});

// Until 12-09 stored pictures past 128 MiB were expired.
test("retained PNG storage keeps every picture past 128 MiB after cleanup and restart", async () => {
  const path = join(folder(), "history.json");
  const history = new MissionHistory(knownTool, path, () => now);
  const entry = mission();
  const fixture = captureFixture("https://example.com/public-image", 1536, 1536);
  const original = Buffer.from(fixture.data, "base64");
  const headerBytes = 8 + 12 + 13;
  const packedLength = original.readUInt32BE(headerBytes);
  const packed = deflateSync(inflateSync(original.subarray(headerBytes + 8, headerBytes + 8 + packedLength)), { level: 0 });
  const block = Buffer.alloc(packed.length + 12);
  block.writeUInt32BE(packed.length);
  block.write("IDAT", 4, "ascii");
  packed.copy(block, 8);
  block.writeUInt32BE(crc32(block.subarray(4, block.length - 4)), block.length - 4);
  const image = Buffer.concat([original.subarray(0, headerBytes), block, original.subarray(headerBytes + packedLength + 12)]);
  const data = image.toString("base64");
  const calls = [];
  for (let i = 0; i < 8; i++) {
    const id = randomUUID();
    const saved = await saveCapture({ ...fixture, data }, history.pictureOutput(entry.id, id));
    calls.push({ t: now + i, tool: "click", outcome: "done", picture: { ...picture(id, saved), bytes: image.byteLength } });
  }
  expect(image.byteLength * 2 * 8).toBeGreaterThan(128 * 1024 * 1024);
  await history.save({ ...entry, calls });
  const restarted = new MissionHistory(knownTool, path, () => now);
  await restarted.cleanup();
  for (const call of restarted.list()[0].calls) {
    if (!call.picture || !("receipt" in call.picture)) throw new Error("picture missing");
    expect((await verifyEvidence(call.picture.receipt)).image.equals(image)).toBe(true);
  }
});
