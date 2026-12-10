import { afterAll, afterEach, beforeEach, expect, mock, setSystemTime, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bridge } from "./bridge.ts";
import { invoke } from "./call.ts";
import { connect } from "./fake-safari.ts";
import { INPUT_TOOLS } from "./input.ts";
import { watched } from "./mission.ts";
import { runAs } from "./owner.ts";
import * as daemonRpc from "./rpc.ts";
import { callTool, routeModelInput, TOOLS } from "./tools.ts";

type Page = {
  owner?: number;
  clicked?: Record<string, unknown>[];
  nativeFailure?: string;
  documentChanged?: boolean;
  moveAtAdmission?: string;
  legacyRouting?: true;
  // each reply wait's ms; the clock moves on by it and the wait finds nothing
  waits?: number[];
};

type Mac = {
  native: [string, Record<string, unknown>][];
  typed: string[];
  asked: string[];
  calls: string[];
  field: string;
};

const QUIET = { added: 0, removed: 0, changed: 0, url: null, focus: null, states: [], dialog: null, page: "https://other.example/", requests: [], pending: [], errors: [] };

function mac(page: Page = {}): Mac {
  const tabs = [
    { id: 20, windowId: 2, active: true, url: "https://other.example/" },
    { id: 21, windowId: 2, active: false, url: "https://portal.court.example/case" },
  ];
  let marks = 0;
  let before = "";
  let selected = false;
  const m: Mac = { native: [], typed: [], asked: [], calls: [], field: "" };
  connect({
    send(data: string) {
      const { id, op, args } = JSON.parse(data);
      const answer = (value: unknown) => queueMicrotask(() => bridge.handleMessage(JSON.stringify({ id, value })));
      if (op === "tabs.list") return answer(tabs);
      if (op === "tabs.url") {
        m.asked.push(`tabs.url ${args[0]}`);
        return answer(tabs.find((t) => t.id === args[0])?.url ?? null);
      }
      if (op === "native.input") {
        const [, action, params = {}] = args as [number, string, Record<string, unknown>];
        m.native.push([action, params]);
        if (page.nativeFailure && ["click", "key", "type"].includes(action)) return queueMicrotask(() => bridge.handleMessage(JSON.stringify({ id, error: page.nativeFailure })));
        if (action === "webarea") return answer({ x: 0, y: 100, width: 1200, height: 800 });
        if (action === "key") {
          selected = params.key === "cmd+a";
          if (params.key === "Enter") m.field = "";
          return answer({ ok: true });
        }
        if (action === "type") {
          const text = String(params.text ?? "");
          m.typed.push(text);
          m.field = selected ? text : m.field + text;
          selected = false;
          return answer({ ok: true });
        }
        if (action === "click") {
          marks++;
          selected = false;
          return answer({ ok: true });
        }
        return answer({ ok: true });
      }
      m.asked.push(`${op === "relay" ? args[1] : op} ${args[0]}`);
      const dom = op === "relay" ? args[1] : undefined;
      if (dom === "tabIntent") return answer(false);
      if (dom === "typeMark") {
        const [, , append] = args[2];
        before = append ? m.field : "";
        return answer({ mark: "__sh_type_t", width: 1247, height: 870, boxes: 0, multiline: false, plain: true });
      }
      if (dom === "typeField") {
        const [, , text, sent] = args[2];
        if (sent) return answer({ sent: m.field === "" });
        return answer({ kept: m.field === before + text, focused: true });
      }
      if (dom === "locate") return answer({ x: 100, y: 50, width: 80, height: 20, innerWidth: 1200, innerHeight: 800 });
      if (dom === "tabInfo") return answer({ viewport: { w: 1200, h: 800 } });
      if (dom === "snapshot") return answer({ url: "https://example.com/", title: "Page", snapshot: "[1] button Continue", truncated: false });
      if (dom === "inputState") {
        const binding = args[2][0].binding;
        if (page.moveAtAdmission) tabs[1].url = page.moveAtAdmission;
        if (binding?.document && page.documentChanged) {
          return queueMicrotask(() => bridge.handleMessage(JSON.stringify({
            id,
            error: "the native input target changed; read the page again",
            failure: { ok: false, code: "stale_view", effect: "none", retryable: true, message: "document changed", next: "read again" },
          })));
        }
        return answer({ marks, focus: true, ...(binding ? { document: binding.document && page.documentChanged ? "replacement" : "original" } : {}) });
      }
      if (dom === "click") return answer({ ok: true, receipt: { ...QUIET, ...page.clicked?.shift() } });
      if (dom === "type") return answer({ ok: true, kept: true });
      queueMicrotask(() => bridge.handleMessage(JSON.stringify({ id, error: `no ${op} here` })));
    },
    close() {},
  });
  spyOn(daemonRpc, "rpc").mockImplementation(async (tool, args = {}, model, routed) => {
    m.calls.push(routed ? `route ${tool}` : tool);
    if (routed && page.legacyRouting) throw new daemonRpc.InputRoutingUnsupported();
    const call = () => callTool(tool, args, model, daemonRpc.takesNews());
    return watched(page.owner, tool, args, () => runAs(page.owner, () => routed ? routeModelInput(call) : call()));
  });
  if (page.waits) {
    const waits = page.waits;
    spyOn(TOOLS.wait, "run").mockImplementation(async (args) => {
      waits.push(Number(args.ms));
      setSystemTime(new Date(Date.now() + Number(args.ms)));
      return { found: false };
    });
  }
  return m;
}

