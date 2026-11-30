import { afterAll, expect, jest, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bridge, type ExtSocket } from "./bridge.ts";
import { connect } from "./fake-safari.ts";
import { missionRoute, watched } from "./mission.ts";
import { runAs } from "./owner.ts";
import { callTool } from "./tools.ts";

type Tab = { id: number; url: string; title: string; windowId: number; active: boolean };

// Safari with the user's window 1, counting the times it is asked for every tab.
function safari(metadata = true) {
  const tabs = new Map<number, Tab>([[1, { id: 1, url: "https://his.example/", title: "His page", windowId: 1, active: true }]]);
  let next = 100;
  let lists = 0;
  const reads: { op: string; bytes: number }[] = [];
  const ops: Record<string, (args: unknown[]) => unknown> = {
    "tabs.list": () => {
      lists++;
      return [...tabs.values()];
    },
    "tabs.url": ([id, details]) => details === true && metadata ? tabs.get(Number(id)) ?? null : tabs.get(Number(id))?.url ?? "",
    "tabs.open": ([url, background, windowId]) => {
      const t = { id: next++, url: String(url), title: "A page", windowId: windowId as number, active: !background };
      tabs.set(t.id, t);
      return t;
    },
    "windows.open": ([url]) => {
      const t = { id: next++, url: String(url), title: "", windowId: next++, active: true };
      tabs.set(t.id, t);
      return { windowId: t.windowId, tabId: t.id };
    },
    "windows.resolve": ([id]) => ([...tabs.values()].some((t) => t.windowId === id) ? id : null),
    "tabs.close": ([id]) => {
      tabs.delete(id as number);
      return { ok: true };
    },
    dialogs: () => ({ ok: true }),
    probe: () => [],
    relay: ([tab, dom]) => {
      const t = tabs.get(tab as number);
      if (!t) throw new Error(`no tab ${tab}`);
      if (dom === "wait") return { found: false };
      if (dom === "fetchFile") return { name: "report.txt", type: "text/plain", size: 7, disposition: "", url: t.url, status: 200, data: Buffer.from("report!").toString("base64") };
      return { url: t.url, title: t.title };
    },
  };
  const sock: ExtSocket = {
    send(data) {
      const { id, op, args } = JSON.parse(data) as { id?: string; op: string; args: unknown[] };
      if (id === undefined) return;
      const run = ops[op];
      let reply: { value: unknown } | { error: string };
      try {
        reply = run ? { value: run(args) } : { error: `this fake has no ${op}` };
        if (run && (op === "tabs.list" || op === "tabs.url")) reads.push({ op, bytes: Buffer.byteLength(JSON.stringify("value" in reply ? reply.value : null)) });
      } catch (e) {
        reply = { error: e instanceof Error ? e.message : String(e) };
      }
      queueMicrotask(() => bridge.handleMessage(JSON.stringify({ id, ...reply })));
    },
    close() {},
  };
  connect(sock);
  return { tabs, lists: () => lists, reads };
}

const agent = Bun.spawn([process.execPath, "-e", "process.stdin.resume()"], { stdin: "pipe", stdout: "ignore" });
// The agent's watch (owner.ts) started its once-a-second sweep on the fake
// clock, and each test's useFakeTimers set that clock back to now, leaving
// the sweep due later than any advance here reaches. Once the agent exits,
// the sweep runs once more on the fake clock and, watching nothing, stops;
// left alone it never ran again, and every later file in the run whose
// agent exited waited for a cleanup that never came.
afterAll(async () => {
  agent.kill();
  await agent.exited;
  jest.runOnlyPendingTimers();
  await settled();
  jest.useRealTimers();
});

// setImmediate runs once every promise job has, and the fake clock leaves it be.
const settled = () => {
  const { promise, resolve } = Promise.withResolvers<void>();
  setImmediate(resolve);
  return promise;
};

// A run on the fake clock, which moves on 500 ms at a time once Safari has
// answered all it was asked.
async function waited<T>(run: Promise<T>): Promise<T> {
  let done = false;
  const end = () => {
    done = true;
  };
  void run.then(end, end);
  while (!done) {
    await settled();
    jest.advanceTimersByTime(500);
  }
  return run;
}

