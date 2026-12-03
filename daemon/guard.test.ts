import { afterEach, expect, jest, mock, spyOn, test } from "bun:test";
import { bridge } from "./bridge.ts";
import { CALLER_TOOLS } from "./caller.ts";
import { connect } from "./fake-safari.ts";
import { checkCall, guard } from "./guard.ts";
import { runAs } from "./owner.ts";
import { callTool, TOOLS } from "./tools.ts";

// Calls a model wrote are checked and watched (guard.ts); /rpc marks them
// so with callTool's third argument. Safari is a fake that answers each
// request to a page at once, with what the test says the page holds, and
// records it as "tab op args". Each test's agent is its own, so no test
// sees another's calls.
function safari(page: (op: string, args: unknown[]) => { value: unknown } | { error: string }) {
  const sent: string[] = [];
  connect({
    send(data: string) {
      const { id, op, args } = JSON.parse(data);
      if (op !== "relay") return queueMicrotask(() => bridge.handleMessage(JSON.stringify({ id, error: `no ${op} here` })));
      const [tab, dom, domArgs]: [number, string, unknown[]] = args;
      sent.push([tab, dom, ...domArgs.filter((a) => typeof a === "string")].join(" "));
      queueMicrotask(() => bridge.handleMessage(JSON.stringify({ id, ...page(dom, domArgs) })));
    },
    close() {},
  });
  return sent;
}

const model = (owner: number, tool: string, args: Record<string, unknown>) => runAs(owner, () => callTool(tool, args, true));

afterEach(() => {
  mock.restore();
  jest.useRealTimers();
});

// A check clearing or a slow upload is polled with the same call: the sixth answers, with a hint.
test("the sixth call in a row with the same answer is answered, with a hint at what to do instead", async () => {
  safari(() => ({ value: { url: "https://shop.example/cart", title: "Cart" } }));
  for (let i = 0; i < 5; i++) expect(await model(101, "info", { tab: 7 })).toMatchObject({ title: "Cart" });
  expect(await model(101, "info", { tab: 7 })).toMatchObject({ title: "Cart", hint: "you called info on tab 7 5 times and got the same page; the page is not changing: act, or wait on text" });
  // Another agent reading the same tab is counted on its own.
  expect(await model(102, "info", { tab: 7 })).toMatchObject({ title: "Cart" });
});

test("a change in the last structured row still counts as progress", async () => {
  const call = checkCall(TOOLS, "extract", { tab: 7, as: "table" }, true);
  for (let i = 0; i < 7; i++) {
    const result = {
      url: "https://fixture.invalid/table", title: "Pricing",
      tables: [{ price: 10 }, { price: i }],
    };
    expect(await runAs(109, () => guard(call, true, async () => result))).toBe(result);
  }
});

test("changing a value near the end of a large text is progress, but matching text still triggers the loop guard", async () => {
  const call = checkCall(TOOLS, "fetch", { tab: 7, url: "https://fixture.invalid/read" }, true);
  const body = "ordinary text\n".repeat(4000);
  const read = (ending: string) => runAs(110, () => guard(call, true, async () => ({ status: 200, text: body + ending, total: body.length + 1 })));
  for (let i = 0; i < 6; i++) expect(await read(String(i))).toHaveProperty("text", body + i);
  for (let i = 0; i < 4; i++) await read("5");
  expect(await read("5")).toMatchObject({ text: `${body}5`, hint: expect.stringContaining("got the same answer") });
});

test("a large page body reaches the repeat hash without a JSON-escaped copy", async () => {
  const hash = spyOn(Bun, "hash");
  const body = 'A line with "quotes".\n'.repeat(2000);
  const call = checkCall(TOOLS, "fetch", { tab: 7, url: "https://fixture.invalid/read" }, true);
  const result = { status: 200, text: body };
  try {
    expect(await runAs(111, () => guard(call, true, async () => result))).toBe(result);
    const large = hash.mock.calls.map(([value]) => value).filter((value) => typeof value === "string" && value.length >= body.length);
    expect(large).toEqual([body]);
  } finally {
    hash.mockRestore();
  }
});

test("the same error six times in a row is that error, saying that trying again will not help", async () => {
  safari(() => ({ error: "no element 5 on the page" }));
  for (let i = 0; i < 5; i++) await expect(model(103, "click", { tab: 7, ref: "5" })).rejects.toThrow("no element 5 on the page");
  await expect(model(103, "click", { tab: 7, ref: "5" })).rejects.toThrow("no element 5 on the page; you called click on tab 7 5 times and got this same error: try another way");
});

