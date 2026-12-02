import { expect, test } from "bun:test";
import { runInNewContext } from "node:vm";
import { inputStateTool } from "./input-state.ts";

const initial = { tab: 7, frame: 0, focus: false, after: -1, ms: 0 };

test("input_state returns only validated completion count and focus", async () => {
  const tool = inputStateTool(async () => ({ marks: 3, focus: true, privateText: "not returned" }));
  expect(await tool.run(initial)).toEqual({ marks: 3, focus: true });
});

test.each([
  { name: "an expression", extra: { expression: "document.body.innerText" } },
  { name: "page-world execution", extra: { page: true } },
  { name: "an unbounded wait", extra: { ms: 3001 } },
  { name: "a negative wait", extra: { ms: -1 } },
  { name: "a fractional frame", extra: { frame: 0.5 } },
  { name: "a frame expression", extra: { frame: "1:document.body.innerText" } },
  { name: "a nonfinite completion count", extra: { after: Number.NaN } },
  { name: "a nonboolean focus request", extra: { focus: 1 } },
])("input_state refuses $name before reaching the browser", async ({ extra }) => {
  const reached: unknown[] = [];
  const tool = inputStateTool(async (...args) => {
    reached.push(args);
    return { marks: 0, focus: false };
  });
  await expect(tool.run({ ...initial, ...extra })).rejects.toMatchObject({ code: "invalid_argument", effect: "none" });
  expect(reached).toEqual([]);
});

test.each([
  { marks: -1, focus: true },
  { marks: 1, focus: "true" },
  { marks: Number.POSITIVE_INFINITY, focus: false },
  null,
])("input_state refuses malformed page state %j", async (result) => {
  const tool = inputStateTool(async () => result);
  await expect(tool.run(initial)).rejects.toMatchObject({ code: "unavailable", effect: "none" });
});

test("native dispatch needs document support and refuses an old extension before sending input", async () => {
  const tool = inputStateTool(async () => ({ marks: 0, focus: true }));
  await expect(tool.run({ ...initial, binding: { target: true } })).rejects.toMatchObject({
    code: "unavailable", effect: "none", retryable: false,
  });
});

test("the content script reports focus and counts only trusted F20 keyups without dynamic JavaScript", async () => {
  const source = await Bun.file(new URL("../extension/content.js", import.meta.url)).text();
  const page = new EventTarget();
  let focused = false;
  const document = Object.assign(new EventTarget(), { hasFocus: () => focused, querySelectorAll: () => [] });
  type World = { top: World; __safariHarnessInjected: unknown; __safariHarnessRun: (message: { id: string; op: string; args: unknown[] }) => Promise<unknown> };
  const window = {} as World;
  window.top = window;
  let nextTimer = 0;
  const timers = new Map<number, { run: () => void; ms: number }>();
  const globals = {
    window, document, location: new URL("https://fixture.invalid/"), AbortController, Event, crypto,
    setTimeout: (run: () => void, ms: number) => (timers.set(++nextTimer, { run, ms }), nextTimer),
    clearTimeout: (id: number) => timers.delete(id),
    addEventListener: (type: string, listener: (event: unknown) => void, options?: AddEventListenerOptions) => {
      page.addEventListener(type, (event) => listener(type === "keyup" ? (event as CustomEvent).detail : event), options);
    },
    browser: { runtime: { sendMessage: async () => null, onMessage: { addListener: () => {} } } },
    Function: function () { throw new EvalError("dynamic JavaScript is forbidden"); },
  };
  runInNewContext(source, globals);

  const call = (op: string, ...args: unknown[]) => window.__safariHarnessRun({ id: "test", op, args });
  const read = () => call("inputState", { focus: false, after: -1, ms: 0 });
  const keyup = (code: string, isTrusted: boolean) => page.dispatchEvent(new CustomEvent("keyup", { detail: { code, isTrusted } }));

  expect(await call("eval", "1")).toMatchObject({ error: expect.stringContaining("security policy blocks eval") });
  expect(await read()).toMatchObject({ value: { marks: 0, focus: false } });
  keyup("F20", false);
  keyup("F19", true);
  expect(await read()).toMatchObject({ value: { marks: 0 } });
  keyup("F20", true);
  focused = true;
  expect(await read()).toMatchObject({ value: { marks: 1, focus: true } });
  window.__safariHarnessInjected = null;
  runInNewContext(source, globals);
  keyup("F20", true);
  expect(await read()).toMatchObject({ value: { marks: 2, focus: true } });
  focused = false;
  const pending = call("inputState", { focus: true, after: 2, ms: 500 });
  expect([...timers.values()].map((timer) => timer.ms)).toEqual([500]);
  keyup("F20", false);
  keyup("F20", true);
  expect(timers.size).toBe(1);
  focused = true;
  page.dispatchEvent(new Event("focus"));
  expect(await pending).toMatchObject({ value: { marks: 3, focus: true } });
  expect(timers.size).toBe(0);

  const noInput = call("inputState", { focus: false, after: 3, ms: 500 });
  const [[id, callback]] = timers;
  timers.delete(id);
  callback.run();
  expect(await noInput).toMatchObject({ value: { marks: 3, focus: true } });

  const retired = call("inputState", { focus: false, after: 3, ms: 500 });
  window.__safariHarnessInjected = null;
  runInNewContext(source, globals);
  expect(await retired).toMatchObject({ failure: { code: "unavailable", effect: "none" } });
  expect(timers.size).toBe(0);
});

test("the current document refuses a protected Slack control without dispatching input", async () => {
  const source = await Bun.file(new URL("../extension/content.js", import.meta.url)).text();
  const location = new URL("https://app.slack.com/");
  const document = Object.assign(new EventTarget(), { hasFocus: () => true, querySelectorAll: () => [], location });
  const dispatched: string[] = [];
  const activeElement = {
    ownerDocument: document,
    closest: (selector: string) => selector.includes("texty_input") ? activeElement : null,
    dispatchEvent: (event: Event) => (dispatched.push(event.type), true),
  };
  Object.assign(document, { activeElement, body: activeElement });
  type World = { top: World; __safariHarnessRun: (message: { id: string; op: string; args: unknown[] }) => Promise<unknown> };
  const window = {} as World;
  window.top = window;
  runInNewContext(source, {
    window, document, location, navigation: new EventTarget(), AbortController, Event, CustomEvent, KeyboardEvent: Event, setTimeout, crypto,
    addEventListener: () => {}, removeEventListener: () => {},
    browser: { runtime: { sendMessage: async () => null, onMessage: { addListener: () => {} } } },
  });
  const call = (op: string, ...args: unknown[]) => window.__safariHarnessRun({ id: "test", op, args });
  const blocked = { failure: { code: "blocked", effect: "none" } };
  expect(await call("press", null, "Enter", { noWaitAfter: true })).toMatchObject(blocked);
  expect(dispatched).toEqual([]);
  expect(await call("inputState", { focus: true, after: -1, ms: 0, binding: { target: true } })).toMatchObject(blocked);
  expect(await call("inputState", { focus: true, after: -1, ms: 0, binding: { target: true, document: "old page" } })).toMatchObject({
    failure: { code: "stale_view", effect: "none" },
  });
});
