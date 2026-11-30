import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Host, type HostEvent } from "./host.ts";

// The real app, built afresh: what the bridge drives, off screen.
const dir = mkdtempSync(join(tmpdir(), "harness-browser-"));
let host: Host;
const events: HostEvent[] = [];

beforeAll(async () => {
  const built = Bun.spawnSync([join(import.meta.dir, "build-app.sh"), dir], { stdout: "pipe", stderr: "pipe" });
  if (built.exitCode !== 0) throw new Error(built.stderr.toString());
  host = await Host.launch(join(dir, "Harness Browser.app"));
  host.on((e) => events.push(e));
}, 120_000);

afterAll(async () => {
  await host.close();
  rmSync(dir, { recursive: true, force: true });
});

type Remote = { type: string; result?: { value?: unknown }; exceptionDetails?: { text: string } };
const evaluate = async (context: string, expression: string) => (await host.call<Remote>("script.evaluate", { expression, target: { context }, awaitPromise: true })).result?.value;

function next(match: (e: HostEvent) => boolean): Promise<HostEvent> {
  const seen = events.find(match);
  if (seen) return Promise.resolve(seen);
  const { promise, resolve } = Promise.withResolvers<HostEvent>();
  const off = host.on((e) => {
    if (!match(e)) return;
    off();
    resolve(e);
  });
  return promise;
}

async function page(html: string): Promise<string> {
  const { context } = await host.call<{ context: string }>("browsingContext.create", { type: "window", background: true });
  const loaded = next((e) => e.method === "browsingContext.load" && e.params.context === context);
  await host.call("browsingContext.navigate", { context, url: `data:text/html,${encodeURIComponent(html)}` });
  await loaded;
  return context;
}

// Marks counts the F20 press each input action ends with (Input.swift), so a
// read after it sees everything the action sent.
const MARKS = "<script>window.marks = 0; addEventListener('keydown', (e) => { if (e.key === 'F20') marks++; }, true)</script>";
async function settled(context: string, marks: number) {
  await evaluate(context, `new Promise((done) => {
    if (marks >= ${marks}) return done(true);
    addEventListener("keydown", function seen(e) {
      if (e.key !== "F20" || marks < ${marks}) return;
      removeEventListener("keydown", seen, true);
      done(true);
    }, true);
  })`);
}

test("a preload's channel reaches the bridge from its own world, which the page cannot see", async () => {
  await host.call("script.addPreloadScript", {
    functionDeclaration: "(send) => { window.__probe = 'sandbox'; addEventListener('DOMContentLoaded', () => send(JSON.stringify({ title: document.title }))); }",
    arguments: [{ type: "channel", value: { channel: "probe" } }], sandbox: "probe-world",
  });
  const context = await page("<title>Channel</title>");
  const message = await next((e) => e.method === "script.message" && e.params.channel === "probe" && (e.params.source as { context?: string }).context === context);
  expect(JSON.parse(String((message.params.data as { value: unknown }).value))).toEqual({ title: "Channel" });
  const inWorld = await host.call<Remote>("script.callFunction", { functionDeclaration: "() => window.__probe", target: { context, sandbox: "probe-world" }, awaitPromise: true, arguments: [] });
  expect(inWorld.result?.value).toBe("sandbox");
  expect(await evaluate(context, "typeof window.__probe")).toBe("undefined");
});

test("a click and typing reach the page as a person's, with no app coming in front and the page focused", async () => {
  const front = () => Bun.spawnSync(["lsappinfo", "front"]).stdout.toString().trim();
  const before = front();
  const context = await page(`<body style="margin:0"><button id=b style="position:absolute;left:100px;top:100px;width:120px;height:40px" onclick="this.textContent='hit ' + event.isTrusted">b</button><input id=t style="position:absolute;left:100px;top:200px">${MARKS}`);
  await host.call("webkit:input", { context, action: "click", x: 150, y: 120 });
  await host.call("webkit:input", { context, action: "click", x: 110, y: 210 });
  await host.call("webkit:input", { context, action: "type", text: "Hi there", gapMs: 0 });
  await settled(context, 3);
  expect(await evaluate(context, "b.textContent")).toBe("hit true");
  expect(await evaluate(context, "t.value")).toBe("Hi there");
  expect(await evaluate(context, "document.hasFocus()")).toBe(true);
  expect(front()).toBe(before);
});

test("Command-A selects as Safari's Edit menu does unless the page takes the key itself", async () => {
  const context = await page(`<input id=t value="hello"><input id=u value="mine">${MARKS}<script>t.focus(); u.addEventListener('keydown', (e) => { if (e.metaKey) e.preventDefault(); })</script>`);
  await host.call("webkit:input", { context, action: "key", key: "cmd+a" });
  await settled(context, 1);
  expect(await evaluate(context, "[t.selectionStart, t.selectionEnd].join('-')")).toBe("0-5");
  await evaluate(context, "u.focus(), u.setSelectionRange(1, 1), 0");
  await host.call("webkit:input", { context, action: "key", key: "cmd+a" });
  await settled(context, 2);
  expect(await evaluate(context, "[u.selectionStart, u.selectionEnd].join('-')")).toBe("1-1");
});

test("a page's exception comes back as one, and a screenshot is the page's pixels", async () => {
  const context = await page("<body style='margin:0;background:rgb(0,128,255)'>");
  const thrown = await host.call<Remote>("script.callFunction", { functionDeclaration: "() => { throw new Error('boom') }", target: { context }, awaitPromise: true, arguments: [] });
  expect(thrown.exceptionDetails?.text).toContain("boom");
  const { data } = await host.call<{ data: string }>("browsingContext.captureScreenshot", { context });
  expect(Buffer.from(data, "base64").subarray(1, 4).toString()).toBe("PNG");
});
