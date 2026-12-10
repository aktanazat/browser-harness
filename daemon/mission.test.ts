import { afterAll, expect, jest, mock, spyOn, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { Bridge, bridge, type ExtSocket } from "./bridge.ts";
import { recordReplaced } from "./continuity.ts";
import { connect } from "./fake-safari.ts";
import { saveCapture, verifyEvidence } from "./evidence.ts";
import { failureOf, HarnessError } from "./failures.ts";
import * as front from "./front.ts";
import { INPUT_TOOLS } from "./input.ts";
import { admitNativeAction, finishNativeAction, missionCall, missionRoute, watched, type Overview } from "./mission.ts";
import { runAs, watchOwner } from "./owner.ts";
import { passwords } from "./passwords.ts";
import * as daemonRpc from "./rpc.ts";
import { callTool, endTurn } from "./tools.ts";
import * as tools from "./tools.ts";
import type * as Mission from "./mission.ts";

type Tab = { id: number; url: string; title: string; windowId: number; active: boolean };
const USER_WINDOW = 1_000_001;

function safari() {
  const tabs = new Map<number, Tab>([[1, { id: 1, url: "https://his.example/", title: "His page", windowId: USER_WINDOW, active: true }]]);
  const closing = new Map<number, () => void>();
  const effects: { tab: number; ref: unknown }[] = [];
  const changed = new Set<number>();
  const presentations = new Map<number, string>();
  let next = 100;
  const ops: Record<string, (args: unknown[]) => unknown> = {
    "tabs.list": () => [...tabs.values()],
    "tabs.url": ([id, details]) => {
      const tab = tabs.get(Number(id));
      if (!tab) throw new Error("that tab is gone");
      return details ? tab : tab.url;
    },
    "tabs.open": ([url, background, windowId]) => {
      const t = { id: next++, url: String(url), title: "A page", windowId: typeof windowId === "number" ? windowId : USER_WINDOW, active: !background };
      tabs.set(t.id, t);
      return t;
    },
    "tabs.restore": ([url]) => {
      const t = { id: next++, url: String(url), title: "A page", windowId: next++, active: true };
      tabs.set(t.id, t);
      return { ...t, keptProof: "6".repeat(32) };
    },
    "windows.open": ([url]) => {
      const t = { id: next++, url: String(url), title: "", windowId: next++, active: true };
      tabs.set(t.id, t);
      return { windowId: t.windowId, tabId: t.id };
    },
    "windows.resolve": ([id]) => ([...tabs.values()].some((t) => t.windowId === id) ? id : null),
    "tabs.activate": ([id]) => {
      const raised = tabs.get(id as number);
      for (const t of tabs.values()) if (raised && t.windowId === raised.windowId) t.active = t === raised;
      return { ok: true };
    },
    "native.show": ([tab, intent, token, takeOver]) => {
      const id = Number(tab);
      if (!tabs.has(id)) return { shown: false };
      const previous = presentations.get(id);
      if (intent === true && (!previous || takeOver)) {
        presentations.set(id, String(token));
        if (previous) dismiss(id, previous, "takenOver");
      }
      if (intent === false && presentations.get(id) === token) presentations.delete(id);
      return { shown: presentations.get(id) === token, tab: tabs.get(id) };
    },
    "native.showKept": ([tab, token, proof]) => proof === "6".repeat(32)
      ? ops["native.show"]([tab, true, token, true]) : { shown: false, unverified: true },
    "tabs.close": ([id]) => {
      tabs.delete(id as number);
      closing.get(id as number)?.();
      return { ok: true };
    },
    // to the window the user had in front last, his own
    "tabs.keepProof": () => "6".repeat(32),
    "tabs.toHis": ([id]) => {
      tabs.get(id as number)!.windowId = USER_WINDOW;
      return { windowId: USER_WINDOW };
    },
    dialogs: () => ({ ok: true }),
    probe: ([tab, op]) => op === "challenge" && tabs.has(Number(tab))
      ? [{ frame: 0, url: tabs.get(Number(tab))!.url, title: "A page", text: "", markers: [], answered: [], frames: [] }] : [],
    relay: ([tab, op, args]) => {
      const t = tabs.get(tab as number);
      if (!t) throw new Error(`no tab ${tab}`);
      if (op === "click" || op === "type" || op === "press") changed.add(Number(tab));
      if (op === "snapshot") {
        const identify = (args as [{ identifyDocument?: boolean }] | undefined)?.[0]?.identifyDocument;
        return { url: t.url, title: t.title, snapshot: "[1] button Continue", truncated: false, ...(identify ? { documentId: `fixture-document-${t.id}` } : {}) };
      }
      if (op === "extract") return { url: t.url, title: t.title, text: "Continue to the next page", truncated: false };
      if (op === "selectOptions") return { options: ["Blue", "Green"] };
      // content.js refuses a covered target before it sends any event
      if (op === "click" && (args as unknown[])[0] === "covered") throw Object.assign(new Error("that target is covered by div \"Cookies\"; dismiss the cover or re-run snapshot before clicking"), { failure: { code: "stale_view", effect: "none" } });
      if (op === "click") { effects.push({ tab: Number(tab), ref: (args as unknown[])[0] }); return { ok: true }; }
      if (op !== "type") return { url: t.url, title: t.title };
      const [ref, text] = args as [string, string];
      if (ref === "gone") throw new Error(`could not type "${text}": no element ${ref}`);
      return { ok: true, value: text };
    },
  };
  const answer = (op: string, args: unknown[]) => {
    const run = ops[op];
    if (!run) return { error: `this fake has no ${op}` };
    try {
      return { value: run(args) };
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e), ...(e instanceof Error && "failure" in e ? { failure: e.failure } : {}) };
    }
  };
  const sock: ExtSocket = {
    send(data) {
      const { id, op, args } = JSON.parse(data) as { id?: string; op: string; args: unknown[] };
      if (id === undefined) return;
      const answered = answer(op, args);
      const reply = (out: object) => bridge.handleMessage(JSON.stringify({ id, ...out }));
      // a gather answers once it ends
      if ("value" in answered && answered.value instanceof Promise) void answered.value.then((value) => reply({ value }));
      else queueMicrotask(() => reply(answered));
    },
    close() {},
  };
  connect(sock);
  // Settles once the harness has closed tab (it closes an agent's tabs from
  // a sweep of its own, not within the call that asked).
  const closed = (tab: number) => {
    if (!tabs.has(tab)) return Promise.resolve();
    const { promise, resolve } = Promise.withResolvers<void>();
    closing.set(tab, resolve);
    return promise;
  };
  function dismiss(tab: number, presentation = presentations.get(tab), kind = "dismissed") {
    if (presentations.get(tab) === presentation) presentations.delete(tab);
    bridge.handleMessage(JSON.stringify({ op: "presentationEnded", tab, presentation, kind }), sock);
  }
  return { tabs, closed, effects, changed, ops, presentations, dismiss };
}

// One Safari for the whole file: every agent's tabs close as this file
// ends, at the cleanup its runtime admits, and must find the Safari they
// were opened in.
const s = safari();

const spawned: { pid: number; kill(): void; exited: Promise<number> }[] = [];
const fixtureTabs = new Set<number>();

// An agent process, to call as and then end.
function agent() {
  const p = Bun.spawn(["sleep", "60"]);
  spawned.push(p);
  return p;
}

afterAll(async () => {
  for (const p of spawned) p.kill();
  await Promise.all(spawned.map((p) => p.exited));
  for (const tab of fixtureTabs) if (s.tabs.has(tab)) await tools.closeTab(tab, "the test explicitly closed its own retained page");
  for (const p of spawned) await endTurn(p.pid);
  await Promise.all([...s.tabs.values()].filter((t) => t.windowId !== USER_WINDOW).map((t) => s.closed(t.id)));
  await Promise.all(spawned.map((p) => new Promise<void>((resolve) => watchOwner(p.pid, resolve))));
});

// setImmediate runs once every promise job has, and the fake clock leaves it be.
const settled = () => {
  const { promise, resolve } = Promise.withResolvers<void>();
  setImmediate(resolve);
  return promise;
};

// A call the way /rpc in main.ts makes it.
const call = (owner: number, tool: string, args: Record<string, unknown>) => watched(owner, tool, args, () => runAs(owner, () => callTool(tool, args)));

async function open(owner: number, url: string): Promise<number> {
  const t = (await call(owner, "open", { url, background: true })) as { id: number };
  fixtureTabs.add(t.id);
  return t.id;
}

async function ask(url: string, init?: RequestInit, route: typeof missionRoute = missionRoute): Promise<Response> {
  const req = new Request(url, init);
  const res = await route(req, new URL(req.url));
  if (!res) throw new Error(`no mission route for ${url}`);
  return res;
}