test("a read whose answer changes is never stopped, and neither is an action that keeps working", async () => {
  let n = 0;
  safari((op) => ({ value: op === "tabInfo" ? { title: `Results, page ${++n}` } : { ok: true } }));
  for (let i = 1; i <= 8; i++) {
    expect(await model(104, "click", { tab: 7, ref: "Next" })).toMatchObject({ ok: true });
    expect(await model(104, "info", { tab: 7 })).toMatchObject({ title: `Results, page ${i}` });
  }
});

test("the same check after each new step is not a loop; after the same step again and again it is", async () => {
  safari((op) => ({ value: op === "tabInfo" ? { url: "https://shop.example/form", title: "Form" } : { ok: true } }));
  for (let i = 1; i <= 8; i++) {
    expect(await model(107, "type", { tab: 7, ref: `Field ${i}`, text: "x" })).toMatchObject({ ok: true });
    expect(await model(107, "info", { tab: 7 })).toMatchObject({ title: "Form" });
  }
  for (let i = 0; i < 5; i++) {
    await model(107, "click", { tab: 7, ref: "Save" });
    expect(await model(107, "info", { tab: 7 })).toMatchObject({ title: "Form" });
  }
  await model(107, "click", { tab: 7, ref: "Save" });
  expect(await model(107, "info", { tab: 7 })).toMatchObject({ hint: "you called info on tab 7 5 times and got the same page; the page is not changing: act, or wait on text" });
});

test("a name written another way runs, with a note saying what was used", async () => {
  const sent = safari(() => ({ value: { ok: true } }));
  expect(await model(105, "Select", { tab: 7, ref: "3", value: "Blue" })).toEqual({ ok: true, note: "used select for Select; used option for value" });
  expect(sent).toEqual(["7 select 3 Blue"]);
});

test("a snapshot ref copied with its display brackets reaches the observed control", async () => {
  const sent = safari(() => ({ value: { ok: true } }));
  expect(await model(108, "click", { tab: 7, ref: "[6]" })).toMatchObject({ ok: true });
  expect(sent).toEqual(["7 formDraft 6", "7 click 6"]);
});

test("a parameter the tool does not take fails before the page is asked, naming the nearest one", async () => {
  const sent = safari(() => ({ value: { ok: true } }));
  await expect(model(105, "select", { tab: 7, ref: "3", optoin: "Blue" })).rejects.toThrow("unknown parameter optoin for select; did you mean option? (params: tab, ref, option, snapshot)");
  expect(sent).toEqual([]);
});

// On 10-22 map {max_chars, output_dir} failed on max_chars, and the next
// call on output_dir.
test("every parameter the tool does not take is named at once, each with its nearest", () => {
  expect(() => checkCall(TOOLS, "select", { tab: 7, optoin: "Blue", snapshto: true, color: "red" }, true)).toThrow("unknown parameters for select: optoin (did you mean option?), snapshto (did you mean snapshot?), color (params: tab, ref, option, snapshot)");
});

// maxChars, guessed in the 10-15 to 10-28 logs, is five letters from
// maxBytes, which map takes for each page's read but does not list.
test("a wrong parameter name too far from every real one names the one that shares its words", () => {
  expect(() => checkCall(TOOLS, "map", { urls: ["https://example.com/"], maxChars: 5000 }, true)).toThrow("unknown parameter maxChars for map; did you mean maxBytes? (params: urls,");
});

// Names agents wrote in the 09-27 to 09-30 logs, and map's script on
// 10-05, each a failed call.
const aliasCases: [tool: string, alias: string, real: string, value?: unknown][] = [
  ["eval", "code", "expression"],
  ["history", "action", "do", "back"],
  ["passwords", "action", "do", "status"],
  ["learn", "note", "fact"],
  ["map", "mode", "what", "snapshot"],
  ["click", "text", "ref"],
  ["hover", "text", "ref"],
  ["snapshot", "selector", "root"],
  ["extract", "root", "selector"],
  ["upload", "files", "paths", ["/var/tmp/form.pdf"]],
  ["shot", "path", "out"],
  ["download", "path", "out"],
  ["passwords", "account", "username"],
  ["map", "script", "expression"],
  ["download", "out_dir", "out"],
  ["map", "do", "what", "extract"],
  ["click", "query", "snapshot"],
  ["type", "query", "snapshot"],
  ["map", "eval", "expression"],
  ["map", "out", "save"],
];
test.each(aliasCases.map(([tool, alias, real, value = "x"]) => ({ tool, alias, real, value })))(
  "$tool takes $alias for $real, with a note saying so", ({ tool, alias, real, value }) => {
  expect(checkCall(TOOLS, tool, { [alias]: value }, true)).toEqual({ tool, args: { [real]: value }, notes: [`used ${real} for ${alias}`] });
});

