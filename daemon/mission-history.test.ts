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

test("history has fixed session, call, byte and age bounds", async () => {
  let time = now;
  const path = join(folder(), "history.json");
  const history = new MissionHistory(knownTool, path, () => time);
  for (let i = 0; i < 105; i++) history.save(mission({ active: now + i, calls: Array.from({ length: 205 }, (_, j) => ({ t: now + j, tool: "click", tab: j + 1, outcome: "done" })) }));
  expect(history.list()).toHaveLength(100);
  expect(history.list().every((m) => m.calls.length === 200)).toBe(true);
  for (let i = 0; i < 3; i++) history.save(mission({ active: now + 200 + i, calls: Array.from({ length: 200 }, (_, j) => ({ t: now + j, tool: "shot", outcome: "done", evidence: Array.from({ length: 16 }, () => summary) })) }));
  await history.flush();
  expect(statSync(path).size).toBeLessThanOrEqual(2 * 1024 * 1024);
  time += 31 * 24 * 60 * 60_000;
  expect(history.list()).toEqual([]);
  await history.cleanup();
  expect(JSON.parse(readFileSync(path, "utf8")).missions).toEqual([]);
});

test("the byte limit preserves the newest contiguous sessions when saving a large burst", async () => {
  const path = join(folder(), "history.json");
  const history = new MissionHistory(knownTool, path, () => now);
  const evidence = Array.from({ length: 16 }, () => summary);
  const calls = Array.from({ length: 200 }, (_, j) => ({ t: now + j, tool: "shot", outcome: "done", evidence }));
  const entries = Array.from({ length: 8 }, (_, j) => mission({ active: now + j, calls }));
  await history.save(...entries);
  const retained = history.list();
  expect(retained.length).toBeGreaterThan(1);
  expect(retained.length).toBeLessThan(entries.length);
  expect(retained.map((r) => r.id)).toEqual(entries.slice(-retained.length).toReversed().map((r) => r.id));
  expect(statSync(path).size).toBeLessThanOrEqual(2 * 1024 * 1024);
  expect(new MissionHistory(knownTool, path, () => now).list().map((r) => r.id)).toEqual(retained.map((r) => r.id));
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

test("picture count retention removes only expired generated capture bundles and leaves explicit gaps", async () => {
  const path = join(folder(), "history.json");
  const history = new MissionHistory(knownTool, path, () => now);
  const entry = mission();
  const calls = [];
  let expired: CaptureResult | undefined;
  for (let i = 0; i < 101; i++) {
    const id = randomUUID();
    const saved = await capture(history.pictureOutput(entry.id, id));
    expired ??= saved;
    calls.push({ t: now + i, tool: "click", outcome: "done", picture: picture(id, saved) });
  }
  await history.save({ ...entry, calls });
  expect(history.list()[0].calls[0].picture).toMatchObject({ missing: "picture expired" });
  expect(history.list()[0].calls.filter((c) => c.picture && "receipt" in c.picture)).toHaveLength(100);
  const unrelated = join(dirname(history.pictureOutput(entry.id, randomUUID())), "unrelated.txt");
  writeFileSync(unrelated, "keep this");
  await history.cleanup();
  if (!expired) throw new Error("expired picture fixture missing");
  expect(existsSync(expired.evidence.path)).toBe(false);
  expect(readFileSync(unrelated, "utf8")).toBe("keep this");
  const kept = history.list()[0].calls.at(-1)?.picture;
  if (!kept || !("receipt" in kept)) throw new Error("newest picture missing");
  expect((await verifyEvidence(kept.receipt)).image.byteLength).toBe(Buffer.from(PIXEL, "base64").byteLength);
});

test("age retention deletes generated images and restart cleanup removes an orphaned generated picture", async () => {
  let time = now;
  const path = join(folder(), "history.json");
  const history = new MissionHistory(knownTool, path, () => time);
  const entry = mission();
  const id = randomUUID();
  const saved = await capture(history.pictureOutput(entry.id, id));
  const orphan = await capture(history.pictureOutput(entry.id, randomUUID()));
  await history.save({ ...entry, calls: [{ t: now, tool: "click", outcome: "done", picture: picture(id, saved) }] });
  const restarted = new MissionHistory(knownTool, path, () => time);
  await restarted.cleanup();
  expect(existsSync(orphan.evidence.path)).toBe(false);
  expect(existsSync(saved.evidence.path)).toBe(true);
  time += 31 * 24 * 60 * 60_000;
  expect(restarted.list()).toEqual([]);
  await restarted.cleanup();
  expect(existsSync(saved.evidence.path)).toBe(false);
});

test("retained PNG storage stays within its byte budget after cleanup and restart", async () => {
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
  const paths = new Set<string>();
  for (let i = 0; i < 8; i++) {
    const id = randomUUID();
    const saved = await saveCapture({ ...fixture, data }, history.pictureOutput(entry.id, id));
    const verified = await verifyEvidence(saved.evidence.path);
    paths.add(saved.path);
    paths.add(verified.path);
    calls.push({ t: now + i, tool: "click", outcome: "done", picture: { ...picture(id, saved), bytes: image.byteLength } });
  }
  await history.save({ ...entry, calls });
  const restarted = new MissionHistory(knownTool, path, () => now);
  await restarted.cleanup();
  const storedBytes = [...paths].reduce((sum, file) => sum + (existsSync(file) ? statSync(file).size : 0), 0);
  expect(storedBytes).toBeLessThanOrEqual(128 * 1024 * 1024);
  const retained = restarted.list()[0].calls;
  expect(retained[0].picture).toMatchObject({ missing: "picture expired" });
  const newest = retained.at(-1)?.picture;
  if (!newest || !("receipt" in newest)) throw new Error("newest picture missing");
  expect((await verifyEvidence(newest.receipt)).image.equals(image)).toBe(true);
});