test.each([["safari", "Safari"], ["webkit", "Harness Browser"]])("the dashboard and its history name the browser selected by %s", async (mode, name) => {
  const script = `
    import { missionRoute } from ${JSON.stringify(import.meta.resolve("./mission.ts"))};
    for (const path of ["/agents", "/agents/history"]) {
      const url = new URL(path, "http://127.0.0.1");
      const response = await missionRoute(new Request(url), url);
      const html = await response.text();
      console.log(/^<!doctype.*?<title>(.*?)<\\/title>/.exec(html)?.[1]);
      console.log(/<h1>(.*?)<\\/h1>/.exec(html)?.[1]);
    }
  `;
  const child = Bun.spawn([process.execPath, "-e", script], { env: { ...process.env, BROWSER_HARNESS_MODE: mode }, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(code, err).toBe(0);
  expect(out.trim().split("\n")).toEqual([`Agents in ${name}`, `Agents in ${name}`, `${name} history`, `${name} history`]);
});

// The page of the window a tab opened in, where the user watches and holds
// that tab's agent.
function pageOf(tab: number, marker = false): URL {
  const window = s.tabs.get(tab)?.windowId;
  const page = [...s.tabs.values()].find((t) => t.windowId === window && t.url.includes("/space?"));
  if (!page) throw new Error(`no page in the window of tab ${tab}`);
  const url = new URL(page.url);
  if (!marker) url.searchParams.delete("size");
  return url;
}

type Shown = { agent: { status: string; calls: { tool: string; args: string; held?: boolean }[] } };
const shown = async (page: URL) => (await (await ask(`${page.origin}/space/state?id=${page.searchParams.get("id")}`)).json()) as Shown;

test("a long REPL predicate wait keeps one history entry without evicting earlier work", async () => {
  const a = agent();
  const tab = await open(a.pid, "https://wait-history.example/");
  await call(a.pid, "click", { tab, ref: "before" });
  const id = randomUUID();
  for (let i = 0; i < 205; i++) await watched(a.pid, "info", { tab }, async () => ({ url: "https://wait-history.example/" }), id);
  await watched(a.pid, "info", { tab }, async () => ({ url: "https://wait-history.example/" }), randomUUID());
  const { agent: { calls } } = await shown(pageOf(tab));
  expect(calls.filter((c) => c.tool === "info")).toMatchObject([{ args: "waiting for a URL (1 check)" }, { args: "waiting for a URL (205 checks)" }]);
  expect(calls.some((c) => c.tool === "click")).toBe(true);
});

test("compile refusal evidence is not attached to a successful fallback check", async () => {
  const a = agent();
  const tab = await open(a.pid, "https://wait-fallback.example/");
  const address = pageOf(tab);
  const id = randomUUID();
  const args = { tab, expression: "document.readyState" };
  await expect(watched(a.pid, "eval", { ...args, page: true }, async () => {
    throw new HarnessError("eval_compile_refused", "site cannot compile this code");
  }, id)).rejects.toThrow("site cannot compile");
  await watched(a.pid, "eval", args, async () => ({ ok: true }), id);
  await new Promise<void>((resolve) => setImmediate(resolve));
  const { agent: { calls } } = await shown(address);
  expect(calls.filter((call) => call.tool === "eval")).toMatchObject([{ args: "waiting for a function (2 checks)", outcome: "ok" }]);
  expect(calls.find((call) => call.tool === "eval")).not.toHaveProperty("failureContext");
});

test.each(["invalid_argument", "eval_compile_refused", "stale_view", "privacy"] as const)("a %s refusal stays in history without collecting page evidence", async (code) => {
  const a = agent();
  const tab = await open(a.pid, "https://refusal-context.example/");
  await expect(watched(a.pid, "eval", { tab, expression: "document.title" }, async () => {
    throw new HarnessError(code, "the request was refused");
  })).rejects.toThrow("the request was refused");
  await new Promise<void>((resolve) => setImmediate(resolve));
  const { agent: { calls } } = await shown(pageOf(tab));
  const failed = calls.find((call) => call.tool === "eval");
  expect(failed).toMatchObject({ code, error: "the request was refused" });
  expect(failed).not.toHaveProperty("failureContext");
});

// Until 12-09 a record kept an agent's last 200 calls, its window showed 50, and args, errors and titles were cut.
test("an agent's window shows every call it made, each with its arguments and error whole", async () => {
  const a = agent();
  const tab = await open(a.pid, "https://whole-record.example/");
  for (let i = 0; i < 250; i++) await watched(a.pid, "info", { tab, ref: `step-${i}` }, async () => ({ url: "https://whole-record.example/" }));
  const selector = `main > section.results ${"div.card ".repeat(30)}> a.title`;
  const why = `the page did not answer: ${"a long reason ".repeat(40)}end`;
  await expect(watched(a.pid, "click", { tab, selector }, async () => { throw new HarnessError("timeout", why); })).rejects.toThrow("end");
  const { agent: { calls } } = await shown(pageOf(tab));
  expect(calls.filter((c) => c.tool === "info")).toHaveLength(250);
  expect(calls.find((c) => c.tool === "open")).toBeDefined();
  const click = calls.find((c) => c.tool === "click") as { args: string; error?: string };
  expect(click.args).toContain(JSON.stringify(selector));
  expect(click.error).toBe(why);
});
// What a button on the page sends: the secret the page was served with,
// from the page's own origin. Each change is what a page of another site,
// or a guess, could send instead.
async function press(page: URL, action: string, change: { secret?: string; origin?: string; site?: string; host?: string } = {}): Promise<Response> {
  const html = await (await ask(page.href)).text();
  const url = new URL("/space/control", page);
  if (change.host) url.hostname = change.host;
  return ask(url.href, {
    method: "POST",
    headers: { "content-type": "application/json", origin: change.origin ?? url.origin, "sec-fetch-site": change.site ?? "same-origin" },
    body: JSON.stringify({ id: page.searchParams.get("id"), secret: change.secret ?? /data-secret="([^"]+)"/.exec(html)?.[1], action }),
  });
}

test("the WebKit window marker cannot poll and links to its live status", async () => {
  const a = agent();
  const tab = await open(a.pid, "https://marker.example/");
  const marker = pageOf(tab, true);
  const response = await ask(marker.href);
  if (front.WEBKIT) {
    expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
    const doc = await response.text();
    expect(doc).not.toMatch(/<script|<iframe|http-equiv=["']refresh|data-secret/);
    const link = /href="([^"]+)"/.exec(doc)?.[1];
    expect(new URL(link!.replaceAll("&#38;", "&"), marker).href).toBe(pageOf(tab).href);
    const status = await ask(pageOf(tab).href);
    expect(await status.text()).toContain("/space/state?id=");
    expect((await shown(marker)).agent.status).toBe("working");
  } else {
    expect(await response.text()).toContain("/space/state?id=");
  }
});

test("a paused agent's next call waits until the user resumes it, while another agent's calls run", async () => {
  const [a, b] = [agent(), agent()];
  const aTab = await open(a.pid, "https://a.example/");
  const bTab = await open(b.pid, "https://b.example/");
  const page = pageOf(aTab);
  expect((await press(page, "pause")).status).toBe(200);

  let answered = false;
  const held = call(a.pid, "info", { tab: aTab }).finally(() => { answered = true; });
  expect(await call(b.pid, "info", { tab: bTab })).toMatchObject({ url: "https://b.example/" });
  // Asked first, over the same path, a's call would have answered first.
  expect(answered).toBe(false);
  expect((await shown(page)).agent.calls[0]).toMatchObject({ tool: "info", held: true });

  expect((await press(page, "resume")).status).toBe(200);
  expect(await held).toMatchObject({ url: "https://a.example/" });
});

test("a call held for a minute and a half fails with the pause message", async () => {
  const a = agent();
  const tab = await open(a.pid, "https://a.example/");
  expect((await press(pageOf(tab), "pause")).status).toBe(200);
  jest.useFakeTimers();
  try {
    let failure = "";
    void call(a.pid, "info", { tab }).catch((e: unknown) => { failure = e instanceof Error ? e.message : String(e); });
    jest.advanceTimersByTime(89_999);
    await settled();
    expect(failure).toBe("");
    jest.advanceTimersByTime(1);
    await settled();
    expect(failure).toBe("the user paused this task from its window; wait a minute, then call again");
  } finally {
    jest.useRealTimers();
  }
});

// A stop is not cleanup authority (6fc219a): the stopped agent's tabs wait,
// like every agent's, for the cleanup its runtime admits as the turn the
// stop ends.
test("a stopped agent's next call fails with the stop message, and its tabs close at its admitted cleanup, not at the stop, while another agent's stay", async () => {
  const [a, b] = [agent(), agent()];
  const aTab = await open(a.pid, "https://a.example/");
  const bTab = await open(b.pid, "https://b.example/");
  expect((await press(pageOf(aTab), "stop")).status).toBe(200);
  await expect(call(a.pid, "info", { tab: aTab })).rejects.toThrow("the user stopped this task from its window; stop and tell the user what you had done");
  await settled();
  expect(s.tabs.has(aTab)).toBe(true);
  await endTurn(a.pid);
  expect(s.tabs.has(aTab)).toBe(false);
  expect(s.tabs.has(bTab)).toBe(true);
  expect(await call(b.pid, "info", { tab: bTab })).toMatchObject({ url: "https://b.example/" });
});

test("let me drive brings the agent's last tab to the front and holds its calls until the user gives it back", async () => {
  const a = agent();
  const first = await open(a.pid, "https://a.example/1");
  const second = await open(a.pid, "https://a.example/2");
  await call(a.pid, "info", { tab: first });
  const page = pageOf(first);
  expect(await (await press(page, "drive")).json()).toMatchObject({ ok: true, tab: first });
  expect(s.presentations.has(first)).toBe(true);
  expect(s.presentations.has(second)).toBe(false);

  const held = call(a.pid, "info", { tab: second });
  const now = (await shown(page)).agent;
  expect(now.status).toBe("user is driving");
  expect(now.calls[0]).toMatchObject({ tool: "info", held: true });

  expect((await press(page, "giveback")).status).toBe(200);
  expect(s.presentations.has(first)).toBe(false);
  expect(await held).toMatchObject({ url: "https://a.example/2" });
});

test("a live tab waits for handoff on the matching WebKit bridge and is not shown by the old one", async () => {
  const notify = spyOn(front, "notify").mockImplementation(() => {});
  const a = agent();
  const tab = await open(a.pid, "https://handoff.example/draft");
  const show = s.ops["native.show"];
  const legacy = spyOn(s.ops, "native.show").mockImplementation((args) => {
    const { shown } = show(args) as { shown: boolean };
    return { shown };
  });
  const code = "1:aaaaaaaaaaaaaaaa";
  bridge.requireWebKitProtocol = true;
  bridge.handleMessage(JSON.stringify({ op: "hello", windowPlacement: true }));
  try {
    const handoff = () => call(a.pid, "handoff_wait", { tab, why: "Read this fixture", ms: 0, background: true });
    await expect(handoff()).rejects.toThrow("Harness Browser's bridge is from another release");
    expect(legacy).not.toHaveBeenCalled();
    legacy.mockRestore();
    bridge.handleMessage(JSON.stringify({ op: "hello", windowPlacement: true, code }));
    await expect(handoff()).resolves.toMatchObject({ done: false, id: expect.any(Number) });
    expect(s.presentations.has(tab)).toBe(true);
  } finally {
    s.dismiss(tab);
    legacy.mockRestore();
    bridge.requireWebKitProtocol = false;
    notify.mockRestore();
  }
});

test("cookie sync refuses a bridge that cannot acknowledge its store without writing cookies there", async () => {
  let imported = 0;
  s.ops["cookies.import"] = () => ({ imported: ++imported });
  bridge.requireWebKitProtocol = true;
  bridge.handleMessage(JSON.stringify({ op: "hello", windowPlacement: true }));
  try {
    const cookies = [{ name: "fixture", value: "dummy", domain: "example.test", path: "/", secure: true, httpOnly: true }];
    await expect(callTool("cookies_import", { cookies, stamp: "1:2:3:4:5" })).rejects.toThrow("Harness Browser's bridge is from another release");
    expect(imported).toBe(0);
  } finally {
    delete s.ops["cookies.import"];
    bridge.requireWebKitProtocol = false;
  }
});

test("a handoff made before the WebKit bridge says hello waits for its version", async () => {
  const link = new Bridge();
  link.requireWebKitProtocol = true;
  const tab = { id: 44, title: "Fixture" };
  const sent: boolean[] = [];
  const sock: ExtSocket = {
    send(data) {
      const { id, op, args } = JSON.parse(data) as { id: string; op: string; args: [number, boolean] };
      if (op !== "native.show") return;
      sent.push(args[1]);
      link.handleMessage(JSON.stringify({ id, value: { tab, shown: args[1] === true } }));
    },
    close() {},
  };
  link.attach(sock);
  const pending = link.present(tab.id);
  void pending.catch(() => {});
  try {
    await settled();
    expect(sent).toEqual([]);
    link.handleMessage(JSON.stringify({ op: "hello", code: "1:bbbbbbbbbbbbbbbb", windowPlacement: true }));
    const shown = await pending;
    expect(shown.tab).toBe(tab.id);
    await shown.close();
    expect(sent).toEqual([true, false]);
  } finally { link.detach(sock); }
});

test("dismissing a native handoff ends the wait without closing its tab or hiding a second time", async () => {
  const notify = spyOn(front, "notify").mockImplementation(() => {});
  const a = agent();
  const tab = await open(a.pid, "https://handoff.example/draft");
  const hide = spyOn(s.ops, "native.show");
  try {
    const { id } = (await call(a.pid, "handoff_wait", { tab, why: "Read this fixture", ms: 0, background: true })) as { id: number };
    const joined = call(a.pid, "handoff_wait", { tab, id, ms: 250 });
    s.dismiss(tab, "an older presentation");
    expect(s.presentations.has(tab)).toBe(true);
    s.dismiss(tab);
    await expect(joined).rejects.toThrow("closed the handoff window");
    expect(s.tabs.get(tab)?.url).toBe("https://handoff.example/draft");
    expect(hide.mock.calls.filter(([[, show]]) => show === false)).toHaveLength(0);
  } finally {
    s.dismiss(tab);
    hide.mockRestore();
    notify.mockRestore();
  }
});

test("a native handoff reads only its tab and hides once when the page moves on", async () => {
  const notify = spyOn(front, "notify").mockImplementation(() => {});
  const a = agent();
  const tab = await open(a.pid, "https://handoff.example/draft");
  const handoff = new AsyncLocalStorage<true>();
  const tabsList = s.ops["tabs.list"];
  let listed = 0;
  const list = spyOn(s.ops, "tabs.list").mockImplementation((args) => {
    if (handoff.getStore()) listed++;
    return tabsList(args);
  });
  const show = spyOn(s.ops, "native.show");
  try {
    const { id } = await handoff.run(true, () => call(a.pid, "handoff_wait", { tab, why: "Read this fixture", ms: 0, background: true })) as { id: number };
    const before = listed;
    s.tabs.get(tab)!.url = "https://handoff.example/complete";
    const result = handoff.run(true, () => call(a.pid, "handoff_wait", { tab, id, ms: 3500 }));
    await bridge.request("tabs.list", []);
    await expect(result).resolves.toMatchObject({ done: true, url: "https://handoff.example/complete" });
    expect(listed).toBe(before);
    expect(show.mock.calls.map(([[id, intent]]) => [id, intent])).toEqual([[tab, true], [tab, null], [tab, false]]);
  } finally {
    s.dismiss(tab);
    list.mockRestore();
    show.mockRestore();
    notify.mockRestore();
  }
});

test("dashboard drive can take over a handoff, pause on dismissal, and recover after a lost close event", async () => {
  const notify = spyOn(front, "notify").mockImplementation(() => {});
  const a = agent();
  const tab = await open(a.pid, "https://handoff.example/draft");
  const page = pageOf(tab);
  try {
    const { id } = (await call(a.pid, "handoff_wait", { tab, why: "Read the fixture", ms: 0, background: true })) as { id: number };
    expect(await (await press(page, "drive")).json()).toMatchObject({ ok: true, tab });
    await expect(runAs(a.pid, () => callTool("handoff_wait", { tab, id, ms: 0 }))).rejects.toThrow("user took over");
    s.dismiss(tab);
    expect((await shown(page)).agent.status).toBe("paused");
    expect((await press(page, "drive")).status).toBe(200);
    s.presentations.delete(tab);
    expect((await press(page, "drive")).status).toBe(200);
    expect(s.presentations.has(tab)).toBe(true);
    s.tabs.delete(tab);
    expect((await press(page, "giveback")).status).toBe(200);
    expect((await shown(page)).agent.status).toBe("working");
  } finally {
    s.dismiss(tab);
    notify.mockRestore();
  }
});

test.each(["focused", "needs focus", "replaced before typing", "focus moved before typing", "paused before send", "inspect-only before send"] as const)("WebKit types with one admitted action: %s", async (scenario) => {
  const a = agent();
  const tab = await open(a.pid, "https://input.example/fixture");
  const steps: string[] = [];
  let text = "";
  let document = "original";
  const relay = s.ops.relay;
  const script = spyOn(s.ops, "relay").mockImplementation((args) => {
    const [, op] = args;
    if (op === "inputState") return { marks: steps.length, focus: true, document };
    if (op === "typeMark") return { mark: "field", width: 800, height: 600, boxes: 0, multiline: false, plain: true, focused: scenario !== "needs focus" };
    if (op === "typeField") return { kept: text === "Alice", focused: scenario !== "focus moved before typing" || steps.length === 0 };
    if (op === "locate") return { x: 100, y: 100, width: 120, height: 30, innerWidth: 800, innerHeight: 600 };
    return relay(args);
  });
  s.ops["native.input"] = async ([, op, raw]) => {
    const textBody = raw && typeof raw === "object" && "text" in raw ? String(raw.text) : "";
    if (op === "webarea") return { x: 0, y: 0, width: 800, height: 600 };
    steps.push(String(op));
    if (op === "key" && scenario === "replaced before typing") document = "replacement";
    if (op === "type") {
      text += textBody;
      if (scenario === "paused before send") await press(pageOf(tab), "pause");
      if (scenario === "inspect-only before send") await press(pageOf(tab), "inspect_on");
    }
    return {};
  };
  try {
    const interrupted = scenario === "paused before send" || scenario === "inspect-only before send";
    const result = call(a.pid, "real_input", { tab, do: "type", ref: "#name", text: interrupted ? "Alice\n" : "Alice" });
    if (interrupted) {
      await expect(result).rejects.toMatchObject({ code: "effect_unknown" });
      expect(steps).toEqual(["key", "type"]);
      expect(text).toBe("Alice");
      await press(pageOf(tab), scenario === "paused before send" ? "giveback" : "inspect_off");
      await expect(call(a.pid, "click", { tab, ref: "#send" })).rejects.toMatchObject({ code: "effect_unknown" });
    } else if (scenario === "replaced before typing" || scenario === "focus moved before typing") {
      await expect(result).rejects.toMatchObject({ code: "effect_unknown" });
      expect(steps).toEqual(["key"]);
      expect(text).toBe("");
      await expect(call(a.pid, "click", { tab, ref: "#send" })).rejects.toMatchObject({ code: "effect_unknown" });
    } else {
      expect(await result).toMatchObject({ kept: true });
      expect(steps).toEqual(scenario === "focused" ? ["key", "type"] : ["click", "key", "type"]);
      expect(text).toBe("Alice");
    }
    const calls = (await shown(pageOf(tab))).agent.calls;
    expect(calls.filter((c) => c.tool === "real_input")).toHaveLength(1);
    expect(calls.filter((c) => c.tool === "action_admit" || c.tool === "native_input" || c.tool === "action_finish")).toHaveLength(0);
  } finally {
    delete s.ops["native.input"];
    script.mockRestore();
  }
});

test("a routed WebKit type does not follow a replacement tab even at the same origin", async () => {
  const a = agent();
  const original = await open(a.pid, "https://type-routed.example/first");
  const next = await open(a.pid, "https://type-routed.example/second");
  recordReplaced(original, next);
  await expect(call(a.pid, "real_input", { tab: original, do: "type", text: "Alice", routeOrigin: "https://type-routed.example" }))
    .rejects.toMatchObject({ code: "stale_view", effect: "none" });
});

test("a control without its page's secret, or from another site, is refused and leaves the agent working", async () => {
  const a = agent();
  const tab = await open(a.pid, "https://a.example/");
  const page = pageOf(tab);
  expect((await press(page, "stop", { secret: "a-guess" })).status).toBe(403);
  expect((await press(page, "stop", { origin: "https://evil.example" })).status).toBe(403);
  expect((await press(page, "stop", { site: "cross-site" })).status).toBe(403);
  // A site that points its own name at 127.0.0.1 is same-origin to itself.
  expect((await press(page, "stop", { host: "rebound.example" })).status).toBe(403);
  expect(await call(a.pid, "info", { tab })).toMatchObject({ url: "https://a.example/" });
  expect((await shown(page)).agent.status).toBe("working");
});

test("what an agent types appears neither in its record nor in the pages' JSON, even when an error repeats it", async () => {
  const a = agent();
  // made up for this test, shaped like a password
  const typed = "hunter2-Correct-Horse";
  const tab = await open(a.pid, "https://a.example/login");
  await call(a.pid, "type", { tab, ref: "e5", text: typed });
  await expect(call(a.pid, "type", { tab, ref: "gone", text: typed })).rejects.toThrow(typed);
  // A key pressed alone is typing too, as with a code entered a digit at a time.
  await call(a.pid, "press", { tab, key: "q" });
  const page = pageOf(tab);
  const record = (await shown(page)).agent.calls;
  expect(record.map((c) => c.tool)).toEqual(["press", "type", "type", "open"]);
  expect(record[0].args).not.toContain("q");
  const everything = JSON.stringify(record) + (await (await ask(`${page.origin}/agents.json`)).text());
  expect(everything).not.toContain(typed);
  // A page typed in is a form in progress, which no cleanup closes: only
  // its agent's own close does.
  await call(a.pid, "close", { tab });
});

const listed = async (owner: number) => ((await (await ask("http://127.0.0.1:37334/agents.json")).json()) as Overview).agents.find((a) => a.owner === owner);

// A session from before 11-30 asks for print sheets at each turn end: it
// gets nothing to look at, and no record of a working agent comes of it.
test("an old session's look for print sheets finds none and announces no browser task", async () => {
  const a = agent();
  expect(await call(a.pid, "space", { op: "sheets" })).toEqual({ windows: [] });
  expect(await listed(a.pid)).toBeUndefined();
});

// 10-07: Safari came in front about 30 times in 30 minutes over the
// terminal he typed in, and no record said for which agent. On 11-30 the
// owner gave agents Harness Browser, where activating a tab brings nothing
// to the front.
test("an agent activating its own tab brings nothing to the front, and no record counts a raise", async () => {
  const raised = spyOn(front, "input").mockResolvedValue({});
  try {
    const [a, b] = [agent(), agent()];
    const tab = await open(a.pid, "https://a.example/");
    await open(b.pid, "https://b.example/");
    await call(a.pid, "activate", { tab });
    await call(a.pid, "activate", { tab });
    expect([(await listed(a.pid))?.raised ?? 0, (await listed(b.pid))?.raised ?? 0]).toEqual([0, 0]);
    expect(raised.mock.calls.filter(([args]) => args[0] === "activate")).toHaveLength(0);
  } finally {
    mock.restore();
  }
});

// 10-07: an agent showed 0 tabs while a tab it opened sat in a window apart
// from its own.
test("an agent's tab count takes in the tabs it opened outside its window", async () => {
  const a = agent();
  const tab = await open(a.pid, "https://a.example/1");
  await open(a.pid, "https://a.example/2");
  s.tabs.get(tab)!.windowId = 7;
  expect((await listed(a.pid))?.tabs).toBe(2);
});

const observedCall = <T>(owner: number, tool: string, args: Record<string, unknown>, run: (pinned: Record<string, unknown>) => Promise<T>) => watched(owner, tool, args, () => runAs(owner, () => missionCall(tool, args, run)));
const native = (owner: number, args: Record<string, unknown>) => watched(owner, "action_admit", args, () => runAs(owner, () => admitNativeAction(args)));
const fullView = { snapshot: "[1] button Continue", truncated: false };

test("a password change queued during takeover requires a fresh view before it writes", async () => {
  const a = agent();
  const tab = await open(a.pid, "https://password-change.example/");
  const page = pageOf(tab);
  const effects: string[] = [];
  const change = spyOn(passwords, "change").mockImplementation(async () => {
    effects.push("vault and form update");
    return { filled: ["new password"], username: "fixture-user", site: "password-change.example", stagedChange: "fixture-change", next: "Confirm after the site accepts the new password." };
  });
  try {
    expect((await press(page, "drive")).status).toBe(200);
    const queued = call(a.pid, "passwords", { tab, do: "change" }).then(() => "changed", (error: unknown) => failureOf(error).code);
    await settled();
    expect(effects).toEqual([]);
    expect((await press(page, "giveback")).status).toBe(200);
    expect(await queued).toBe("stale_view");
    expect(effects).toEqual([]);
    await call(a.pid, "snapshot", { tab });
    await call(a.pid, "passwords", { tab, do: "change" });
    expect(effects).toEqual(["vault and form update"]);
  } finally {
    change.mockRestore();
    await call(a.pid, "snapshot", { tab });
    await call(a.pid, "close", { tab });
  }
});

test("a click queued in the tab's real dispatch lane cannot act after giveback until that tab is observed", async () => {
  const a = agent();
  const tab = await open(a.pid, "https://queued.example/");
  const other = await open(a.pid, "https://other.example/");
  s.tabs.get(other)!.windowId = USER_WINDOW;
  const page = pageOf(tab);
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<{ ok: true }>();
  const original = bridge.tab.bind(bridge);
  let sent = 0;
  const relay = spyOn(bridge, "tab").mockImplementation(async (...args) => {
    if (args[0] === tab && args[1] === "click") {
      s.changed.add(tab);
      sent++;
      if (sent === 1) { entered.resolve(); return finish.promise; }
    }
    return original(...args);
  });
  try {
    const first = call(a.pid, "click", { tab, ref: "first" });
    await entered.promise;
    const queued = call(a.pid, "click", { tab, ref: "queued" }).then(() => "acted", (e: unknown) => failureOf(e).code);
    await settled();
    expect((await press(page, "drive")).status).toBe(200);
    expect((await press(page, "giveback")).status).toBe(200);
    finish.resolve({ ok: true });
    await first;
    expect(await queued).toBe("stale_view");
    expect(sent).toBe(1);
    await expect(call(a.pid, "click", { tab: other, ref: "other" })).rejects.toMatchObject({ code: "stale_view" });
    await call(a.pid, "snapshot", { tab: other });
    await call(a.pid, "click", { tab: other, ref: "other" });
    expect(await call(a.pid, "info", { tab })).toMatchObject({ url: "https://queued.example/" });
    await expect(call(a.pid, "click", { tab, ref: "queued" })).rejects.toMatchObject({ code: "stale_view" });
    await call(a.pid, "snapshot", { tab });
    await call(a.pid, "click", { tab, ref: "queued" });
    expect(sent).toBe(2);
  } finally {
    finish.resolve({ ok: true });
    relay.mockRestore();
  }
});

test("a click already waiting at takeover is held after giveback, and a late pre-takeover read cannot clear it", async () => {
  const a = agent();
  const tab = await open(a.pid, "https://late.example/");
  const page = pageOf(tab);
  const reading = Promise.withResolvers<void>();
  const late = Promise.withResolvers<typeof fullView>();
  const read = observedCall(a.pid, "snapshot", { tab }, async () => { reading.resolve(); return late.promise; });
  await reading.promise;
  expect((await press(page, "drive")).status).toBe(200);
  const before = s.effects.length;
  const held = call(a.pid, "click", { tab, ref: "old" }).then(() => "acted", (e: unknown) => failureOf(e).code);
  await settled();
  expect((await press(page, "giveback")).status).toBe(200);
  late.resolve(fullView);
  await read;
  expect(await held).toBe("stale_view");
  expect(s.effects).toHaveLength(before);
  await call(a.pid, "snapshot", { tab });
  await call(a.pid, "click", { tab, ref: "fresh" });
  expect(s.effects.at(-1)).toEqual({ tab, ref: "fresh" });
});

test.each([
  { tool: "snapshot", args: { query: "Continue" }, value: fullView },
  { tool: "snapshot", args: { root: "main" }, value: fullView },
  { tool: "snapshot", args: { interactive: true }, value: fullView },
  { tool: "snapshot", args: { diff: true }, value: fullView },
  { tool: "extract", args: {}, value: { text: "Continue", truncated: true } },
  { tool: "snapshot", args: {}, value: { ...fullView, truncated: true } },
  { tool: "snapshot", args: {}, value: { ...fullView, snapshot: "+ [1] button Continue", changes: "delta" } },
  { tool: "snapshot", args: { since: "old-revision" }, value: { snapshot: "", update: { kind: "delta", revision: "new-revision", baseRevision: "old-revision", edits: [{ start: 0, deleteCount: 1, lines: ["Continue"] }] } } },
  { tool: "snapshot", args: { since: "old-revision" }, value: { snapshot: "", update: { kind: "unchanged", revision: "old-revision", baseRevision: "old-revision" } } },
  { tool: "shot", args: { ifChanged: true }, value: { unchanged: true, previous: { path: "/a/previous.png" } } },
  { tool: "extract", args: { selector: "main" }, value: { text: "Continue" } },
  { tool: "extract", args: { as: "table" }, value: { tables: [] } },
])("a partial $tool result does not release old target assumptions", async ({ tool, args, value }) => {
  const a = agent();
  const tab = await open(a.pid, "https://partial.example/");
  const page = pageOf(tab);
  await press(page, "drive");
  await press(page, "giveback");
  await observedCall(a.pid, tool, { ...args, tab }, async () => value);
  await expect(call(a.pid, "click", { tab, ref: "old" })).rejects.toMatchObject({ code: "stale_view" });
  await observedCall(a.pid, "extract", { tab }, async () => ({ text: "The full page now offers Continue", truncated: false }));
  await call(a.pid, "click", { tab, ref: "new" });
});

test("reading a different tab cannot release the tab the user changed", async () => {
  const a = agent();
  const tab = await open(a.pid, "https://changed.example/");
  const other = await open(a.pid, "https://unrelated.example/");
  await call(a.pid, "info", { tab });
  await press(pageOf(tab), "drive");
  await press(pageOf(tab), "giveback");
  await call(a.pid, "snapshot", { tab: other });
  await expect(call(a.pid, "click", { tab, ref: "old" })).rejects.toMatchObject({ code: "stale_view" });
  await call(a.pid, "click", { tab: other, ref: "safe" });
});

// A repeat snapshot within 2 minutes answers with only the changed lines
// (tools.ts), which release nothing; the read the refusal asks for must.
test("a plain snapshot of a tab the user changed answers with the whole page and releases it", async () => {
  const a = agent();
  const tab = await open(a.pid, "https://changed-read.example/");
  const read = () => watched(a.pid, "snapshot", { tab }, () => runAs(a.pid, () => callTool("snapshot", { tab }, true), JSON.stringify(["session", "agent"]), true));
  await read();
  expect(await read()).toMatchObject({ snapshot: "", changes: "unchanged" });
  await press(pageOf(tab), "drive");
  await press(pageOf(tab), "giveback");
  const after = await read();
  expect(after).toMatchObject({ snapshot: "[1] button Continue" });
  expect(after).not.toHaveProperty("changes");
  await call(a.pid, "click", { tab, ref: "fresh" });
});

test("an uncertain identical action is blocked until observation, without blocking another target or deterministic validation retries", async () => {
  const a = agent();
  const tab = await open(a.pid, "https://uncertain.example/");
  let sent = 0;
  const action = () => observedCall(a.pid, "click", { tab, ref: 9 }, async () => { sent++; throw new HarnessError("timeout", "reply lost after dispatch"); });
  await expect(action()).rejects.toMatchObject({ code: "timeout", effect: "possibly_effected" });
  await expect(observedCall(a.pid, "click", { ref: "9", tab, snapshot: true, x: 20, y: 30, ignored: "not part of the action" }, async () => { sent++; return { ok: true }; })).rejects.toMatchObject({ code: "effect_unknown" });
  for (const noWaitAfter of [false, true]) {
    await expect(observedCall(a.pid, "click", { tab, ref: 9, noWaitAfter }, async () => { sent++; return { ok: true }; })).rejects.toMatchObject({ code: "effect_unknown" });
  }
  expect(sent).toBe(1);
  await call(a.pid, "click", { tab, ref: "different" });
  await expect(call(a.pid, "click", { tab })).rejects.toMatchObject({ code: "invalid_argument", effect: "none" });
  await expect(call(a.pid, "click", { tab })).rejects.toMatchObject({ code: "invalid_argument", effect: "none" });
  await call(a.pid, "snapshot", { tab });
  await expect(action()).rejects.toMatchObject({ code: "timeout" });
  expect(sent).toBe(2);
});

// A lock refusal did not send the call, but it says an identical earlier one
// may have happened: its envelope says so (effect_unknown's defaults), not
// effect none beside "may already have happened" (MineSessionD-7).
test("a refused repeat of an uncertain action reports the earlier action's unknown effect and is not retryable", async () => {
  const a = agent();
  const tab = await open(a.pid, "https://refusal.example/");
  await expect(observedCall(a.pid, "click", { tab, ref: 4 }, async () => { throw new HarnessError("timeout", "reply lost after dispatch"); })).rejects.toMatchObject({ effect: "possibly_effected" });
  await expect(observedCall(a.pid, "click", { tab, ref: 4 }, async () => ({ ok: true }))).rejects.toMatchObject({ code: "effect_unknown", effect: "possibly_effected", retryable: false });
});

// On 11-17 an eval {file} that read a page's script bundles failed after
// it was sent. The agent rewrote the file and sent it with a timeoutMs,
// and the new code was refused as a repeat of the old, the path alone
// compared, with "this call was not sent" and no why.
test("an eval file rewritten after an uncertain run is sent; the same code is refused saying why, and read: true runs it", async () => {
  const a = agent();
  const tab = await open(a.pid, "https://bundles.example/");
  const dir = mkdtempSync("/private/var/tmp/safari-eval-file-");
  const file = `${dir}/read.js`;
  let sent = 0;
  const run = (args: Record<string, unknown> = {}) => observedCall(a.pid, "eval", { tab, file, ...args }, async () => { sent++; throw new HarnessError("timeout", "reply lost after dispatch"); });
  try {
    writeFileSync(file, "fetch('/a.js')");
    await expect(run()).rejects.toMatchObject({ effect: "possibly_effected" });
    await expect(run({ timeoutMs: 60000 })).rejects.toMatchObject({ code: "effect_unknown", message: expect.stringMatching(/^the same action failed after it was sent and may already have happened, so this call was not sent; if its code only reads, send it again with read: true/) });
    expect(sent).toBe(1);
    await expect(run({ read: true })).rejects.toMatchObject({ code: "timeout" });
    writeFileSync(file, "Promise.allSettled([fetch('/a.js')])");
    await expect(run()).rejects.toMatchObject({ code: "timeout" });
    expect(sent).toBe(3);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

// A site kit's read (Slack's conversations.history goes out as a POST from
// the page) says read: it can run twice, so losing its answer holds nothing
// (MineSessionD-7, MineSessionE-4).
test.each([
  { tool: "eval", args: { expression: "fetch('/api/conversations.history', { method: 'POST' })", page: true, read: true } },
  { tool: "fetch", args: { url: "https://reads.example/api/files.info", method: "POST", body: "file=F1", read: true } },
])("a read-only $tool that loses its answer can be asked again at once", async ({ tool, args }) => {
  const a = agent();
  const tab = await open(a.pid, "https://reads.example/");
  let sent = 0;
  const read = () => observedCall(a.pid, tool, { ...args, tab }, async () => { sent++; if (sent === 1) throw new Error("Load failed: a request got no answer"); return { result: "messages" }; });
  await expect(read()).rejects.toThrow("Load failed");
  expect(await read()).toEqual({ result: "messages" });
  expect(sent).toBe(2);
});

// The same uncertain request from a second tab on the same site is the same
// request: a new repl session's tab must not admit it (MineSessionE-4).
test.each([
  { tool: "eval", args: { expression: "fetch('/api/chat.postMessage', { method: 'POST' })", page: true } },
  { tool: "fetch", args: { url: "https://posts.example/api/chat.postMessage", method: "POST", body: "text=hi" } },
])("an uncertain $tool is refused in another tab on its site until a tab there is read whole", async ({ tool, args }) => {
  const a = agent();
  const first = await open(a.pid, "https://posts.example/");
  const second = await open(a.pid, "https://posts.example/park");
  const elsewhere = await open(a.pid, "https://other-site.example/");
  let sent = 0;
  const post = (tab: number, fail = false) => observedCall(a.pid, tool, { ...args, tab }, async () => { sent++; if (fail) throw new HarnessError("timeout", "reply lost after dispatch"); return { ok: true }; });
  await expect(post(first, true)).rejects.toMatchObject({ code: "timeout", effect: "possibly_effected" });
  await expect(post(second)).rejects.toMatchObject({ code: "effect_unknown" });
  expect(sent).toBe(1);
  if (tool === "eval") await post(elsewhere);
  await observedCall(a.pid, "snapshot", { tab: second }, async () => fullView);
  await post(second);
  expect(sent).toBe(tool === "eval" ? 3 : 2);
});

// From 11-28 to 11-30, map --what eval over a site's search pages: one
// page's eval failed after it was sent, and every later page of that map
// on the site was refused as its repeat. Each page of one map is asked for
// once; another map, or a repl, sending the same eval is still refused.
test("one map's eval on each page of a site goes on after a page's uncertain failure; the next map's is refused", async () => {
  const a = agent();
  const tabs = [await open(a.pid, "https://shop.example/search?q=a"), await open(a.pid, "https://shop.example/search?q=b"), await open(a.pid, "https://shop.example/search?q=c")];
  const expression = "[...document.querySelectorAll('.item')].map(e => e.textContent)";
  let sent = 0;
  const read = (tab: number, fail = false) => observedCall(a.pid, "eval", { tab, expression }, async () => { sent++; if (fail) throw new HarnessError("timeout", "reply lost after dispatch"); return { result: ["item"] }; });
  const map = (pages: (() => Promise<unknown>)[]) => observedCall(a.pid, "map", { urls: [], what: "eval", expression }, async () => {
    const out = [];
    for (const page of pages) out.push(await page().then(() => "read", (e: HarnessError) => e.code));
    return out;
  });
  expect(await map([() => read(tabs[0], true), () => read(tabs[1]), () => read(tabs[2])])).toEqual(["timeout", "read", "read"]);
  expect(sent).toBe(3);
  expect(await map([() => read(tabs[1])])).toEqual(["effect_unknown"]);
  await expect(read(tabs[2])).rejects.toMatchObject({ code: "effect_unknown" });
  expect(sent).toBe(3);
});

// download by url (or of the file a tab shows) fetches; a local save error
// after it leaves nothing on the page to repeat (MineSessionE-4).
test("a url download that failed saving can be asked again with another out", async () => {
  const a = agent();
  const tab = await open(a.pid, "https://files.example/");
  let sent = 0;
  const download = (out: string) => observedCall(a.pid, "download", { tab, url: "https://files.example/a.png", out }, async () => {
    sent++;
    if (out === "/tmp/folder") throw Object.assign(new Error("EISDIR: illegal operation on a directory, open '/tmp/folder'"), { code: "EISDIR" });
    return { path: out };
  });
  await expect(download("/tmp/folder")).rejects.toThrow("EISDIR");
  expect(await download("/tmp/folder/a.png")).toEqual({ path: "/tmp/folder/a.png" });
  expect(sent).toBe(2);
});

// Failures before the page is touched did nothing, whatever the tool
// (MineSessionC-6, MineSessionB-5c).
test("an action refused before it reaches the page reports effect none and holds no retry", async () => {
  const a = agent();
  const tab = await open(a.pid, "https://early.example/");
  const clicks = s.effects.length;
  await expect(call(a.pid, "click", { tab, ref: "1", snapshot: { maxNodes: -1 } })).rejects.toMatchObject({ code: "invalid_argument", effect: "none" });
  await expect(call(a.pid, "eval", { tab, expression: "(" })).rejects.toMatchObject({ code: "invalid_argument", effect: "none" });
  await expect(call(a.pid, "upload", { tab, paths: ["relative-file"] })).rejects.toMatchObject({ code: "invalid_argument", effect: "none" });
  await expect(call(a.pid, "cookies", { tab, do: "clear", url: "file:///fixture" })).rejects.toMatchObject({ code: "invalid_argument", effect: "none" });
  expect(s.effects.length).toBe(clicks);
  await call(a.pid, "click", { tab, ref: "1" });
  expect(s.effects.length).toBe(clicks + 1);
});

test("missing or unreadable eval files fail without holding a retry", async () => {
  const a = agent();
  const tab = await open(a.pid, "https://eval-files.example/");
  const dir = mkdtempSync("/private/var/tmp/safari-eval-file-");
  const missing = `${dir}/missing.js`;
  try {
    for (const file of [missing, dir]) {
      for (let attempt = 0; attempt < 2; attempt++) {
        await expect(call(a.pid, "eval", { tab, file })).rejects.toMatchObject({
          code: "invalid_argument", effect: "none", message: expect.stringContaining(file),
        });
      }
    }
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test.each([
  [{}, "eval needs expression"],
  [{ expression: "1", file: "other.js" }, "give one of expression, file, or reader"],
  [{ file: "relative.js" }, "file must be an absolute path"],
  [{ expression: "1", timeoutMs: 0 }, "timeoutMs must be from 1"],
] as const)("invalid eval arguments fail without holding another try: %j", async (args, message) => {
  const a = agent();
  const tab = await open(a.pid, "https://eval-arguments.example/");
  for (let attempt = 0; attempt < 2; attempt++) {
    await expect(call(a.pid, "eval", { tab, ...args })).rejects.toMatchObject({
      code: "invalid_argument", effect: "none", message: expect.stringContaining(message),
    });
  }
});

// The extension answers an action on a tab gone before it was asked as
// never sent (background.js); the harness's own word on why the tab went
// keeps that (MineSessionC-6).
test("a click on a tab the harness closed earlier reports effect none, as the extension answered", async () => {
  const a = agent();
  const tab = await open(a.pid, "https://closed-earlier.example/");
  await tools.closeTab(tab, "the test closed it before the click");
  const relay = s.ops.relay;
  s.ops.relay = () => { throw Object.assign(new Error(`that tab is gone: Safari has had no tab ${tab}; find it with tabs, or open it again`), { failure: { code: "stale_view", effect: "none", retryable: false } }); };
  try {
    await expect(call(a.pid, "click", { tab, ref: "1" })).rejects.toMatchObject({ code: "stale_view", effect: "none", message: expect.stringContaining("that tab is gone") });
  } finally {
    s.ops.relay = relay;
  }
});

// On 10-29 a click on GitHub's "Load more" lost its reply, and every whole
// read after it came back cut at its limit, so none released the click.
test.each([
  { tool: "extract", args: {}, value: { text: "Load more", truncated: true, total: 189_269, saved: "/saved/long.example.txt" } },
  { tool: "extract", args: { maxBytes: 200_000 }, value: { text: "Load more", truncated: false } },
  { tool: "snapshot", args: { maxNodes: 5000 }, value: fullView },
])("after an uncertain action, a whole $tool read releases it, and the same read narrowed by query does not", async ({ tool, args, value }) => {
  const a = agent();
  const tab = await open(a.pid, "https://long.example/");
  let sent = 0;
  const action = () => observedCall(a.pid, "click", { tab, ref: 9 }, async () => { sent++; throw new HarnessError("timeout", "reply lost after dispatch"); });
  await expect(action()).rejects.toMatchObject({ effect: "possibly_effected" });
  await observedCall(a.pid, tool, { ...args, tab, query: "Load more" }, async () => value);
  await expect(action()).rejects.toMatchObject({ code: "effect_unknown" });
  await observedCall(a.pid, tool, { ...args, tab }, async () => value);
  await expect(action()).rejects.toMatchObject({ code: "timeout" });
  expect(sent).toBe(2);
});

test("each nested run step is checked separately after giveback", async () => {
  const a = agent();
  const tab = await open(a.pid, "https://run-changed.example/");
  const other = await open(a.pid, "https://run-other.example/");
  await call(a.pid, "info", { tab });
  await press(pageOf(tab), "drive");
  await press(pageOf(tab), "giveback");
  const before = s.effects.length;
  await call(a.pid, "snapshot", { tab: other });
  const result = await call(a.pid, "run", { steps: [
    { tool: "click", args: { tab: other, ref: "allowed" } },
    { tool: "click", args: { tab, ref: "stale" } },
    { tool: "click", args: { tab: other, ref: "not-run" } },
  ] });
  expect(result).toMatchObject({ steps: [{ value: expect.anything() }, { failure: { code: "stale_view" } }], notRun: 1 });
  expect(s.effects.slice(before)).toEqual([{ tab: other, ref: "allowed" }]);
});

test("native input permits pin the owner and remain uncertain until completion; reads in flight cannot clear an unfinished permit", async () => {
  const [a, b] = [agent(), agent()];
  const tab = await open(a.pid, "https://native.example/");
  const permit = await native(a.pid, { tab });
  const pending = await (await ask(`http://127.0.0.1:37334/agents/history.json?id=${(await listed(a.pid))!.id}`)).json();
  expect(pending.missions[0].calls.at(-1)).toMatchObject({ tool: "real_input", outcome: "running" });
  await call(a.pid, "snapshot", { tab });
  await expect(native(a.pid, { tab })).rejects.toMatchObject({ code: "effect_unknown", retryable: false });
  await expect(runAs(b.pid, () => finishNativeAction(tab, permit.permit, false))).rejects.toMatchObject({ code: "invalid_argument" });
  await runAs(a.pid, () => finishNativeAction(tab, permit.permit, true));
  await expect(native(a.pid, { tab })).rejects.toMatchObject({ code: "effect_unknown" });
  await call(a.pid, "snapshot", { tab });
  const next = await native(a.pid, { tab });
  await runAs(a.pid, () => finishNativeAction(tab, next.permit, false));
  await expect(runAs(a.pid, () => finishNativeAction(tab, next.permit, false))).rejects.toMatchObject({ code: "invalid_argument" });
});

test("ordinary native completions batch history writes while uncertain outcomes survive immediate restart", async () => {
  const a = agent();
  const tab = await open(a.pid, "https://native-history.example/");
  const directory = mkdtempSync("/private/var/tmp/safari-native-history-");
  const path = `${directory}/history.json`;
  const empty = JSON.stringify({ version: 1, missions: [] });
  writeFileSync(path, empty);
  const listener = spyOn(front, "onRaised").mockImplementation(() => {});
  let active: typeof Mission | undefined;
  let restarted: typeof Mission | undefined;
  try {
    const running = active = await import(`./mission.ts?native-history-active-${randomUUID()}`) as typeof Mission;
    active.openMissionHistory(path);
    const admit = () => running.watched(a.pid, "action_admit", { tab }, () => runAs(a.pid, () => running.admitNativeAction({ tab })));
    jest.useFakeTimers();
    const first = await admit();
    await runAs(a.pid, () => running.finishNativeAction(tab, first.permit, false, false));
    expect(readFileSync(path, "utf8")).toBe(empty);
    jest.advanceTimersByTime(500);
    await running.flushMissionHistory();
    expect(JSON.parse(readFileSync(path, "utf8")).missions[0].calls).toContainEqual(expect.objectContaining({ tool: "real_input", outcome: "done" }));
    const second = await admit();
    await runAs(a.pid, () => running.finishNativeAction(tab, second.permit, true, false));
    restarted = await import(`./mission.ts?native-history-restart-${randomUUID()}`) as typeof Mission;
    restarted.openMissionHistory(path);
    const result = await ask(`${pageOf(tab).origin}/agents/history.json`, undefined, restarted.missionRoute);
    const saved = (await result.json()).missions[0];
    expect(saved.interrupted).toBe(true);
    expect(saved.calls.filter((entry: { tool: string }) => entry.tool === "real_input")).toEqual([
      expect.objectContaining({ outcome: "done" }),
      expect.objectContaining({ outcome: "failed", code: "effect_unknown" }),
    ]);
  } finally {
    jest.useRealTimers();
    listener.mockRestore();
    a.kill();
    await a.exited;
    const ended = Promise.withResolvers<void>();
    watchOwner(a.pid, ended.resolve);
    await ended.promise;
    await active?.flushMissionHistory();
    await restarted?.flushMissionHistory();
    rmSync(directory, { recursive: true, force: true });
  }
});

test.each(["click", "key"] as const)("Harness Browser sends one daemon request per native %s, never into a replacement document or after a lost reply", async (kind) => {
  const a = agent();
  const tab = await open(a.pid, "https://native-receipt.example/");
  const params = kind === "click" ? { x: 140, y: 60 } : { key: "Enter" };
  const input = [tab, kind, kind === "click" ? { ...params, count: 1, button: "left" } : params];
  const send = () => INPUT_TOOLS.real_input.run({ tab, do: kind, ...params });
  const originalRelay = s.ops.relay;
  const originalInput = s.ops["native.input"];
  const effects: unknown[][] = [];
  let replaced = true;
  let loseReply = true;
  s.ops.relay = (args) => {
    if (args[0] === tab && args[1] === "tabInfo") return { viewport: { w: 1280, h: 800 } };
    if (args[0] === tab && args[1] === "inputState") {
      const [options] = args[2] as [{ binding?: { document?: string } }];
      return { marks: effects.length, focus: true, document: replaced && options.binding?.document ? "replacement" : "original" };
    }
    return originalRelay(args);
  };
  s.ops["native.input"] = ([id, action, options]) => {
    if (action === "webarea") return { x: 0, y: 0, width: 1280, height: 800 };
    effects.push([id, action, options]);
    if (loseReply) throw new Error("host disconnected after delivery");
    return { ok: true };
  };
  const transport = spyOn(daemonRpc, "rpc").mockImplementation((tool, args = {}) => call(a.pid, tool, args));
  const capture = spyOn(tools, "screenshot").mockRejectedValue(new HarnessError("privacy", "no picture here"));
  try {
    await expect(send()).rejects.toMatchObject({ code: "stale_view", effect: "none" });
    expect(effects).toEqual([]);
    replaced = false;
    await expect(send()).rejects.toMatchObject({ code: "effect_unknown", effect: "possibly_effected" });
    expect(effects).toEqual([input]);
    loseReply = false;
    await expect(send()).rejects.toMatchObject({ code: "effect_unknown" });
    expect(effects).toEqual([input]);
    await call(a.pid, "snapshot", { tab });
    expect((await press(pageOf(tab), "pictures_on")).status).toBe(200);
    expect(await send()).toMatchObject(kind === "click" ? { ok: true, background: true } : { ok: true });
    expect(effects).toEqual([input, input]);
    expect(transport.mock.calls.map(([tool]) => tool)).toEqual(Array(4).fill("real_input"));
    expect(capture).toHaveBeenCalledTimes(1);
    if (kind === "key") {
      await call(a.pid, "real_input", { tab, do: "key", key: "cmd+a" });
      expect(capture).toHaveBeenCalledTimes(1);
    }
  } finally {
    capture.mockRestore();
    transport.mockRestore();
    s.ops.relay = originalRelay;
    if (originalInput) s.ops["native.input"] = originalInput;
    else delete s.ops["native.input"];
  }
});

test("an uncertain native click stops a queued key from reaching the browser", async () => {
  const a = agent();
  const tab = await open(a.pid, "https://queued-native.example/");
  const relay = s.ops.relay;
  const request = bridge.request.bind(bridge);
  const entered = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<never>();
  const delivered: unknown[] = [];
  s.ops.relay = (args) => {
    if (args[0] === tab && args[1] === "tabInfo") return { viewport: { w: 1280, h: 800 } };
    if (args[0] === tab && args[1] === "inputState") return { marks: 1, focus: true, document: "original" };
    return relay(args);
  };
  const native = spyOn(bridge, "request").mockImplementation(async (...args) => {
    if (args[0] !== "native.input" || args[1]?.[0] !== tab) return request(...args);
    const action = args[1][1];
    if (action === "webarea") return { x: 0, y: 0, width: 1280, height: 800 };
    delivered.push(action);
    if (action === "click") { entered.resolve(); return reply.promise; }
    return { ok: true };
  });
  const click = call(a.pid, "real_input", { tab, do: "click", x: 140, y: 60 }).catch((error) => error);
  let key: Promise<unknown> | undefined;
  try {
    await entered.promise;
    key = call(a.pid, "real_input", { tab, do: "key", key: "Enter" }).catch((error) => error);
    await settled();
    expect(delivered).toEqual(["click"]);
    reply.reject(new Error("no native reply"));
    expect(await click).toMatchObject({ effect: "possibly_effected" });
    expect(await key).toMatchObject({ code: "effect_unknown" });
    expect(delivered).toEqual(["click"]);
  } finally {
    reply.reject(new Error("fixture closed"));
    await Promise.all([click, key]);
    s.ops.relay = relay;
    native.mockRestore();
  }
});

test("an invalid native click does not hold a subsequent click for inspection", async () => {
  const a = agent();
  const tab = await open(a.pid, "https://invalid-native.example/");
  const relay = s.ops.relay;
  s.ops.relay = (args) => args[0] === tab && args[1] === "inputState"
    ? { marks: 1, focus: true, document: "original" } : relay(args);
  try {
    await expect(call(a.pid, "real_input", { tab, do: "click", ref: "1", count: 4 }))
      .rejects.toMatchObject({ code: "invalid_argument", effect: "none" });
    expect(s.effects.filter((effect) => effect.tab === tab)).toEqual([]);
    await expect(call(a.pid, "click", { tab, ref: "1" })).resolves.toMatchObject({ ok: true });
  } finally {
    s.ops.relay = relay;
  }
});

test("old pages and late stopped-call cleanup cannot control a later mission at the same owner number", async () => {
  const a = agent();
  const tab = await open(a.pid, "https://ended.example/");
  const page = pageOf(tab);
  const old = await listed(a.pid);
  const oldWindow = /data-secret="([^"]+)"/.exec(await (await ask(page.href)).text())?.[1];
  const oldPage = /data-secret="([^"]+)"/.exec(await (await ask(`${page.origin}/agents`)).text())?.[1];
  const entered = Promise.withResolvers<void>();
  const late = Promise.withResolvers<{ url: string }>();
  const pending = observedCall(a.pid, "info", { tab }, async () => { entered.resolve(); return late.promise; });
  try {
    await entered.promise;
    expect((await press(page, "stop")).status).toBe(200);
    a.kill();
    await a.exited;
    const ended = Promise.withResolvers<void>();
    watchOwner(a.pid, ended.resolve);
    await ended.promise;
    await observedCall(a.pid, "info", { tab }, async () => ({ url: "https://later.example/" }));
    expect((await listed(a.pid))?.id).not.toBe(old?.id);
    late.resolve({ url: "https://ended.example/" });
    await pending;
    expect((await press(page, "stop", { secret: oldWindow })).status).toBe(409);
    const res = await ask(`${page.origin}/agents/control`, { method: "POST", headers: { "content-type": "application/json", origin: page.origin }, body: JSON.stringify({ owner: a.pid, secret: oldPage, action: "stop" }) });
    expect(res.status).toBe(403);
    const retained = await (await ask(`${page.origin}/agents/history.json?id=${old?.id}`)).json();
    expect(retained.missions[0]).toMatchObject({ id: old?.id, controls: false, status: "stopped" });
  } finally {
    late.resolve({ url: "https://ended.example/" });
    await pending;
  }
});

const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

test("action pictures are off by default, use the protected screenshot API when enabled, and are served only from retained verified records", async () => {
  const a = agent();
  const tab = await open(a.pid, "https://pictures.example/?token=not-for-history");
  const page = pageOf(tab);
  const roots = new Set<string>();
  let receipt: string | undefined;
  const capture = spyOn(tools, "screenshot").mockImplementation(async (opts) => {
    if (!opts.out) throw new Error("missing private output");
    roots.add(dirname(dirname(opts.out)));
    const saved = await saveCapture({ data: PIXEL, source: { url: "https://pictures.example/?token=not-for-history", title: "A page", capturedAt: new Date().toISOString(), width: 1, height: 1, viewport: { width: 1, height: 1, devicePixelRatio: 1 }, privacy: { masked: 1 } } }, opts.out);
    receipt = saved.evidence.path;
    return saved;
  });
  try {
    await call(a.pid, "click", { tab, ref: "first" });
    expect(capture).not.toHaveBeenCalled();
    expect((await press(page, "pictures_on")).status).toBe(200);
    await call(a.pid, "click", { tab, ref: "second" });
    expect(capture).toHaveBeenCalledTimes(1);
    const id = (await listed(a.pid))!.id;
    const saved = await (await ask(`${page.origin}/agents/history.json?id=${id}`)).json();
    const picture = saved.missions[0].calls.find((c: { picture?: unknown }) => c.picture)?.picture;
    expect(picture).toMatchObject({ capture: { width: 1, height: 1, masked: 1, url: "https://pictures.example" } });
    expect(JSON.stringify(saved)).not.toContain("not-for-history");
    expect(JSON.stringify(saved)).not.toContain(".png.evidence");
    const image = await ask(`${page.origin}/agents/picture?id=${id}&picture=${picture.id}`);
    expect(image.status).toBe(200);
    expect(Buffer.from(await image.arrayBuffer())).toEqual(Buffer.from(PIXEL, "base64"));
    expect((await ask(`${page.origin}/agents/picture?id=${id}&picture=${randomUUID()}`)).status).toBe(404);
    const withPath = await ask(`${page.origin}/agents/picture?id=${id}&picture=${picture.id}&path=/fixture/other.png`);
    expect(withPath.status).toBe(200);
    expect(Buffer.from(await withPath.arrayBuffer())).toEqual(Buffer.from(PIXEL, "base64"));
    expect((await ask(`${page.origin}/agents/picture?id=${id}&picture=${picture.id}`, { headers: { origin: "https://elsewhere.example", "sec-fetch-site": "cross-site" } })).status).toBe(403);
    if (!receipt) throw new Error("saved picture receipt missing");
    writeFileSync((await verifyEvidence(receipt)).path, "modified image");
    expect((await ask(`${page.origin}/agents/picture?id=${id}&picture=${picture.id}`)).status).toBe(410);
    await press(page, "pictures_off");
    await call(a.pid, "click", { tab, ref: "third" });
    expect(capture).toHaveBeenCalledTimes(1);
  } finally {
    capture.mockRestore();
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  }
});

test("a refused action picture is an explicit nonsecret gap and never retries or fails the action", async () => {
  const a = agent();
  const tab = await open(a.pid, "https://private-picture.example/");
  const page = pageOf(tab);
  const capture = spyOn(tools, "screenshot").mockRejectedValue(new HarnessError("privacy", "secret page text must not become a reason"));
  try {
    await press(page, "pictures_on");
    const before = s.effects.length;
    expect(await call(a.pid, "click", { tab, ref: "once" })).toMatchObject({ ok: true });
    expect(s.effects.slice(before)).toEqual([{ tab, ref: "once" }]);
    const saved = await (await ask(`${page.origin}/agents/history.json?id=${(await listed(a.pid))!.id}`)).json();
    expect(saved.missions[0].calls.at(-1)).toMatchObject({ outcome: "done", picture: { missing: "privacy guard refused capture" } });
    expect(JSON.stringify(saved)).not.toContain("secret page text");
  } finally {
    capture.mockRestore();
  }
});

// On 10-23 a click refused before any event read as possibly done: it took
// a picture after, and the same click was then blocked until the agent
// looked again.
test("a click the page refused before any event fails with no effect, takes no picture, and may be sent again", async () => {
  const a = agent();
  const tab = await open(a.pid, "https://refused.example/");
  const page = pageOf(tab);
  const capture = spyOn(tools, "screenshot").mockRejectedValue(new HarnessError("privacy", "no picture here"));
  try {
    await press(page, "pictures_on");
    const refused = { code: "stale_view", effect: "none", message: expect.stringContaining("covered by") };
    await expect(call(a.pid, "click", { tab, ref: "covered" })).rejects.toMatchObject(refused);
    await expect(call(a.pid, "click", { tab, ref: "covered" })).rejects.toMatchObject(refused);
    expect(capture).not.toHaveBeenCalled();
  } finally {
    capture.mockRestore();
  }
});

test.each(["drive", "pause", "stop"])("native completion bookkeeping never waits on %s or clears a takeover observation hold", async (action) => {
  const a = agent();
  const tab = await open(a.pid, "https://finishing.example/");
  const page = pageOf(tab);
  const permit = await native(a.pid, { tab });
  expect((await press(page, action)).status).toBe(200);
  let completed = false;
  const finish = call(a.pid, "action_finish", { tab, permit: permit.permit, uncertain: false }).then(() => { completed = true; });
  try {
    await settled();
    expect(completed).toBe(true);
  } finally {
    if (action !== "stop") await press(page, "giveback");
    await finish;
  }
  if (action === "drive") await expect(call(a.pid, "click", { tab, ref: "old" })).rejects.toMatchObject({ code: "stale_view" });
});

test("uncertainty and native permits follow Safari's replacement tab without becoming repeatable", async () => {
  const a = agent();
  const [old, current, next] = [1_001_000, 1_001_001, 1_001_002];
  let sent = 0;
  await expect(observedCall(a.pid, "click", { tab: old, ref: "submit" }, async () => { sent++; throw new HarnessError("timeout", "reply lost"); })).rejects.toMatchObject({ code: "timeout" });
  recordReplaced(old, current);
  await expect(observedCall(a.pid, "click", { tab: current, ref: "submit" }, async () => { sent++; })).rejects.toMatchObject({ code: "effect_unknown" });
  expect(sent).toBe(1);
  await observedCall(a.pid, "snapshot", { tab: current }, async () => fullView);
  const permit = await native(a.pid, { tab: current });
  recordReplaced(current, next);
  await runAs(a.pid, () => finishNativeAction(current, permit.permit, false));
  await expect(observedCall(a.pid, "click", { tab: next, ref: "submit" }, async () => { sent++; })).rejects.toMatchObject({ code: "effect_unknown" });
  await observedCall(a.pid, "snapshot", { tab: next }, async () => fullView);
  await observedCall(a.pid, "click", { tab: old, ref: "submit" }, async () => { sent++; });
  expect(sent).toBe(2);
});

test("native stills are captured only on completion and an uncertain delivery records an honest gap", async () => {
  const a = agent();
  const tab = await open(a.pid, "https://native-picture.example/");
  const page = pageOf(tab);
  const roots = new Set<string>();
  const capture = spyOn(tools, "screenshot").mockImplementation(async (opts) => {
    if (!opts.out) throw new Error("missing private output");
    roots.add(dirname(dirname(opts.out)));
    return saveCapture({ data: PIXEL, source: { url: "https://native-picture.example/", title: "A page", capturedAt: new Date().toISOString(), width: 1, height: 1, viewport: { width: 1, height: 1, devicePixelRatio: 1 }, privacy: { masked: 0 } } }, opts.out);
  });
  try {
    await press(page, "pictures_on");
    const permit = await native(a.pid, { tab });
    expect(capture).not.toHaveBeenCalled();
    await runAs(a.pid, () => finishNativeAction(tab, permit.permit, false));
    expect(capture).toHaveBeenCalledTimes(1);
    const unsure = await native(a.pid, { tab });
    await runAs(a.pid, () => finishNativeAction(tab, unsure.permit, true));
    expect(capture).toHaveBeenCalledTimes(1);
    const saved = await (await ask(`${page.origin}/agents/history.json?id=${(await listed(a.pid))!.id}`)).json();
    expect(saved.missions[0].calls.at(-1)).toMatchObject({ tool: "real_input", outcome: "failed", code: "effect_unknown", picture: { missing: "action result is unknown" } });
    await call(a.pid, "snapshot", { tab });
    const canceled = await native(a.pid, { tab });
    await press(page, "pictures_off");
    await runAs(a.pid, () => finishNativeAction(tab, canceled.permit, false));
    const stopped = await (await ask(`${page.origin}/agents/history.json?id=${(await listed(a.pid))!.id}`)).json();
    expect(stopped.missions[0].calls.at(-1)).toMatchObject({ outcome: "done", picture: { missing: "picture saving stopped" } });
    expect(capture).toHaveBeenCalledTimes(1);
  } finally {
    capture.mockRestore();
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  }
});

test("giveback cannot release a queued click while its takeover is still choosing the affected tab", async () => {
  const a = agent();
  const tab = await open(a.pid, "https://taking.example/");
  const page = pageOf(tab);
  const entered = Promise.withResolvers<void>();
  const listing = Promise.withResolvers<Tab[]>();
  const original = bridge.request.bind(bridge);
  let blocked = false;
  const request = spyOn(bridge, "request").mockImplementation(async (...args) => {
    if (args[0] === "tabs.list" && !blocked) { blocked = true; entered.resolve(); return listing.promise; }
    return original(...args);
  });
  const taking = press(page, "drive");
  try {
    await entered.promise;
    const giving = press(page, "giveback");
    const before = s.effects.length;
    const queued = call(a.pid, "click", { tab, ref: "old" }).then(() => "acted", (e: unknown) => failureOf(e).code);
    await settled();
    expect(s.effects).toHaveLength(before);
    listing.resolve([...s.tabs.values()]);
    expect((await taking).status).toBe(200);
    expect((await giving).status).toBe(200);
    expect(await queued).toBe("stale_view");
  } finally {
    listing.resolve([...s.tabs.values()]);
    await taking;
    request.mockRestore();
  }
});

test("a dispatched cookies mutation with an unknown result cannot repeat, while a cookies read remains usable", async () => {
  const a = agent();
  const tab = await open(a.pid, "https://cookies.example/");
  const args = { tab, do: "set", cookies: [{ name: "fixture-cookie", value: "fixture-value" }] };
  let sent = 0;
  const mutate = () => observedCall(a.pid, "cookies", args, async () => { sent++; throw new Error("reply lost after mutation"); });
  await expect(mutate()).rejects.toThrow("reply lost after mutation");
  await expect(mutate()).rejects.toMatchObject({ code: "effect_unknown" });
  expect(sent).toBe(1);
  expect(await observedCall(a.pid, "cookies", { tab }, async () => [])).toEqual([]);
  await call(a.pid, "snapshot", { tab });
  await expect(mutate()).rejects.toThrow("reply lost after mutation");
  expect(sent).toBe(2);
});


test("an old snapshot finishing after tab replacement cannot clear the replacement's observation hold", async () => {
  const a = agent();
  const [old, current] = [1_003_000, 1_003_001];
  let sent = 0;
  await expect(observedCall(a.pid, "click", { tab: old, ref: "submit" }, async () => { sent++; throw new HarnessError("timeout", "reply lost"); })).rejects.toMatchObject({ code: "timeout" });
  const entered = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<typeof fullView>();
  const reading = observedCall(a.pid, "snapshot", { tab: old }, async () => { entered.resolve(); return answer.promise; });
  try {
    await entered.promise;
    recordReplaced(old, current);
    answer.resolve(fullView);
    await reading;
    await expect(observedCall(a.pid, "click", { tab: current, ref: "submit" }, async () => { sent++; })).rejects.toMatchObject({ code: "effect_unknown" });
    expect(sent).toBe(1);
    await observedCall(a.pid, "snapshot", { tab: current }, async () => fullView);
    await observedCall(a.pid, "click", { tab: old, ref: "submit" }, async () => { sent++; });
    expect(sent).toBe(2);
  } finally {
    answer.resolve(fullView);
    await reading;
  }
});

test("a nested mission call resolves its owner inside runAs instead of borrowing the outer mission", async () => {
  const [a, b] = [agent(), agent()];
  const tab = await open(b.pid, "https://nested-owner.example/");
  await press(pageOf(tab), "drive");
  await press(pageOf(tab), "giveback");
  let sent = 0;
  const nested = () => observedCall(a.pid, "run", {}, async () => runAs(b.pid, () => missionCall("click", { tab, ref: "submit" }, async () => { sent++; return { ok: true }; })));
  await expect(nested()).rejects.toMatchObject({ code: "stale_view" });
  expect(sent).toBe(0);
  await call(b.pid, "snapshot", { tab });
  await expect(nested()).resolves.toMatchObject({ ok: true });
  expect(sent).toBe(1);
});

test("giveback protects a task tab whose already-running open finishes during takeover", async () => {
  const a = agent();
  const tab = await open(a.pid, "https://takeover.example/first");
  const page = pageOf(tab);
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const request = bridge.request.bind(bridge);
  const relay = spyOn(bridge, "request").mockImplementation(async (...args) => {
    if (args[0] === "tabs.open" && args[1]?.[0] === "https://takeover.example/late") {
      entered.resolve();
      await finish.promise;
    }
    return request(...args);
  });
  const opening = open(a.pid, "https://takeover.example/late");
  try {
    await entered.promise;
    await press(page, "drive");
    finish.resolve();
    const late = await opening;
    await press(page, "giveback");
    await expect(call(a.pid, "click", { tab: late, ref: "submit" })).rejects.toMatchObject({ code: "stale_view" });
    await call(a.pid, "snapshot", { tab: late });
    await call(a.pid, "click", { tab: late, ref: "submit" });
    expect(s.effects.at(-1)).toEqual({ tab: late, ref: "submit" });
  } finally {
    finish.resolve();
    relay.mockRestore();
    await press(page, "giveback");
    await opening;
  }
});

test("the tab limit keeps a tab a paused call of its agent names", async () => {
  const a = agent();
  const opened: number[] = [];
  for (const n of [1, 2, 3, 4]) opened.push(await open(a.pid, `https://cap.example/${n}`));
  const [oldest] = opened;
  const page = pageOf(oldest);
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const request = bridge.request.bind(bridge);
  const relay = spyOn(bridge, "request").mockImplementation(async (...args) => {
    if (args[0] === "tabs.open" && args[1]?.[0] === "https://cap.example/5") {
      entered.resolve();
      await finish.promise;
    }
    return request(...args);
  });
  const opening = open(a.pid, "https://cap.example/5");
  try {
    await entered.promise;
    await press(page, "pause");
    const reading = call(a.pid, "snapshot", { tab: oldest });
    finish.resolve();
    await opening;
    await press(page, "resume");
    expect(await reading).not.toHaveProperty("replaced");
    expect(s.tabs.has(oldest)).toBe(true);
  } finally {
    finish.resolve();
    relay.mockRestore();
    await press(page, "resume");
    await opening;
  }
});

test("a call naming a tab as its agent's turn ends still lets the turn close it, and reads it reopened", async () => {
  const a = agent();
  const tab = await open(a.pid, "https://turn-race.example/");
  const ending = endTurn(a.pid);
  const reading = call(a.pid, "snapshot", { tab });
  expect(await ending).toMatchObject({ closed: 1, retained: 0 });
  expect(s.tabs.has(tab)).toBe(false);
  expect(await reading).toMatchObject({ replaced: { from: tab } });
});

async function resourceTab(owner: number, url: string): Promise<number> {
  const tab = await runAs(owner, () => callTool("open", { url, background: true })) as { id: number };
  fixtureTabs.add(tab.id);
  return tab.id;
}

async function registeredWindow(tab: number, route: typeof missionRoute = missionRoute): Promise<NonNullable<Overview["windows"]>[number]> {
  const id = pageOf(tab).searchParams.get("id");
  const overview = await (await ask("http://127.0.0.1:37334/agents.json", undefined, route)).json() as Overview;
  const window = overview.windows?.find((window) => window.id === id);
  if (!window) throw new Error(`no registered window for tab ${tab}`);
  return window;
}

async function closeRegisteredWindow(window: { id: string; closeSecret: string }, change: { origin?: string; site?: string } = {}, route: typeof missionRoute = missionRoute): Promise<Response> {
  return ask("http://127.0.0.1:37334/agents/windows/close", {
    method: "POST",
    headers: { "content-type": "application/json", origin: change.origin ?? "http://127.0.0.1:37334", "sec-fetch-site": change.site ?? "same-origin" },
    body: JSON.stringify({ id: window.id, secret: window.closeSecret }),
  }, route);
}

test("registered windows remain listed with their page titles and redacted addresses when their agent has no mission record", async () => {
  const a = agent();
  const tab = await resourceTab(a.pid, "https://payment.example/confirmation?token=not-for-the-list#receipt");
  s.tabs.get(tab)!.title = "Asylum payment";
  const page = pageOf(tab);
  const window = await registeredWindow(tab);
  expect(await listed(a.pid)).toBeUndefined();
  expect(window).toMatchObject({
    id: page.searchParams.get("id"),
    name: page.searchParams.get("name"),
    owner: a.pid,
    ended: false,
    tabs: [{ id: tab, title: "Asylum payment", url: "https://payment.example/confirmation?…" }],
  });
  expect(window.tabs).toHaveLength(1);
  expect(JSON.stringify(window)).not.toContain("not-for-the-list");
  const state = await (await ask(`${page.origin}/space/state?id=${page.searchParams.get("id")}`)).json();
  expect(state).toMatchObject({ agent: null, ended: false });
  const control = await press(page, "stop");
  expect(control.status).toBe(409);
  expect(await control.json()).toMatchObject({ error: "No live task record. Wait for the agent's next call." });
  expect(s.tabs.has(tab)).toBe(true);
});

test("a mission restart keeps registered windows visible but refuses an earlier page's close token", async () => {
  const a = agent();
  const tab = await open(a.pid, "https://restart.example/");
  const before = await registeredWindow(tab);
  // This tests a module restart: a static import shares the old agents and
  // secret. Keep the shared fake's front listener while loading a fresh one.
  const listener = spyOn(front, "onRaised").mockImplementation(() => {});
  let route: typeof missionRoute;
  try {
    route = (await import(`./mission.ts?windows-restart-${randomUUID()}`)).missionRoute;
  } finally {
    listener.mockRestore();
  }
  const overview = await (await ask("http://127.0.0.1:37334/agents.json", undefined, route)).json() as Overview;
  expect(overview.agents.find((agent) => agent.owner === a.pid)).toBeUndefined();
  expect(overview.windows?.find((window) => window.id === before.id)).toMatchObject({
    id: before.id, name: before.name, owner: a.pid, tabs: [{ id: tab, url: "https://restart.example/" }],
  });
  expect((await closeRegisteredWindow(before, {}, route)).status).toBe(403);
  expect(s.tabs.has(tab)).toBe(true);
  const page = pageOf(tab);
  const state = await (await ask(`${page.origin}/space/state?id=${before.id}`, undefined, route)).json();
  expect(state).toMatchObject({ agent: null, ended: false });
  const control = await ask(`${page.origin}/space/control`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: page.origin },
    body: JSON.stringify({ id: before.id, secret: "the earlier daemon's secret", action: "stop" }),
  }, route);
  expect(control.status).toBe(409);
  expect(await control.json()).toMatchObject({ error: "No live task record. Wait for the agent's next call." });
});

test("an authorized close removes only the selected registered window and its kept pages without needing an agent record", async () => {
  const [a, b] = [agent(), agent()];
  const tab = await resourceTab(a.pid, "https://kept-window.example/");
  await runAs(a.pid, () => callTool("keep", { tab }));
  const other = await open(b.pid, "https://other-window.example/");
  const window = await registeredWindow(tab);
  expect(await listed(a.pid)).toBeUndefined();
  const response = await closeRegisteredWindow(window);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: true, closed: 1, remaining: 0 });
  expect([...s.tabs.values()].filter((tab) => tab.windowId === window.window)).toEqual([]);
  expect(s.tabs.has(other)).toBe(true);
  expect(s.tabs.get(1)?.title).toBe("His page");
  const overview = await (await ask("http://127.0.0.1:37334/agents.json")).json() as Overview;
  expect(overview.windows?.find((remaining) => remaining.id === window.id)).toBeUndefined();
});

