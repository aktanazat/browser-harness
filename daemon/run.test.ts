import { expect, test } from "bun:test";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { pathToFileURL } from "node:url";
import { runner } from "../bench/bench.ts";
import { CALLER_TOOLS } from "./caller.ts";
import { checkStep } from "./guard.ts";
import { HarnessError } from "./failures.ts";
import { formatResult, runSteps, TOOLS } from "./tools.ts";

// A run's steps against a stand-in for its tools that records each call:
// open makes tabs 5, 6, ...; click is refused before any event, as one on a
// disabled control is (content.js); every other tool answers ok.
function tools() {
  const calls: [string, Record<string, unknown>][] = [];
  let next = 5;
  const call = async (tool: string, args: Record<string, unknown>): Promise<unknown> => {
    calls.push([tool, args]);
    if (tool === "open") return { id: next++ };
    if (tool === "click") throw new HarnessError("stale_view", "that control is disabled", { effect: "none" });
    return { ok: true };
  };
  return { calls, call };
}

// On 09-29 an eval after a goto failed for want of a tab.
test("a step without tab acts on the tab an earlier step named", async () => {
  const t = tools();
  await runSteps([{ tool: "goto", args: { tab: 9, url: "https://shop.example/" } }, { tool: "eval", args: { expression: "document.title" } }], t.call);
  expect(t.calls[1]).toEqual(["eval", { expression: "document.title", tab: 9 }]);
});

test("after the run closes its tab, it opens another and reads that one", async () => {
  const t = tools();
  const run = await runSteps([{ tool: "open", args: { url: "https://a.example/" } }, { tool: "close" }, { tool: "open", args: { url: "https://b.example/" } }, { tool: "extract" }], t.call);
  expect(run).toMatchObject({ steps: [{ value: { id: 5 } }, { value: { ok: true } }, { value: { id: 6 } }, { value: { ok: true } }], notRun: 0 });
  expect(t.calls.at(-1)).toEqual(["extract", { tab: 6 }]);
});

// An open of a file answers without a tab, its blank one closed: a step
// after it would otherwise read the page an earlier step opened.
test("a step without tab after an open of a file fails, naming that step, and is not sent", async () => {
  const t = tools();
  const call = async (tool: string, args: Record<string, unknown>) => (tool === "open" && String(args.url).endsWith(".csv") ? { url: args.url, file: "download", text: "a,b" } : t.call(tool, args));
  const run = await runSteps([{ tool: "open", args: { url: "https://shop.example/" } }, { tool: "open", args: { url: "https://shop.example/prices.csv" } }, { tool: "extract" }], call);
  expect(run.steps[2]).toMatchObject({ step: 3, tool: "extract", error: "step 2 opened a file, not a page, so no tab holds it: name the tab this step uses" });
  expect(t.calls.map(([tool]) => tool)).toEqual(["open"]);
});

// On 09-29 a run closed tab 801800, opened another, and snapshot 801800.
test("a step naming a tab the run closed fails with the step that closed it, and is not sent", async () => {
  const t = tools();
  const run = await runSteps([{ tool: "close", args: { tab: 7 } }, { tool: "open", args: { url: "https://shop.example/" } }, { tool: "snapshot", args: { tab: 7 } }], t.call);
  expect(run.steps[2]?.failure?.message).toBe(run.steps[2]?.error);
  expect(run.steps[2]).toMatchObject({
    step: 3,
    tool: "snapshot",
    error: expect.stringMatching(/\btab 7\b.*\bstep 1\b/),
    failure: { ok: false, code: "command_failed", effect: "none", retryable: false },
  });
  expect(t.calls.map(([tool]) => tool)).toEqual(["close", "open"]);
});

test("an effectful step naming a tab the run closed fails with effect none and is not sent", async () => {
  const t = tools();
  const run = await runSteps([{ tool: "close", args: { tab: 7 } }, { tool: "open", args: { url: "https://shop.example/" } }, { tool: "click", args: { tab: 7, ref: "1" } }], t.call);
  expect(run.steps[2]).toMatchObject({
    step: 3,
    tool: "click",
    error: expect.stringMatching(/\btab 7\b.*\bstep 1\b/),
    failure: { ok: false, code: "command_failed", effect: "none", retryable: false },
  });
  expect(t.calls.map(([tool]) => tool)).toEqual(["close", "open"]);
});

