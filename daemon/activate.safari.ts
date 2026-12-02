import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bridge } from "./bridge.ts";
import { connect } from "./fake-safari.ts";
import * as front from "./front.ts";
import { INPUT_TOOLS } from "./input.ts";
import { loadSpaces } from "./spaces.ts";
import { callTool } from "./tools.ts";

// Bun's preload sees only the first file of a run (scripts/test-mode.ts).
if (front.MODE !== "safari") throw new Error("run each *.safari.ts file alone, by its path: bun test ./daemon/activate.safari.ts");

// activate in Safari, which holds only the user's own tabs, brings his tab
// and Safari to the front, and moves no window. Safari and the helper are
// fakes.

type Rect = { x: number; y: number; width: number; height: number };

// The user's window 1 shows his tab 3. The Mac records the window focused
// last and the app in front.
function mac(his: Rect) {
  const windows = new Map([[1, { ...his }]]);
  const m = { app: "com.mitchellh.ghostty", focused: 0, windows, asked: [] as unknown[][] };
  connect({
    send(data: string) {
      const { id, op, args } = JSON.parse(data);
      const answer = (value: unknown) => queueMicrotask(() => bridge.handleMessage(JSON.stringify({ id, value })));
      if (op === "tabs.list") return answer([{ id: 3, windowId: 1, active: true, front: true }]);
      if (op !== "tabs.activate") return queueMicrotask(() => bridge.handleMessage(JSON.stringify({ id, error: `no ${op} here` })));
      m.asked.push(args);
      m.focused = 1;
      const w = windows.get(1)!;
      answer({ ok: true, windowId: 1, width: w.width, height: w.height });
    },
    close() {},
  });
  spyOn(front, "activateApp").mockImplementation(async (bundleId) => { m.app = bundleId; });
  return m;
}

afterEach(() => {
  mock.restore();
});

test("a tab of the user's comes to the front with his window left where he put it", async () => {
  const his = { x: 29, y: -1410, width: 1076, height: 790 };
  const m = mac(his);
  expect(await callTool("activate", { tab: 3 })).toEqual({ ok: true });
  expect({ window: m.windows.get(1), focused: m.focused, app: m.app, asked: m.asked }).toEqual({ window: his, focused: 1, app: front.BROWSER, asked: [[3]] });
});

test("native real_input is blocked in Safari mode without reaching Safari", async () => {
  const m = mac({ x: 0, y: 33, width: 1076, height: 790 });
  await expect(INPUT_TOOLS.real_input.run({ tab: 3, do: "click", ref: "#go" })).rejects.toMatchObject({ code: "blocked", effect: "none" });
  expect(m.asked).toEqual([]);
});

// 11-30: agents' tabs live in Harness Browser alone. An open in Safari is
// refused before Safari is asked for anything, with the way back.
test("an open in Safari is refused, saying where agents' tabs open, and nothing is asked of Safari", async () => {
  const m = mac({ x: 0, y: 33, width: 1076, height: 790 });
  await expect(callTool("open", { url: "https://example.com/", background: true })).rejects.toMatchObject({ code: "blocked", effect: "none", message: expect.stringContaining("agents' tabs open in Harness Browser") });
  expect({ asked: m.asked, windows: m.windows.size }).toEqual({ asked: [], windows: 1 });
});

test("old Safari agent windows cannot be reused to open either a dashboard or a website", async () => {
  const directory = mkdtempSync(join(tmpdir(), "old-safari-space-"));
  const checkpoint = join(directory, "spaces.json"), home = `http://127.0.0.1:${front.httpPort()}`;
  const space = { key: "daemon:", id: "old-space", name: "Saved", window: 7, size: { width: 1280, height: 800 }, used: Date.now() };
  writeFileSync(checkpoint, JSON.stringify({ spaces: [space] }));
  loadSpaces(checkpoint, () => true);
  const requests: string[] = [];
  connect({
    send(data) {
      const { id, op, args } = JSON.parse(data);
      requests.push(op);
      const value = op === "tabs.open" ? { id: 12, url: args[0], windowId: space.window } : [];
      queueMicrotask(() => bridge.handleMessage(JSON.stringify({ id, value })));
    },
    close() {},
  });
  try {
    for (const url of [`${home}/agents`, "https://example.com/"]) {
      await expect(callTool("open", { url, background: true })).rejects.toMatchObject({ code: "blocked", effect: "none" });
    }
    expect(requests).not.toContain("tabs.open");
    expect(requests).not.toContain("windows.open");
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