test.each(["guess", "another window", "another origin", "cross-site"] as const)("closing a registered window with %s authority is refused without changing any tabs", async (authority) => {
  const [a, b] = [agent(), agent()];
  const tab = await resourceTab(a.pid, "https://protected-window.example/");
  const other = await resourceTab(b.pid, "https://different-window.example/");
  const window = await registeredWindow(tab);
  const elsewhere = await registeredWindow(other);
  const before = [...s.tabs.values()];
  const secret = authority === "guess" ? "a-guess" : authority === "another window" ? elsewhere.closeSecret : window.closeSecret;
  const response = await closeRegisteredWindow({ id: window.id, closeSecret: secret }, {
    ...(authority === "another origin" ? { origin: "https://evil.example" } : {}),
    ...(authority === "cross-site" ? { site: "cross-site" } : {}),
  });
  expect(response.status).toBe(403);
  expect([...s.tabs.values()]).toEqual(before);
});

test("a window page without a registration cannot authorize closing a user's window", async () => {
  const id = randomUUID();
  const marker = 1_004_000;
  s.tabs.set(marker, { id: marker, title: "Copied page", url: `http://127.0.0.1:${front.httpPort()}/space?id=${id}&name=copied&size=1100x800`, windowId: USER_WINDOW, active: false });
  try {
    const before = [...s.tabs.values()];
    const response = await closeRegisteredWindow({ id, closeSecret: "a-guess" });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ ok: false, error: "this window is no longer registered; reload the agents page" });
    expect([...s.tabs.values()]).toEqual(before);
  } finally {
    s.tabs.delete(marker);
  }
});