const notesBefore = process.env.BROWSER_HARNESS_NOTES;
let notes = "";
beforeEach(() => {
  notes = mkdtempSync(join(tmpdir(), "webkit-input-"));
  process.env.BROWSER_HARNESS_NOTES = notes;
});
afterEach(() => {
  mock.restore();
  rmSync(notes, { recursive: true, force: true });
});
afterAll(() => {
  if (notesBefore === undefined) delete process.env.BROWSER_HARNESS_NOTES;
  else process.env.BROWSER_HARNESS_NOTES = notesBefore;
});

const mark = (site: string, real: boolean) => runAs(process.pid, () => callTool("learn", { site, real }));
const scripted = (m: Mac) => m.asked.filter((a) => /^(click|type) /.test(a));

test("on a site marked for real input, a model's click on a ref goes to native input off-screen; internal and unmarked clicks stay scripted", async () => {
  const m = mac();
  await mark("court.example", true);
  expect(await invoke("click", { tab: 21, ref: "#submit" }, true)).toMatchObject({ ok: true, background: true, note: expect.stringContaining("court.example") });
  expect({ native: m.native.filter(([a]) => a === "click").length, scripted: scripted(m) }).toEqual({ native: 1, scripted: [] });
  expect(m.calls.filter((tool) => tool === "real_site" || tool.startsWith("route "))).toEqual(["route click"]);
  await invoke("click", { tab: 21, ref: "#submit" });
  await mark("court.example", false);
  await invoke("click", { tab: 21, ref: "#submit" }, true);
  expect({ native: m.native.filter(([a]) => a === "click").length, scripted: scripted(m) }).toEqual({ native: 1, scripted: ["click 21", "click 21"] });
});

test("on a site not marked, a model's click stays scripted alone and leaves routing leaf results intact", async () => {
  const m = mac({ clicked: [{}, { added: 2 }] });
  await mark("court.example", true);
  expect(await invoke("click", { tab: 20, ref: "#go" }, true)).toMatchObject({ ok: true, effect: "none" });
  expect(await invoke("click", { tab: 20, ref: "#go" }, true)).toMatchObject({ ok: true, effect: { added: 2 } });
  expect(await invoke("type", { tab: 20, ref: "#name", text: "Ada" }, true)).toMatchObject({ ok: true, kept: true, typed: "3 chars" });
  expect({ scripted: scripted(m), native: m.native }).toEqual({ scripted: ["click 20", "click 20", "type 20"], native: [] });
});

test("a redirect after admission sends neither native nor scripted input", async () => {
  const m = mac({ moveAtAdmission: "https://elsewhere.example/" });
  await mark("court.example", true);
  await expect(invoke("click", { tab: 21, ref: "#go" }, true)).rejects.toMatchObject({ code: "stale_view", effect: "none" });
  expect(scripted(m)).toEqual([]);
  expect(m.native.filter(([a]) => a === "click")).toEqual([]);
});

test("a run with real: true sends clicks and typing natively, and caller pre-validates later arguments", async () => {
  const m = mac();
  await invoke("run", { real: true, steps: [{ tool: "click", args: { tab: 20, ref: "#name" } }, { tool: "type", args: { tab: 20, ref: "#name", text: "Ada" } }] }, true);
  expect(scripted(m)).toEqual([]);
  expect(m.native.map(([a]) => a).filter((a) => a === "click" || a === "type")).toEqual(["click", "click", "type"]);
  expect(m.typed).toEqual(["Ada"]);

  const beforeNative = m.native.length;
  const result = await invoke("run", { steps: [
    { tool: "real-input", args: { tab: 21, action: "click", ref: "#submit" } },
    { tool: "press", args: { tab: 21 } },
  ] }, true);
  expect(result).toMatchObject({ steps: [{ step: 2, tool: "press", error: expect.any(String) }], notRun: 1 });
  expect(m.native.length).toBe(beforeNative);
});