test.each([
  ["contacts", "query", "name"],
  ["imessage_send", "approve", "approved"],
])("%s, a Messages tool, takes %s for %s", (tool, alias, real) => {
  expect(checkCall(CALLER_TOOLS, tool, { [alias]: "x" }, true)).toEqual({ tool, args: { [real]: "x" }, notes: [`used ${real} for ${alias}`] });
});

test("shot given an address and map given a read as a parameter say what to call instead", () => {
  expect(() => checkCall(TOOLS, "shot", { url: "https://example.com" }, true)).toThrow("shot pictures the page a tab shows");
  expect(() => checkCall(TOOLS, "map", { urls: ["https://example.com"], extract: {} }, true)).toThrow('map reads each page with what: "extract"');
});

// press's text is the key it presses, if anything, never the element.
test("text names the ref only on the tools that take it so", () => {
  expect(() => checkCall(TOOLS, "press", { tab: 7, text: "Enter" }, true)).toThrow("unknown parameter text for press");
});

test("a real_input call written as the type tool's, or with press for key, runs as real_input's own", () => {
  expect(checkCall(CALLER_TOOLS, "real_input", { tab: 7, ref: "2", type: "a@example.com" }, true)).toEqual({ tool: "real_input", args: { tab: 7, ref: "2", do: "type", text: "a@example.com" }, notes: ['used do "type" and text for type'] });
  expect(checkCall(CALLER_TOOLS, "real_input", { tab: 7, do: "press", key: "Enter" }, true)).toEqual({ tool: "real_input", args: { tab: 7, do: "key", key: "Enter" }, notes: ['used do "key" for do "press"'] });
});

test("snapshot given an address says to open it first", () => {
  expect(() => checkCall(TOOLS, "snapshot", { url: "https://www.geico.com" }, true)).toThrow("snapshot reads the page a tab shows; open the url first (open) and pass its tab");
});

// On 10-05 and 10-08 map {max: 6000} and {max: 2500} meant to cut each
// page's text.
test("map given max says what keeps each page short instead", () => {
  expect(() => checkCall(TOOLS, "map", { urls: ["https://shop.example"], max: 2500 }, true)).toThrow("map takes no max: to keep each page's text short pass query (only lines with it) or selector");
});

test("passwords given a selector says code finds the field itself", () => {
  expect(() => checkCall(TOOLS, "passwords", { do: "code", tab: 7, selector: "input" }, true)).toThrow("passwords takes no selector: code finds the field itself");
});

// 10-05 to 10-19: in 17 stuck spells agents' calls failed at once 44
// times, each telling the agent to reload the extension, and agents ran
// browser extension reload 27 times.
test("a model's call that meets a stuck extension has it reloaded inside the call, and its answer says so", async () => {
  jest.useFakeTimers();
  const asked: string[] = [];
  connect({ send: (data: string) => void asked.push(JSON.parse(data).op), close() {} });
  jest.advanceTimersByTime(20_000);
  for (let i = 0; i < 2; i++) {
    const listed = bridge.request("tabs.list", [], 5000);
    await new Promise<void>((r) => setImmediate(r));
    jest.advanceTimersByTime(5000);
    await expect(listed).rejects.toThrow("timed out");
  }
  const call = model(109, "tabs", {});
  await new Promise<void>((r) => setImmediate(r));
  expect(asked).toEqual(["tabs.list", "tabs.list", "reload"]);
  jest.advanceTimersByTime(3000);
  connect({
    send(data: string) {
      const { id } = JSON.parse(data);
      queueMicrotask(() => bridge.handleMessage(JSON.stringify({ id, value: [] })));
    },
    close() {},
  });
  expect(await call).toMatchObject({ note: "the extension was stuck; reloaded in 3 s" });
});