test("failed Safari listings leave task controls usable and mark only windows unavailable", async () => {
  const a = agent();
  const tab = await open(a.pid, "https://busy-safari.example/");
  const page = pageOf(tab);
  const list = s.ops["tabs.list"];
  s.ops["tabs.list"] = () => { throw new Error("Safari did not answer its tab listing"); };
  try {
    const response = await ask("http://127.0.0.1:37334/agents.json");
    expect(response.status).toBe(200);
    const overview = await response.json() as Overview;
    expect(overview.windows).toBeNull();
    expect(overview.agents.find(agent => agent.owner === a.pid)?.status).toBe("working");
    expect((await press(page, "pause")).status).toBe(200);
    const paused = await (await ask("http://127.0.0.1:37334/agents.json")).json() as Overview;
    expect(paused.agents.find(agent => agent.owner === a.pid)?.status).toBe("paused");
  } finally {
    s.ops["tabs.list"] = list;
  }
});

test("inspect-only task controls block input and session requests without restricting another task's reads or actions", async () => {
  const [a, b] = [agent(), agent()];
  const tab = await open(a.pid, "https://inspect.example/");
  const other = await open(b.pid, "https://ordinary.example/");
  const page = pageOf(tab);
  expect((await press(page, "inspect_on")).status).toBe(200);
  expect(await call(a.pid, "snapshot", { tab })).toMatchObject(fullView);
  const before = s.effects.length;
  for (const [tool, args] of [
    ["open", { url: "https://inspect.example/remove" }],
    ["goto", { tab, url: "https://inspect.example/remove" }],
    ["history", { tab, do: "reload" }],
    ["map", { urls: ["https://inspect.example/remove"], what: "extract" }],
    ["shots", { urls: ["https://inspect.example/remove"] }],
    ["extract", { tab, expand: true }],
    ["extract", { tab, scroll: true }],
    ["harvest", { tab }],
    ["click", { tab, ref: "submit" }],
    ["type", { tab, ref: "field", text: "new value" }],
    ["eval", { tab, expression: "document.querySelector('button').click()" }],
    ["fetch", { tab, url: "https://inspect.example/remove", method: "GET" }],
    ["fetch", { tab, url: "https://inspect.example/update", method: "POST", body: "{}" }],
    ["cookies", { tab, do: "clear" }],
    ["download", { tab, url: "https://inspect.example/file" }],
    ["map", { urls: ["https://inspect.example/"], what: "eval", expression: "document.querySelector('button').click()" }],
  ] as const) await expect(call(a.pid, tool, args)).rejects.toMatchObject({ code: "blocked", effect: "none" });
  await expect(native(a.pid, { tab })).rejects.toMatchObject({ code: "blocked", effect: "none" });
  expect(s.effects.length).toBe(before);
  await call(b.pid, "click", { tab: other, ref: "allowed" });
  expect(s.effects.slice(before)).toEqual([{ tab: other, ref: "allowed" }]);
  expect((await press(page, "inspect_off")).status).toBe(200);
  await call(a.pid, "click", { tab, ref: "allowed-again" });
  expect(s.effects.at(-1)).toEqual({ tab, ref: "allowed-again" });
});