test("model clicks on an observed ordinary tab skip extra address lookups", async () => {
  const m = mac();
  await mark("court.example", true);
  await daemonRpc.rpc("tab_host", { tab: 20 });
  const addressReads = () => m.asked.filter((op) => op === "tabs.url 20").length;
  expect(addressReads()).toBe(1);
  await invoke("click", { tab: 20, ref: "#go" }, true);
  await invoke("type", { tab: 20, ref: "#go", text: "Ada" }, true);
  expect(addressReads()).toBe(1);
  expect(scripted(m)).toEqual(["click 20", "type 20"]);
});

test.each([
  { do: "click", ref: "#submit" },
  { do: "type", ref: "#name", text: "Ada" },
  { do: "key", key: "Enter" },
])("native $do refuses delivery when the document changes before dispatch", async (args) => {
  const m = mac({ documentChanged: true });
  await expect(INPUT_TOOLS.real_input.run({ tab: 21, ...args })).rejects.toMatchObject({ code: "stale_view", effect: "none" });
  expect(m.native.filter(([a]) => ["click", "key", "type"].includes(a))).toEqual([]);
});

test("unknown native helper failure never retries and blocks repeat attempts until a fresh snapshot", async () => {
  const page: Page = { owner: process.pid, nativeFailure: "bridge connection ended after input" };
  const m = mac(page);
  await expect(INPUT_TOOLS.real_input.run({ tab: 21, do: "click", ref: "#submit" })).rejects.toMatchObject({ code: "effect_unknown", effect: "possibly_effected" });
  expect(m.native.filter(([a]) => a === "click")).toHaveLength(1);
  page.nativeFailure = undefined;
  await expect(INPUT_TOOLS.real_input.run({ tab: 21, do: "click", ref: "#submit" })).rejects.toMatchObject({ code: "effect_unknown" });
  expect(m.native.filter(([a]) => a === "click")).toHaveLength(1);
  await daemonRpc.rpc("snapshot", { tab: 21 });
  expect(await INPUT_TOOLS.real_input.run({ tab: 21, do: "click", ref: "#submit" })).toMatchObject({ ok: true, background: true });
  expect(m.native.filter(([a]) => a === "click")).toHaveLength(2);
});

test("a slider drag keeps the left button down from press through each move until release", async () => {
  const m = mac();
  const drag = async (args: Record<string, unknown>) => INPUT_TOOLS.real_input.run({ tab: 21, ...args });
  expect(await drag({ do: "press", ref: "#handle" })).toMatchObject({ ok: true, down: true, at: { x: 140, y: 160 } });
  expect(await drag({ do: "move", x: 220, y: 60 })).toMatchObject({ ok: true, at: { x: 220, y: 160 } });
  expect(await drag({ do: "move", x: 300, y: 60 })).toMatchObject({ ok: true, at: { x: 300, y: 160 } });
  expect(await drag({ do: "release" })).toMatchObject({ ok: true, down: false });
  expect(m.native.filter(([a]) => a !== "webarea")).toEqual([
    ["press", { x: 140, y: 160 }],
    ["move", { x: 220, y: 160 }],
    ["move", { x: 300, y: 160 }],
    ["release", {}],
  ]);
});

test("a press-and-hold longer than ten seconds reaches the page whole, with a deadline that outlasts the hold", async () => {
  const m = mac();
  const sent = spyOn(bridge, "request");
  expect(await INPUT_TOOLS.real_input.run({ tab: 21, do: "click", ref: "#hold", holdMs: 25_000 })).toMatchObject({ ok: true });
  expect(m.native.filter(([a]) => a === "click")).toEqual([["click", { x: 140, y: 160, count: 1, button: "left", holdMs: 25_000 }]]);
  const clicks = sent.mock.calls.filter(([op, args]) => op === "native.input" && Array.isArray(args) && args[1] === "click");
  expect(clicks).toHaveLength(1);
  expect(clicks[0]?.[2]).toBeGreaterThan(25_000);
});

test("a press-and-hold past 110 seconds is held as long as asked", async () => {
  const m = mac();
  expect(await INPUT_TOOLS.real_input.run({ tab: 21, do: "click", ref: "#hold", holdMs: 200_000 })).toMatchObject({ ok: true });
  expect(m.native.filter(([a]) => a === "click")).toEqual([["click", { x: 140, y: 160, count: 1, button: "left", holdMs: 200_000 }]]);
});

test("a reply waited for past 110 seconds is waited for all the time asked, a wait at a time", async () => {
  const waits: number[] = [];
  mac({ waits });
  try {
    expect(await INPUT_TOOLS.real_input.run({ tab: 21, do: "type", ref: "#message", text: "hello\n", reply: 250_000 })).toMatchObject({ ok: true, reply: null });
  } finally {
    setSystemTime();
  }
  expect(waits.slice(0, 2)).toEqual([110_000, 110_000]);
  expect(waits).toHaveLength(3);
  expect(waits[2]).toBeGreaterThan(29_000);
});