// An open by the agent, and the request its window's page polls with.
async function opened(s: { tabs: Map<number, Tab> }, url: string) {
  const args = { url, background: true };
  const tab = await waited(watched(agent.pid, "open", args, () => runAs(agent.pid, () => callTool("open", args)))) as { id: number };
  const windowId = s.tabs.get(tab.id)!.windowId;
  const page = new URL([...s.tabs.values()].find((t) => t.windowId === windowId && t.url.includes("/space?"))!.url);
  return { id: tab.id, state: new Request(`${page.origin}/space/state?id=${page.searchParams.get("id")}`) };
}

type Shown = { tabs: { id: number }[] | null };

async function shown(state: Request) {
  const page = await (await missionRoute(state, new URL(state.url))).json() as Shown;
  return page.tabs?.map((t) => t.id);
}

// 10-21 audit: idle, the daemon asked Safari for every tab about 43 times a
// minute: each agent window's page every 2 s it showed, and the window
// sweep every 5 s while any agent ran.
test("an idle agent's window, its page polling every 2 s, has Safari list its tabs at most 8 times a minute", async () => {
  jest.useFakeTimers();
  const s = safari();
  const { id, state } = await opened(s, "https://a.example/");
  const before = s.lists();
  let ids: number[] | undefined;
  for (let i = 0; i < 30; i++) {
    jest.advanceTimersByTime(2000);
    await settled();
    ids = await shown(state);
    await settled();
  }
  expect(s.lists() - before).toBeLessThanOrEqual(8);
  expect(ids).toEqual([id]);
});

test("a tab its agent opens shows on its window's page at the page's next poll", async () => {
  jest.useFakeTimers();
  const s = safari();
  const first = await opened(s, "https://b.example/1");
  expect(await shown(first.state)).toEqual([first.id]);
  const second = await opened(s, "https://b.example/2");
  expect(await shown(first.state)).toEqual([first.id, second.id]);
});

test("a missed wait gets one fresh tab header without reading any other tabs", async () => {
  jest.useFakeTimers();
  const s = safari();
  for (let id = 2; id <= 50; id++) s.tabs.set(id, { id, url: `https://unrelated.fixture.invalid/tab/${id}`, title: `Unrelated ${id}`, windowId: id, active: true });
  await settled();
  s.reads.length = 0;
  const found = await callTool("wait", { tab: 1, text: "Ready", ms: 1000 });
  expect(found).toMatchObject({ found: false, url: "https://his.example/", title: "His page" });
  expect(s.reads).toEqual([{ op: "tabs.url", bytes: Buffer.byteLength(JSON.stringify(s.tabs.get(1))) }]);
});

test("a URL-only older extension can still supply the missed wait title", async () => {
  jest.useFakeTimers();
  const s = safari(false);
  await settled();
  s.reads.length = 0;
  const found = await callTool("wait", { tab: 1, text: "Ready", ms: 1000 });
  expect(found).toMatchObject({ found: false, url: "https://his.example/", title: "His page" });
  expect(s.reads.map(({ op }) => op)).toEqual(["tabs.url", "tabs.list"]);
});

test("tab-based download, click, and native guard lookup do not request a full inventory", async () => {
  jest.useFakeTimers();
  const s = safari();
  await settled();
  s.reads.length = 0;
  const prior = s.lists();
  const dir = await mkdtemp(join(tmpdir(), "single-tab-download-"));
  const out = join(dir, "report.txt");
  try {
    expect(await callTool("download", { tab: 1, out })).toMatchObject({ path: out, size: 7 });
    expect(await readFile(out, "utf8")).toBe("report!");
    expect(await callTool("tab_host", { tab: 1 })).toBe("his.example");
    await callTool("click", { tab: 1, ref: "Open" });
    expect(s.reads.map(({ op }) => op)).toEqual(["tabs.url", "tabs.url"]);
    expect(s.lists()).toBe(prior);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("an inherited tab never changes a public inventory into a raw foreign tab row", async () => {
  jest.useFakeTimers();
  const s = safari();
  s.tabs.get(1)!.url = "https://his.example/path?q=private#details";
  const result = await runAs(778_001, () => callTool("run", { tab: 1, steps: [{ tool: "tabs", args: { all: true } }] }));
  expect(result).toMatchObject({ steps: [{ value: { tabs: [{ id: 1, url: "https://his.example/path" }] } }] });
  expect(JSON.stringify(result)).not.toContain("q=private");
});