test.each([
  ["shot", {}],
  ["shot", { fullPage: true, tiles: true }],
  ["shot", { annotate: true }],
  ["wait", { front: true, ms: 25 }],
  ["net", { pages: 2 }],
  ["net", { continue: "old-feed-page" }],
  ["net", { do: "start" }],
  ["console", { do: "start" }],
] as const)("inspect-only blocks %s with options that can select, scroll, or instrument the page (%j)", async (tool, args) => {
  const a = agent();
  const tab = await open(a.pid, "https://inspect-control.example/");
  expect((await press(pageOf(tab), "inspect_on")).status).toBe(200);
  await expect(call(a.pid, tool, { tab, ...args })).rejects.toMatchObject({ code: "blocked", effect: "none" });
  expect(await call(a.pid, "extract", { tab })).toHaveProperty("text", "Continue to the next page");
});

test("inspect-only is checked again at nested batch boundaries and cannot be disabled by page arguments", async () => {
  const a = agent();
  const tab = await open(a.pid, "https://inspect-batch.example/");
  await press(pageOf(tab), "inspect_on");
  const before = s.effects.length;
  const result = await call(a.pid, "run", { steps: [
    { tool: "snapshot", args: { tab } },
    { tool: "click", args: { tab, ref: "blocked" } },
    { tool: "click", args: { tab, ref: "not-run" } },
  ] });
  expect(result).toMatchObject({ steps: [{ value: fullView }, { failure: { code: "blocked", effect: "none" } }], notRun: 1 });
  await expect(call(a.pid, "click", { tab, ref: "blocked", inspectionOnly: false })).rejects.toMatchObject({ code: "blocked" });
  expect(s.effects.length).toBe(before);
});