test("close and keep still run after a step fails, on the run's tab", async () => {
  const t = tools();
  const run = await runSteps([{ tool: "open", args: { url: "https://shop.example/" } }, { tool: "click", args: { ref: "4" } }, { tool: "extract" }, { tool: "keep" }], t.call);
  expect(run).toMatchObject({
    steps: [
      { step: 1, tool: "open", value: { id: 5 } },
      {
        step: 2,
        tool: "click",
        error: "that control is disabled",
        failure: { ok: false, code: "stale_view", effect: "none", retryable: true, message: "that control is disabled" },
      },
      { step: 4, tool: "keep", value: { ok: true } },
    ],
    notRun: 1,
  });
  expect(t.calls).toEqual([
    ["open", { url: "https://shop.example/" }],
    ["click", { tab: 5, ref: "4" }],
    ["keep", { tab: 5 }],
  ]);
});

// On 09-29 a run opened CarMax as tab 723049 and read tab 718331, his
// Gmail, and the agent took Gmail's text for CarMax's.
test("a step naming a tab the run did not open says so beside its answer", async () => {
  const t = tools();
  const run = await runSteps([{ tool: "open", args: { url: "https://carmax.example/" } }, { tool: "eval", args: { tab: 3, expression: "document.title" } }], t.call);
  expect(run.steps[1]).toEqual({ step: 2, tool: "eval", value: { ok: true, note: expect.stringMatching(/tab 3 .*\(5\)/) } });
});

// A bad later step used to fail only after earlier actions ran (09-30).
test.each([
  ["unknown tool", { tool: "clik", args: { ref: "#submit" } }],
  ["unknown parameter", { tool: "type", args: { ref: "#name", txt: "Ada" } }],
  ["missing parameter", { tool: "press", args: { tab: 7 } }],
  ["an invalid enum", { tool: "history", args: { go: "skip" } }],
  ["an invalid typed value", { tool: "wait", args: { ms: "forever" } }],
  ["a malformed snapshot", { tool: "click", args: { ref: "#submit", snapshot: { updates: "yes" } } }],
  ["conflicting arguments", { tool: "eval", args: { expression: "document.title", reader: "title" } }],
  ["repl", { tool: "repl", args: { code: "1 + 1" } }],
])("a later step with %s prevents every earlier action", async (_why, bad) => {
  const t = tools();
  const result = await runSteps([{ tool: "open", args: { url: "https://shop.example/" } }, bad, { tool: "close" }], t.call);
  expect(result).toMatchObject({ steps: [{ step: 2, tool: bad.tool, error: expect.any(String) }], notRun: 2 });
  expect(t.calls).toEqual([]);
});

test("accepted spellings and aliases route through the same tabs and cleanup", async () => {
  const t = tools();
  const result = await runSteps([
    { tool: "Open", args: { url: "https://shop.example/" } },
    { tool: "Select", args: { ref: "#size", value: "M" } },
    { tool: "Click", args: { ref: "#submit" } },
    { tool: "Extract" },
    { tool: "Keep" },
  ], t.call);
  expect(t.calls).toEqual([
    ["open", { url: "https://shop.example/" }],
    ["select", { tab: 5, ref: "#size", option: "M" }],
    ["click", { tab: 5, ref: "#submit" }],
    ["keep", { tab: 5 }],
  ]);
  expect(result).toMatchObject({ notRun: 1, steps: [
    { tool: "open", value: { id: 5 } },
    { tool: "select", value: { note: expect.stringContaining("used option for value") } },
    { tool: "click", failure: { code: "stale_view" } },
    { tool: "keep", value: { ok: true } },
  ] });
});

