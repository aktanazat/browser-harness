import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { flushCalls, lastDay, logCall, logDrop, openCalls } from "./calls.ts";
import { failureOf, HarnessError } from "./failures.ts";

// browser status prints the last day of this log, which must not keep what
// a call typed or the address of the page it read.
test("status counts actual calls and smoke-test calls separately even on the same local address", async () => {
  const dir = mkdtempSync(join(tmpdir(), "calls-"));
  const path = join(dir, "calls.jsonl");
  writeFileSync(path, `${JSON.stringify({ t: new Date(Date.now() - 2 * 86_400_000).toISOString(), tool: "click", outcome: "timeout" })}\n`);
  try {
    openCalls(path);
    const t = Date.now();
    logCall({ t, ms: 40, owner: 7, task: JSON.stringify(["session", "agent"]), tool: "type", args: { text: "hunter2", url: "https://bank.example/login?session=abc" }, reply: { ok: true, value: { ok: true } }, bytes: 20 });
    logCall({ t, ms: 30000, owner: 7, task: undefined, tool: "click", args: { ref: "e1" }, reply: { ok: false, failure: failureOf(new HarnessError("timeout", "the page did not answer")) }, bytes: 90 });
    logCall({ t, ms: 12, owner: undefined, task: undefined, tool: "extract", args: {}, reply: { ok: true, value: { error: "that tab is gone" } }, bytes: 50 });
    logDrop({ cause: "too_large", code: 1006, lost: 2 });
    logCall({ t, ms: 1, owner: 7, task: undefined, selfTest: true, tool: "open", args: { url: "http://127.0.0.1:8787" }, reply: { ok: false, failure: failureOf(new HarnessError("timeout", "fixture did not answer")) }, bytes: 90 });
    logCall({ t, ms: 1, owner: 7, task: undefined, tool: "open", args: { url: "http://127.0.0.1:8787" }, reply: { ok: true, value: {} }, bytes: 20 });
    const day = await lastDay();
    expect([day.calls, day.failures.timeout, Object.values(day.failures).reduce((a, b) => a + b, 0), day.drops]).toEqual([4, 1, 2, { too_large: 1 }]);
    expect(day.selfTests).toEqual({ calls: 1, failures: { timeout: 1 } });
    const log = readFileSync(path, "utf8");
    expect(log).toContain("bank.example");
    expect(log).not.toContain("hunter2");
    expect(log).not.toContain("session=abc");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the call log counts a partial map without logging any page data", async () => {
  const dir = mkdtempSync(join(tmpdir(), "calls-"));
  const path = join(dir, "calls.jsonl");
  try {
    openCalls(path);
    const url = "https://map.example/private?query=do-not-log";
    const unread = `${url}&part=unread`;
    const pages = [
      { url, ms: 10, ok: true, items: [
        { url: `${url}&part=read`, ms: 3, ok: true, value: { text: "private page text" } },
        { url: `${url}&part=wall`, ms: 4, ok: true, value: { pageState: { kind: "login_wall" } } },
        { url: unread, ms: 3, ok: false, error: "private timeout detail" },
      ] },
      { url: `${url}&part=failed`, ms: 20, ok: false, error: "private error detail" },
      { url: `${url}&part=in-flight`, ms: 30, ok: false, error: "unfinished when map's 50 s ran out; the action result is unknown" },
    ];
    logCall({ t: Date.now(), ms: 50, owner: undefined, task: undefined, tool: "map",
      args: { urls: [url], query: "private search query" },
      reply: { ok: true, value: { pages, urls: [unread, `${url}&part=past-max`] } }, bytes: 123 });
    await flushCalls();
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
      t: expect.any(String), tool: "map", ms: 50, outcome: "ok", bytes: 123,
      pages: { read: 2, notContent: 1, failed: 1, unfinished: 3 },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Until 12-09 lines older than a week were deleted.
test("the call log keeps every line, however old, and the last day counts only that day", async () => {
  const dir = mkdtempSync(join(tmpdir(), "calls-keep-"));
  const path = join(dir, "calls.jsonl");
  const t = Date.now();
  const old = Array.from({ length: 40_000 }, (_, i) => `${JSON.stringify({ t: new Date(t - 30 * 86_400_000 + i).toISOString(), tool: "info", outcome: "old" })}\n`).join("");
  writeFileSync(path, old);
  try {
    openCalls(path);
    const record = { t, ms: 1, owner: undefined, task: undefined, tool: "info", args: {}, reply: { ok: true as const, value: {} }, bytes: 2 };
    for (let i = 0; i < 1_003; i++) logCall(record);
    const day = await lastDay();
    expect(day.calls).toBe(1_003);
    expect(day.failures).toEqual({});
    const stored = readFileSync(path, "utf8");
    expect(stored).toStartWith(old);
    expect(stored.trimEnd().split("\n")).toHaveLength(41_003);
  } finally {
    await flushCalls();
    rmSync(dir, { recursive: true, force: true });
  }
});