test("inspect-only can read dropdown options but cannot select one", async () => {
  const a = agent();
  const tab = await open(a.pid, "https://inspect-dropdown.example/");
  await press(pageOf(tab), "inspect_on");
  expect(await call(a.pid, "select", { tab, ref: "#choices" })).toMatchObject({ options: ["Blue", "Green"] });
  await expect(call(a.pid, "select", { tab, ref: "#choices", option: "Green" })).rejects.toMatchObject({ code: "blocked", effect: "none" });
});

test.each([true, false])("closed-tab recovery respects inspect-only=%s without losing ordinary recovery", async (restricted) => {
  const a = agent();
  const url = `https://inspect-recovery.example/${restricted}`;
  const tab = await open(a.pid, url);
  if (restricted) await press(pageOf(tab), "inspect_on");
  await endTurn(a.pid);
  expect(s.tabs.has(tab)).toBe(false);
  const before = [...s.tabs.values()];
  if (restricted) {
    await expect(call(a.pid, "extract", { tab })).rejects.toMatchObject({ code: "blocked", effect: "none" });
    expect([...s.tabs.values()]).toEqual(before);
  } else {
    expect(await call(a.pid, "extract", { tab })).toMatchObject({ text: "Continue to the next page", note: expect.stringContaining("open again") });
    expect([...s.tabs.values()].filter((page) => page.url === url)).toHaveLength(1);
  }
});