test("a standalone wait miss skips the next action but still cleans up", async () => {
  const t = tools();
  const wait = { ok: false, found: false, meanwhile: ["A previous page"] };
  const result = await runSteps([
    { tool: "eval", args: { expression: "document.title", read: true } },
    { tool: "wait", args: { tab: 7, text: "Receipt" } },
    { tool: "click", args: { ref: "#next" } },
    { tool: "keep" },
  ], (tool, args) => tool === "wait" ? Promise.resolve(wait) : t.call(tool, args), undefined, 7);
  expect(result).toMatchObject({ notRun: 1, steps: [
    { tool: "eval" },
    { tool: "wait", value: wait, failure: { code: "timeout", effect: "none" } },
    { tool: "keep" },
  ] });
  expect(t.calls.map(([tool]) => tool)).toEqual(["eval", "keep"]);
});

test("text the page did not keep stops dependent steps and preserves the receipt through cleanup", async () => {
  const t = tools();
  const value = { ok: true, kept: false, invalid: "Enter a valid name" };
  const result = await runSteps([
    { tool: "open", args: { url: "https://shop.example/" } },
    { tool: "type", args: { ref: "#name", text: "Sample" } },
    { tool: "click", args: { ref: "#next" } },
    { tool: "close" },
  ], (tool, args) => tool === "type" ? Promise.resolve(value) : t.call(tool, args));
  expect(result).toMatchObject({ notRun: 1, steps: [
    { step: 1, tool: "open" },
    { step: 2, tool: "type", value, failure: { code: "command_failed", retryable: false, effect: "possibly_effected" } },
    { step: 4, tool: "close", value: { ok: true } },
  ] });
  expect(t.calls).toEqual([["open", { url: "https://shop.example/" }], ["close", { tab: 5 }]]);
});

test("a refused close leaves its tab available for the keep step", async () => {
  const t = tools();
  const refused = { ok: false, error: "the page still has a form" };
  const result = await runSteps([
    { tool: "open", args: { url: "https://shop.example/" } },
    { tool: "close" },
    { tool: "extract" },
    { tool: "keep", args: { tab: 5 } },
  ], (tool, args) => tool === "close" ? Promise.resolve(refused) : t.call(tool, args));
  expect(result).toMatchObject({ notRun: 1, steps: [
    { tool: "open" },
    { tool: "close", value: refused, error: refused.error },
    { tool: "keep", value: { ok: true } },
  ] });
  expect(t.calls.at(-1)).toEqual(["keep", { tab: 5 }]);
});

test("cleanup uses the tab opened by a failed page check, not the previous tab", async () => {
  const t = tools();
  const refused = { id: 6, ok: false, warning: "the site opened an error page" };
  const result = await runSteps([
    { tool: "open", args: { url: "https://shop.example/" } },
    { tool: "open", args: { url: "https://shop.example/error" } },
    { tool: "extract" },
    { tool: "close", args: null },
  ], (tool, args) => args.url === "https://shop.example/error" ? Promise.resolve(refused) : t.call(tool, args));
  expect(result).toMatchObject({ notRun: 1, steps: [
    { tool: "open", value: { id: 5 } },
    { tool: "open", value: refused, error: refused.warning },
    { tool: "close", value: { ok: true } },
  ] });
  expect(t.calls.at(-1)).toEqual(["close", { tab: 6 }]);
});

test("runs still accept the CLI's empty host and a real click at a point", async () => {
  const t = tools();
  const registry = { ...TOOLS, ...CALLER_TOOLS };
  const inputs = [
    { tool: "tabs", args: { host: null } },
    { tool: "real_input", args: { tab: 7, do: "click", x: 10, y: 20 } },
    { tool: "type", args: { tab: 7, ref: "#field", text: "{{code}}", secret: "sms" } },
  ];
  const result = await runSteps(inputs, t.call, (tool, args) => checkStep(registry, tool, args));
  expect(result).toMatchObject({ notRun: 0, steps: inputs.map(({ tool }) => ({ tool, value: { ok: true } })) });
  expect(t.calls).toEqual(inputs.map(({ tool, args }) => [tool, args]));
});

