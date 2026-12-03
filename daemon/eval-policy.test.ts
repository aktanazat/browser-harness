import { expect, test } from "bun:test";
import { bridge } from "./bridge.ts";
import { connect } from "./fake-safari.ts";
import { callTool } from "./tools.ts";

// A stand-in extension on pages whose security policy forbids eval. The
// extension's world refuses code that mentions "strict" before running it
// (as content.js answers), and the page's world refuses code that mentions
// "csp" in WebKit's own words. Each world notes that it ran code.
const BLOCKED = "this page's security policy blocks eval; use snapshot or extract";
const WEBKIT = "Refused to evaluate a string as JavaScript because 'unsafe-eval' is not an allowed source of script in the following Content Security Policy directive: \"script-src 'self'\".";
const ran: string[] = [];
const readOps: string[] = [];
const reportingUrl = "https://first.example/article";
const missingFrame = { url: "https://frame.example/missing", title: "404 - Not Found" };
function answer(op: string, args: unknown[]): { value: unknown } | { error: string; failure?: unknown } {
  readOps.push(op === "relay" ? String(args[1]) : op);
  if (op === "tabs.url") return { value: reportingUrl };
  if (op === "relay" && args[1] === "tabInfo") return { value: { url: "https://later.example/missing", title: "404 - Not Found" } };
  if (op === "relay" && args[1] === "eval") {
    const code = Array.isArray(args[2]) ? String(args[2][0]) : "";
    if (code.includes("strict")) return { error: BLOCKED, failure: { code: "eval_compile_refused", effect: "none" } };
    ran.push("extension");
    if (code.includes("throw")) return { error: "TypeError: undefined is not an object" };
    if (code.includes("fixture-timeout")) return { error: "your code ran past 30 s", failure: { code: "timeout", effect: "possibly_effected" } };
    if (code.includes("fixture-meta")) return { value: { ok: true, result: "old document", ...(args[4] === 5 ? { evalSource: missingFrame } : {}) } };
    return { value: { ok: true, result: "extension" } };
  }
  if (op === "evalPage") {
    if (String(args[1]).includes("csp")) return { error: WEBKIT, failure: { code: "eval_compile_refused", effect: "none" } };
    ran.push("page");
    if (String(args[1]).includes("runtime")) return { error: "the script reports a Content Security Policy error" };
    if (String(args[1]).includes("fixture-meta")) return { value: { ok: true, result: "old document", ...(args[2] === 5 ? { evalSource: missingFrame } : {}) } };
    return { value: { ok: true, result: "page" } };
  }
  return { value: { ok: true } };
}
connect({
  send(raw: string) {
    const { id, op, args } = JSON.parse(raw) as { id: string; op: string; args: unknown[] };
    bridge.handleMessage(JSON.stringify({ id, ...answer(op, args) }));
  },
  close() {},
});
const run = (expression: string, page = false) => {
  ran.length = 0;
  return callTool("eval", { tab: 7, expression, page });
};

test("code the page's policy refuses in the extension's world runs once, in the page's world", async () => {
  expect(await run("'strict'")).toEqual({ ok: true, result: "page" });
  expect(ran).toEqual(["page"]);
});

test("code refused in both worlds fails with words that say what to use instead", async () => {
  await expect(run("'strict csp'")).rejects.toMatchObject({ code: "eval_compile_refused", effect: "none", message: BLOCKED });
  expect(ran).toEqual([]);
});

test("blocked eval that needs the isolated helper does not run in the page's world", async () => {
  await expect(run("sh.find('strict')")).rejects.toMatchObject({ code: "eval_compile_refused", effect: "none", message: expect.stringContaining("does not have sh") });
  expect(ran).toEqual([]);
});

test("a script that began but timed out keeps its effect warning alongside the time-limit hint", async () => {
  await expect(run("'fixture-timeout'")).rejects.toMatchObject({ code: "timeout", effect: "possibly_effected", retryable: false, message: expect.stringContaining("timeoutMs") });
  expect(ran).toEqual(["extension"]);
});

// Until 12-02 eval refused a timeoutMs past 5 minutes, though only an MCP client ends a call that soon.
test("an eval may run longer than 5 minutes when its call asks", async () => {
  ran.length = 0;
  expect(await callTool("eval", { tab: 7, expression: "1", timeoutMs: 20 * 60_000 })).toEqual({ ok: true, result: "extension" });
  expect(ran).toEqual(["extension"]);
});

// 10-07: page: true on Robinhood was refused twice with only "use
// snapshot, extract, or data", where eval without page would have run.
test("page: true runs only in the page's world, and its refusal points to eval without page", async () => {
  await expect(run("'csp'", true)).rejects.toThrow("Without page, eval runs in the extension's world, which this page allows");
  expect(ran).toEqual([]);
});

test("a runtime error mentioning security policy does not claim the script never ran", async () => {
  await expect(run("'runtime'", true)).rejects.toThrow("the script reports a Content Security Policy error");
  expect(ran).toEqual(["page"]);
});

test("an error the code itself throws is reported, not run again in the page's world", async () => {
  await expect(run("throw 1")).rejects.toThrow("TypeError: undefined is not an object");
  expect(ran).toEqual(["extension"]);
});

test.each([false, true])("eval classifies only the document it read, page=%s", async (page) => {
  readOps.length = 0;
  const result = await callTool("eval", { tab: 7, expression: 'f5:"fixture-meta"', page, read: true }, true);
  expect(result).toMatchObject({ result: "old document", url: missingFrame.url, pageState: { kind: "error" } });
  expect(result).not.toHaveProperty("evalSource");
  expect(readOps.filter((op) => op !== "tabs.url")).toEqual([page ? "evalPage" : "eval"]);
});

test("an older bridge with no eval identity leaves its result unclassified", async () => {
  readOps.length = 0;
  expect(await callTool("eval", { tab: 7, expression: '"fixture without source"', read: true }, true)).toEqual({ ok: true, result: "extension" });
  expect(readOps.filter((op) => op !== "tabs.url")).toEqual(["eval"]);
});