test.each([true, false])("unresponsive-page recovery respects inspect-only=%s without losing ordinary recovery", async (restricted) => {
  const a = agent();
  const tab = await open(a.pid, `https://inspect-reload.example/${restricted}`);
  if (restricted) await press(pageOf(tab), "inspect_on");
  const relay = s.ops.relay;
  const navigate = s.ops["tabs.navigate"];
  let reads = 0;
  let navigations = 0;
  s.ops.relay = (args) => {
    if (args[0] === tab && args[1] === "extract" && reads++ === 0) throw new Error("the page did not answer; reload it with goto and retry");
    return relay!(args);
  };
  s.ops["tabs.navigate"] = ([id]) => {
    navigations++;
    return s.tabs.get(Number(id));
  };
  try {
    if (restricted) {
      await expect(call(a.pid, "extract", { tab })).rejects.toMatchObject({ code: "blocked", effect: "none" });
      expect(navigations).toBe(0);
      expect(reads).toBe(1);
    } else {
      expect(await call(a.pid, "extract", { tab })).toMatchObject({ text: "Continue to the next page", note: expect.stringContaining("loaded again") });
      expect(navigations).toBe(1);
      expect(reads).toBe(2);
    }
  } finally {
    s.ops.relay = relay!;
    if (navigate) s.ops["tabs.navigate"] = navigate;
    else delete s.ops["tabs.navigate"];
  }
});