test("runs accept dismiss: true on a text-targeted click step", async () => {
  const t = tools();
  const registry = { ...TOOLS, ...CALLER_TOOLS };
  const inputs = [
    { tool: "click", args: { tab: 7, ref: "Credits", dismiss: true } },
  ];
  const result = await runSteps(inputs, async (tool, args) => ({ ok: true, tool, args }), (tool, args) => checkStep(registry, tool, args));
  expect(result).toMatchObject({
    notRun: 0,
    steps: [{ step: 1, tool: "click", value: { ok: true, tool: "click", args: { tab: 7, ref: "Credits", dismiss: true } } }],
  });
});

test("an error inside the page data returned by eval does not stop a run", async () => {
  const t = tools();
  const value = { result: { ok: false, error: "text returned by the page" } };
  const result = await runSteps([
    { tool: "eval", args: { expression: "document.title", tab: 7 } },
    { tool: "extract" },
  ], (tool, args) => tool === "eval" ? Promise.resolve(value) : t.call(tool, args));
  expect(result).toMatchObject({ notRun: 0, steps: [{ value }, { tool: "extract" }] });
});

test("a failed inline read stops the run without losing the action's receipt", async () => {
  const t = tools();
  const receipt = { ok: true, effect: { added: 2 }, pageFailure: {
    ok: false, code: "timeout", effect: "none", retryable: true, message: "snapshot did not answer", next: "read the page again",
  } };
  const result = await runSteps([
    { tool: "click", args: { tab: 7, ref: "#save", snapshot: true } },
    { tool: "click", args: { ref: "#next" } },
    { tool: "keep" },
  ], (tool, args) => args.ref === "#save" ? Promise.resolve(receipt) : t.call(tool, args));
  expect(result).toMatchObject({ notRun: 1, steps: [
    { tool: "click", value: receipt, failure: { code: "timeout", effect: "possibly_effected", retryable: false } },
    { tool: "keep" },
  ] });
  expect(t.calls).toEqual([["keep", { tab: 7 }]]);
  expect(formatResult(result)).toContain('\"added\": 2');
  expect(formatResult(result)).toContain("page read failed: snapshot did not answer");
});

// Exercise the run's real requests in WebKit, not a fake that repeats the
// run's after argument. The bench's deadline stands in for waitStop.
test.skipIf(!runner).each([
  ["Submit", false, false, undefined],
  ["Respond", false, true, "No case found"],
  ["Submit", true, true, "Case Information"],
] as const)("a run waits on the page after %s (read between: %s)", async (button, readBetween, found, which) => {
  const proc = Bun.spawn([runner, join(import.meta.dir, "../extension")], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const lines = createInterface({ input: Readable.from(proc.stdout) })[Symbol.asyncIterator]();
  const ask = async (request: object): Promise<{ value?: unknown; error?: string }> => {
    proc.stdin.write(JSON.stringify(request) + "\n");
    const line = await lines.next();
    if (line.done) throw new Error("WebKit ended before answering");
    return JSON.parse(line.value);
  };
  try {
    await ask({ load: pathToFileURL(join(import.meta.dir, "../bench/fixtures/no-op-submit.html")).href });
    const result = await runSteps([
      { tool: "click", args: { tab: 7, ref: button } },
      ...(readBetween ? [{ tool: "extract" }] : []),
      { tool: "wait", args: { any: ["Case Information", "No case found"] } },
      { tool: "extract" },
    ], async (tool, args) => {
      const answer = await ask({ op: tool, args: tool === "click" ? [args.ref] : tool === "wait" ? [null, args] : [], timeout: tool === "wait" ? 200 : 2000 });
      if (answer.error === "bench: wait did not answer within 200 ms") return { found: false };
      if (answer.error) throw new Error(answer.error);
      return answer.value;
    });
    if (found) {
      expect(result.steps.find((step) => step.tool === "wait")).toMatchObject({ value: { found: true, which } });
      expect(result.notRun).toBe(0);
    } else {
      expect(result.steps.at(-1)).toMatchObject({ tool: "wait", error: expect.any(String) });
      expect(result.notRun).toBe(1);
    }
  } finally {
    proc.stdin.end();
    await proc.exited;
    await lines.return?.();
  }
}, 20_000);