// A gather clicks and scrolls its page for up to 25 s (content.js gather):
// the user's pause, Take over, inspect-only and stop end it there.
test.each(["pause", "drive", "inspect_on", "stop"])("%s ends a gather running in the task's tab", async (action) => {
  const a = agent();
  const tab = await open(a.pid, `https://gathering.example/${action}`);
  const relay = s.ops.relay;
  const reached = Promise.withResolvers<void>();
  const stopped = Promise.withResolvers<void>();
  const stops: unknown[] = [];
  s.ops.relay = (args) => {
    if (args[1] === "gatherStop") {
      stops.push(args[0]);
      stopped.resolve();
      return { ok: true };
    }
    if (args[0] !== tab || args[1] !== "extract") return relay!(args);
    reached.resolve();
    return stopped.promise.then(() => ({ url: "https://gathering.example/", title: "Thread", text: "Comment 1", truncated: false, harvested: "expanded 1 time, stopped by the user" }));
  };
  try {
    const reading = call(a.pid, "extract", { tab, expand: true }).catch(() => {});
    await reached.promise;
    expect((await press(pageOf(tab), action)).status).toBe(200);
    await reading;
    expect(stops).toEqual([tab]);
  } finally {
    s.ops.relay = relay!;
  }
});

test("native completion reads can settle during a user hold but cannot authorize another action", async () => {
  const a = agent();
  const tab = await open(a.pid, "https://native-completion.example/");
  const page = pageOf(tab);
  const permit = await native(a.pid, { tab });
  await press(page, "pause");
  try {
    expect(await observedCall(a.pid, "input_state", { tab, focus: false, after: 0, ms: 0 }, async () => ({ marks: 1 }))).toEqual({ marks: 1 });
    await watched(a.pid, "action_finish", { tab, permit: permit.permit }, () => runAs(a.pid, () => finishNativeAction(tab, permit.permit, false)));
    let ran = false;
    const held = observedCall(a.pid, "input_state", { tab, focus: false, after: 1, ms: 0 }, async () => { ran = true; return { marks: 1 }; });
    await settled();
    expect(ran).toBe(false);
    await press(page, "resume");
    await held;
    await call(a.pid, "click", { tab, ref: "after-resume" });
    expect(s.effects.at(-1)).toEqual({ tab, ref: "after-resume" });
  } finally { await press(page, "resume"); }
});

async function recentPage(tab: number): Promise<Overview["recentTabs"][number]> {
  const overview = await (await ask("http://127.0.0.1:37334/agents.json")).json() as Overview;
  const page = overview.recentTabs.find((page) => page.tab === tab);
  if (!page) throw new Error(`no recently closed page for tab ${tab}`);
  return page;
}

async function reopenPage(page: { tab: number; reopenSecret: string }, change: { origin?: string; site?: string; host?: string; contentType?: string; fields?: Record<string, unknown> } = {}): Promise<Response> {
  const url = new URL("http://127.0.0.1:37334/agents/tabs/reopen");
  if (change.host) url.hostname = change.host;
  return ask(url.href, {
    method: "POST",
    headers: { "content-type": change.contentType ?? "application/json", origin: change.origin ?? url.origin, "sec-fetch-site": change.site ?? "same-origin" },
    body: JSON.stringify({ tab: page.tab, secret: page.reopenSecret, ...change.fields }),
  });
}

test("the agents route lists only safe recently closed pages, newest first, for five minutes", async () => {
  const [a, b] = [agent(), agent()];
  const first = await open(a.pid, "https://recovery.example/first");
  const privateTab = await open(a.pid, "https://recovery.example/private?token=not-for-recovery#form");
  const latest = await open(b.pid, "https://recovery.example/latest");
  s.tabs.get(first)!.title = "First page";
  s.tabs.get(latest)!.title = "<img src=x onerror=alert(1)>";
  const now = Date.now();
  const clock = spyOn(Date, "now").mockReturnValue(now);
  try {
    await endTurn(a.pid);
    clock.mockReturnValue(now + 1);
    await endTurn(b.pid);
    const response = await ask("http://127.0.0.1:37334/agents.json");
    expect(response.headers.get("cache-control")).toBe("no-store");
    const overview = await response.json() as Overview;
    const entries = overview.recentTabs.filter((page) => [first, privateTab, latest].includes(page.tab));
    expect(entries).toEqual([
      { tab: latest, title: "<img src=x onerror=alert(1)>", url: "https://recovery.example/latest", closedAt: now + 1, expiresAt: now + 300_001, reopenSecret: expect.any(String) },
      { tab: first, title: "First page", url: "https://recovery.example/first", closedAt: now, expiresAt: now + 300_000, reopenSecret: expect.any(String) },
    ]);
    expect(entries[0].reopenSecret).not.toBe(entries[1].reopenSecret);
    expect(JSON.stringify(overview.recentTabs)).not.toContain("not-for-recovery");
    const page = await (await ask("http://127.0.0.1:37334/agents")).text();
    const windows = page.indexOf('<ul id="windows"');
    const recent = page.indexOf('<ul id="recent-tabs"');
    const agents = page.indexOf('<ul id="agents"');
    expect(windows).toBeGreaterThan(-1);
    expect(recent).toBeGreaterThan(windows);
    expect(agents).toBeGreaterThan(recent);
    expect(page).not.toContain("<img src=x onerror=alert(1)>");
    expect(s.tabs.has(first)).toBe(false);
    expect(s.tabs.has(privateTab)).toBe(false);
    expect(s.tabs.has(latest)).toBe(false);
  } finally {
    clock.mockRestore();
  }
});

test("reopening a signed recent page opens an active user tab without reviving its task", async () => {
  const a = agent();
  const old = await open(a.pid, "https://recovery.example/reopen");
  await endTurn(a.pid);
  const page = await recentPage(old);
  const response = await reopenPage(page);
  expect(response.status).toBe(200);
  const out = await response.json() as { ok: boolean; tab: number; shown?: boolean };
  expect(out).toMatchObject({ ok: true, shown: true });
  fixtureTabs.add(out.tab);
  expect(out.tab).not.toBe(old);
  expect(s.tabs.get(out.tab)).toMatchObject({ url: "https://recovery.example/reopen", active: true });
  expect(s.presentations.has(out.tab)).toBe(true);
  expect(tools.tabsOwnedBy(a.pid)).not.toContain(out.tab);
  const overview = await (await ask("http://127.0.0.1:37334/agents.json")).json() as Overview;
  expect(overview.recentTabs.find((entry) => entry.tab === old)).toBeUndefined();
  expect(overview.windows?.some((window) => window.tabs.some((tab) => tab.id === out.tab))).toBe(false);
  await endTurn(a.pid);
  expect(s.tabs.has(out.tab)).toBe(true);
  expect((await reopenPage(page)).status).toBe(404);
});

test("keeping a page leaves it offscreen until the owner's dashboard explicitly shows it", async () => {
  const a = agent();
  const tab = await open(a.pid, "https://kept.example/?private=fixture#part");
  const page = pageOf(tab);
  await call(a.pid, "keep", { tab });
  expect(s.presentations.has(tab)).toBe(false);
  expect(tools.tabsOwnedBy(a.pid)).not.toContain(tab);
  await endTurn(a.pid);
  expect(s.tabs.has(tab)).toBe(true);
  expect(s.presentations.has(tab)).toBe(false);

  const inventory = await (await ask(`${page.origin}/agents.json`)).json() as Overview;
  const kept = inventory.keptTabs.find((entry) => entry.tab === tab);
  expect(kept).toBeDefined();
  expect(JSON.stringify(kept)).not.toContain("private=fixture");
  const show = (secret: string, origin = page.origin) => ask(`${page.origin}/agents/tabs/show`, {
    method: "POST", headers: { "content-type": "application/json", origin },
    body: JSON.stringify({ tab, secret }),
  });
  expect((await show("not-the-secret")).status).toBe(403);
  expect((await show(kept!.showSecret, "https://outside.example")).status).toBe(403);
  expect(s.presentations.has(tab)).toBe(false);
  expect(await (await show(kept!.showSecret)).json()).toEqual({ ok: true, shown: true });
  expect(s.presentations.has(tab)).toBe(true);
});

test.each([
  { authority: "a guessed secret", expected: 403 },
  { authority: "another page's secret", expected: 403 },
  { authority: "an altered signed expiry", expected: 403 },
  { authority: "another origin", expected: 403 },
  { authority: "cross-site", expected: 403 },
  { authority: "a rebound host", expected: 403 },
  { authority: "non-JSON", expected: 400 },
  { authority: "an arbitrary URL", expected: 400 },
  { authority: "an unknown tab", expected: 404 },
])("reopening with $authority is refused without opening any tab", async ({ authority, expected }) => {
  const a = agent();
  const first = await open(a.pid, "https://recovery.example/protected");
  const second = await open(a.pid, "https://recovery.example/elsewhere");
  await endTurn(a.pid);
  const page = await recentPage(first);
  const other = await recentPage(second);
  const before = [...s.tabs.values()];
  const secret = page.reopenSecret.split(".");
  secret[1] = String(page.expiresAt + 1);
  const response = await reopenPage({
    tab: authority === "an unknown tab" ? 9_999_999 : page.tab,
    reopenSecret: authority === "a guessed secret" ? "a-guess" : authority === "another page's secret" ? other.reopenSecret : authority === "an altered signed expiry" ? secret.join(".") : page.reopenSecret,
  }, {
    ...(authority === "another origin" ? { origin: "https://evil.example" } : {}),
    ...(authority === "cross-site" ? { site: "cross-site" } : {}),
    ...(authority === "a rebound host" ? { host: "rebound.example" } : {}),
    ...(authority === "non-JSON" ? { contentType: "text/plain" } : {}),
    ...(authority === "an arbitrary URL" ? { fields: { url: "https://evil.example/" } } : {}),
  });
  expect(response.status).toBe(expected);
  expect([...s.tabs.values()]).toEqual(before);
});

test("a signed recovery entry disappears and cannot reopen at its exact expiry", async () => {
  const a = agent();
  const tab = await open(a.pid, "https://recovery.example/expiry");
  await endTurn(a.pid);
  const page = await recentPage(tab);
  const clock = spyOn(Date, "now").mockReturnValue(page.expiresAt - 1);
  try {
    expect((await recentPage(tab)).tab).toBe(tab);
    clock.mockReturnValue(page.expiresAt);
    const before = [...s.tabs.values()];
    const response = await reopenPage(page);
    expect(response.status).toBe(410);
    expect(await response.json()).toEqual({ ok: false, error: "This page's five-minute recovery period has ended." });
    const overview = await (await ask("http://127.0.0.1:37334/agents.json")).json() as Overview;
    expect(overview.recentTabs.find((entry) => entry.tab === tab)).toBeUndefined();
    expect([...s.tabs.values()]).toEqual(before);
  } finally {
    clock.mockRestore();
  }
});

test("a live owner keeps its window controls after the first call following a mission history restart", async () => {
  const a = agent();
  const tab = await open(a.pid, "https://restart-first-call.example/");
  const page = pageOf(tab);
  const id = page.searchParams.get("id")!;
  const directory = mkdtempSync("/private/var/tmp/safari-mission-restart-");
  const path = `${directory}/history.json`;
  const now = Date.now();
  writeFileSync(path, JSON.stringify({ version: 1, missions: [{ id: randomUUID(), owner: a.pid, since: now, active: now, status: "working", spaces: [id], calls: [] }] }));
  const listener = spyOn(front, "onRaised").mockImplementation(() => {});
  let restarted: typeof Mission;
  try {
    // A static import would keep the previous daemon's mission map.
    restarted = await import(`./mission.ts?first-call-restart-${randomUUID()}`);
  } finally {
    listener.mockRestore();
  }
  try {
    restarted.openMissionHistory(path);
    await restarted.watched(a.pid, "info", { tab }, () => runAs(a.pid, () => callTool("info", { tab })));
    const state = await (await ask(`${page.origin}/space/state?id=${id}`, undefined, restarted.missionRoute)).json();
    expect(state.agent).toMatchObject({ owner: a.pid, status: "working" });
    expect(state.ended).not.toBe(true);
    const response = await ask(`${page.origin}/space/control`, {
      method: "POST", headers: { "content-type": "application/json", origin: page.origin },
      body: JSON.stringify({ id, secret: state.agent.controlSecret, action: "pause" }),
    }, restarted.missionRoute);
    expect(response.status).toBe(200);
    const paused = await (await ask(`${page.origin}/space/state?id=${id}`, undefined, restarted.missionRoute)).json();
    expect(paused.agent.status).toBe("paused");
  } finally {
    a.kill();
    await a.exited;
    const ended = Promise.withResolvers<void>();
    watchOwner(a.pid, ended.resolve);
    await ended.promise;
    await restarted.flushMissionHistory();
    rmSync(directory, { recursive: true, force: true });
  }
});
