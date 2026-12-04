import { afterAll, beforeAll, expect, test } from "bun:test";
import { dlopen } from "bun:ffi";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { Host, type HostEvent } from "./host.ts";
import { createImageBitmap, OffscreenCanvas } from "./raster.ts";

// The real app, built afresh: what the bridge drives, off screen.
const dir = mkdtempSync(join(tmpdir(), "harness-browser-"));
let host: Host;
const events: HostEvent[] = [];

beforeAll(async () => {
  const built = Bun.spawnSync([join(import.meta.dir, "build-app.sh"), dir], { stdout: "pipe", stderr: "pipe" });
  if (built.exitCode !== 0) throw new Error(built.stderr.toString());
  host = await Host.launch(join(dir, "Harness Browser.app"), { ephemeral: true });
  host.on((e) => events.push(e));
}, 120_000);

afterAll(async () => {
  await host?.close();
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

test("concurrent cookie importers receive the same cookie store identity", async () => {
  const [first, second, third] = await Promise.all(Array.from({ length: 3 }, () => host.call<{ namespace: string; store: string }>("webkit:cookieStore")));
  expect(first.namespace).toBe("at.aktan.browser-harness.webkit");
  expect(first.store).toMatch(/^[a-f0-9]{64}$/);
  expect(second).toEqual(first);
  expect(third).toEqual(first);
  await host.call("storage.deleteCookies", {});
  expect(await host.call("webkit:cookieStore")).toEqual(first);
});

test("a registered script runs in two documents with independent arguments", async () => {
  const { script } = await host.call<{ script: string }>("webkit:registerScript", {
    functionDeclaration: "(suffix) => document.title + suffix",
  });
  for (const [title, suffix] of [["First", "!"], ["Second", "?"]] as const) {
    const context = await page(`<title>${title}</title>`);
    try {
      const r = await host.call<Remote>("script.callFunction", {
        script, target: { context }, arguments: [{ type: "string", value: suffix }],
      });
      expect(r.result?.value).toBe(title + suffix);
    } finally {
      await host.call("browsingContext.close", { context });
    }
  }
});

test("script evaluation accepts line comments and returns non-finite numbers", async () => {
  const context = await page("<title>Expressions</title>");
  try {
    expect(await evaluate(context, "42 // trailing comment")).toBe(42);
    expect(await evaluate(context, "0 / 0")).toBe("NaN");
    expect(await evaluate(context, "1 / 0")).toBe("Infinity");
    expect(await evaluate(context, "-1 / 0")).toBe("-Infinity");
  } finally {
    await host.call("browsingContext.close", { context });
  }
});

test("script argument and reply serialization does not depend on the page's JSON implementation", async () => {
  const context = await page("<title>Expressions</title>");
  try {
    await evaluate(context, "(window.JSON = undefined, true)");
    const r = await host.call<Remote>("script.callFunction", {
      functionDeclaration: "(value) => value + '✓'",
      target: { context }, arguments: [{ type: "string", value: "native" }],
    });
    expect(r.result?.value).toBe("native✓");
  } finally {
    await host.call("browsingContext.close", { context });
  }
});

test("a corrupt host reply rejects the pending command and closes the transport", async () => {
  const app = join(dir, "Broken.app");
  const executable = join(app, "Contents/MacOS/Harness Browser");
  mkdirSync(join(app, "Contents/MacOS"), { recursive: true });
  writeFileSync(executable, `#!/bin/sh
printf '%s\\n' '{"type":"event","method":"webkit:ready"}'
IFS= read -r command || exit 1
printf '%s\\n' '{'
`, { mode: 0o700 });
  const broken = await Host.launch(app);
  try {
    await expect(broken.call("browsingContext.getTree")).rejects.toThrow("invalid message");
    await expect(broken.call("browsingContext.getTree")).rejects.toThrow("Harness Browser closed");
  } finally {
    await broken.close();
  }
});

test("opening a local HTML file does not grant access to its siblings", async () => {
  const file = join(dir, "single-file.html");
  writeFileSync(file, '<title>Single file</title><script src="neighbor.js"></script>');
  writeFileSync(join(dir, "neighbor.js"), "window.neighborLoaded = true;");
  const context = await page("<title>Before</title>");
  try {
    const url = pathToFileURL(file).href;
    const loaded = next((e) => e.method === "browsingContext.load" && e.params.context === context && e.params.url === url);
    await host.call("browsingContext.navigate", { context, url, wait: "commit" });
    await loaded;
    expect(await evaluate(context, "document.title")).toBe("Single file");
    expect(await evaluate(context, "typeof window.neighborLoaded")).toBe("undefined");
  } finally {
    await host.call("browsingContext.close", { context });
  }
});

test("opening a missing file or a directory fails without replacing the page", async () => {
  const context = await page("<title>Previous</title>");
  try {
    for (const path of [dir, join(dir, "missing.html")]) {
      await expect(host.call("browsingContext.navigate", { context, url: pathToFileURL(path).href, wait: "commit" })).rejects.toThrow("readable regular file");
    }
    expect(await evaluate(context, "document.title")).toBe("Previous");
  } finally {
    await host.call("browsingContext.close", { context });
  }
});

test("an offscreen tab refuses navigation to an external application", async () => {
  const context = await page("<title>Previous</title>");
  try {
    await expect(host.call("browsingContext.navigate", { context, url: "harness-fixture-app://open", wait: "commit" })).rejects.toThrow("could not open");
    expect(await evaluate(context, "document.title")).toBe("Previous");
  } finally {
    await host.call("browsingContext.close", { context });
  }
});

test("a provisional navigation failure rejects the requested navigation, not the old document", async () => {
  const fixture = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("plain HTTP") });
  try {
    const context = await page("<title>Previous document</title>");
    const url = `https://127.0.0.1:${fixture.port}/`;
    await expect(host.call("browsingContext.navigate", { context, url, wait: "commit" })).rejects.toThrow("could not open");
    expect(await evaluate(context, "document.title")).toBe("Previous document");
  } finally {
    await fixture.stop(true);
  }
});

test("a redirect completes the requested navigation at its destination", async () => {
  const fixture = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req) {
      return new URL(req.url).pathname === "/redirect"
        ? Response.redirect(new URL("/destination", req.url))
        : new Response("<title>Redirect destination</title>", { headers: { "Content-Type": "text/html" } });
    },
  });
  try {
    const context = await page("<title>Previous document</title>");
    const url = `http://127.0.0.1:${fixture.port}`;
    const destination = next((e) => e.method === "browsingContext.load" && e.params.context === context && e.params.url === `${url}/destination`);
    expect(await host.call("browsingContext.navigate", { context, url: `${url}/redirect`, wait: "commit" })).toMatchObject({ url: `${url}/destination` });
    await destination;
    expect(await evaluate(context, "document.title")).toBe("Redirect destination");
  } finally {
    await fixture.stop(true);
  }
});

test("a cancelled navigation cannot complete or fail the replacement navigation", async () => {
  const requested = Promise.withResolvers<void>();
  const respond = Promise.withResolvers<Response>();
  const fixture = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch() {
      requested.resolve();
      return respond.promise;
    },
  });
  try {
    const context = await page("<title>Previous document</title>");
    const older = host.call("browsingContext.navigate", { context, url: `http://127.0.0.1:${fixture.port}/`, wait: "commit" });
    const cancelled = older.catch((error: unknown) => error);
    await requested.promise;
    const url = "data:text/html,%3Ctitle%3EReplacement%3C%2Ftitle%3E";
    const loaded = next((e) => e.method === "browsingContext.load" && e.params.context === context && e.params.url === url);
    expect(await host.call("browsingContext.navigate", { context, url, wait: "commit" })).toMatchObject({ url });
    expect(await cancelled).toEqual(expect.objectContaining({ message: expect.stringContaining("replaced") }));
    await loaded;
    expect(await evaluate(context, "document.title")).toBe("Replacement");
  } finally {
    respond.resolve(new Response("Cancelled fixture"));
    await fixture.stop(true);
  }
});

test("a fragment change completes without replacing the existing document", async () => {
  const fixture = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch: () => new Response("<p id='part'>Fragment</p>", { headers: { "Content-Type": "text/html" } }),
  });
  try {
    const context = await page("<title>Previous document</title>");
    const url = `http://127.0.0.1:${fixture.port}`;
    const loaded = next((e) => e.method === "browsingContext.load" && e.params.context === context && e.params.url === `${url}/`);
    await host.call("browsingContext.navigate", { context, url: `${url}/`, wait: "commit" });
    await loaded;
    await evaluate(context, "window.originalDocument = document");
    expect(await host.call("browsingContext.navigate", { context, url: `${url}#part`, wait: "commit" })).toMatchObject({ url: `${url}/#part`, sameDocument: true });
    expect(await host.call("browsingContext.navigate", { context, url: `${url}#part`, wait: "commit" })).toMatchObject({ url: `${url}/#part`, sameDocument: true });
    expect(await evaluate(context, "window.originalDocument === document")).toBe(true);
  } finally {
    await fixture.stop(true);
  }
});

test("a committed document is available while a subresource is still loading", async () => {
  const requested = Promise.withResolvers<void>();
  const respond = Promise.withResolvers<Response>();
  const fixture = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req) {
      if (new URL(req.url).pathname === "/slow") {
        requested.resolve();
        return respond.promise;
      }
      return new Response("<title>New document</title><img src='/slow'>", { headers: { "Content-Type": "text/html" } });
    },
  });
  try {
    const context = await page("<title>Previous document</title>");
    const url = `http://127.0.0.1:${fixture.port}/`;
    expect(await host.call("browsingContext.navigate", { context, url, wait: "commit" })).toMatchObject({ url });
    await requested.promise;
    expect(await evaluate(context, "document.title")).toBe("New document");
  } finally {
    respond.resolve(new Response(""));
    await fixture.stop(true);
  }
});

test("closing the last tab in a resized window does not reuse its placement or size", async () => {
  const { context } = await host.call<{ context: string }>("browsingContext.create", { type: "window" });
  const { clientWindows } = await host.call<{ clientWindows: { clientWindow: string; active: boolean }[] }>("browser.getClientWindows");
  const closed = clientWindows.find((window) => window.active)!.clientWindow;
  await host.call("webkit:setWindowRect", { clientWindow: closed, width: 901, height: 701 });
  await host.call("browsingContext.close", { context });
  const replacement = await host.call<{ context: string }>("browsingContext.create", { type: "tab" });
  expect(await host.call("webkit:webarea", { context: replacement.context })).not.toMatchObject({ width: 901, height: 701 });
  const windows = await host.call<{ clientWindows: { clientWindow: string }[] }>("browser.getClientWindows");
  expect(windows.clientWindows.map((window) => window.clientWindow)).not.toContain(closed);
});

test("an offscreen WebKit tab runs browser timers and animation frames without a synthetic clock", async () => {
  const context = await page("<title>Offscreen timer</title>");
  try {
    // Use the browser's clock to verify the offscreen WebKit view schedules work itself.
    expect(await evaluate(context, `(() => {
      const timer = Promise.withResolvers();
      const frame = Promise.withResolvers();
      setTimeout(() => timer.resolve("timer"), 0);
      requestAnimationFrame(() => frame.resolve("frame"));
      return Promise.all([timer.promise, frame.promise])
        .then(words => [document.visibilityState, ...words].join(" "));
    })()`)).toBe("visible timer frame");
  } finally {
    await host.call("browsingContext.close", { context });
  }
});

test("a detached frame is removed before the next query and its live sibling stays", async () => {
  const context = await page("<title>Frame owner</title>");
  const make = (name: string) => evaluate(context, `(() => {
    const { promise, resolve } = Promise.withResolvers();
    const iframe = document.createElement("iframe");
    iframe.id = ${JSON.stringify(name)};
    iframe.srcdoc = ${JSON.stringify(`<title>${name}</title>`)};
    iframe.onload = () => resolve(true);
    document.body.appendChild(iframe);
    return promise;
  })()`);
  type Node = { context: string; url: string; children: Node[] };
  const children = async () => (await host.call<{ contexts: Node[] }>("browsingContext.getTree", { root: context })).contexts[0].children;
  await make("kept");
  const [kept] = await children();
  expect(kept.url).toBe("about:srcdoc");
  for (const name of ["first", "second", "third"]) {
    await make(name);
    const gone = (await children()).find((child) => child.context !== kept.context)!.context;
    const detached = next((e) => e.method === "browsingContext.contextDestroyed" && e.params.context === gone && e.params.parent === context);
    await evaluate(context, `document.getElementById(${JSON.stringify(name)}).remove()`);
    await detached;
    const [live, closed, fresh] = await Promise.allSettled([
      evaluate(kept.context, "document.title"),
      evaluate(gone, "document.title"),
      host.call("webkit:refreshFrames", { context }),
    ]);
    expect(live).toEqual({ status: "fulfilled", value: "kept" });
    expect(closed).toMatchObject({ status: "rejected", reason: expect.objectContaining({ message: `no such frame: ${gone}` }) });
    expect(fresh.status).toBe("fulfilled");
    expect((await children()).map((child) => child.context)).toEqual([kept.context]);
    expect(events).toContainEqual({ method: "browsingContext.contextDestroyed", params: { context: gone, parent: context } });
  }
  await host.call("browsingContext.close", { context });
});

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
  const context = await page(`<title>Channel</title><iframe srcdoc="<title>Inline frame</title>"></iframe>`);
  const channel = async (context: string): Promise<unknown> => {
    const { params: { data } } = await next((e) => {
      if (e.method !== "script.message" || e.params.channel !== "probe") return false;
      const { source } = e.params;
      return source !== null && typeof source === "object" && "context" in source && source.context === context;
    });
    if (!data || typeof data !== "object" || !("value" in data) || typeof data.value !== "string") throw new Error("expected a script message containing JSON");
    return JSON.parse(data.value);
  };
  expect(await channel(context)).toEqual({ title: "Channel" });
  const inWorld = await host.call<Remote>("script.callFunction", { functionDeclaration: "() => window.__probe", target: { context, sandbox: "probe-world" }, awaitPromise: true, arguments: [] });
  expect(inWorld.result?.value).toBe("sandbox");
  expect(await evaluate(context, "typeof window.__probe")).toBe("undefined");
  const { contexts: [{ children: [frame] }] } = await host.call<{ contexts: { children: { context: string }[] }[] }>("browsingContext.getTree", { root: context });
  expect(await channel(frame.context)).toEqual({ title: "Inline frame" });
  expect(await evaluate(frame.context, "location.href")).toBe("about:srcdoc");
  expect(await evaluate(frame.context, "typeof window.__probe")).toBe("undefined");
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

test("concurrent input commands are sent in order, including shifted characters", async () => {
  const context = await page(`<input id=t>${MARKS}<script>t.focus()</script>`);
  try {
    await Promise.all([
      host.call("webkit:input", { context, action: "type", text: "A!ñ", gapMs: 0 }),
      host.call("webkit:input", { context, action: "key", key: "shift+b" }),
      host.call("webkit:input", { context, action: "key", key: "shift+2" }),
    ]);
    await settled(context, 3);
    expect(await evaluate(context, "t.value")).toBe("A!ñB@");
  } finally {
    await host.call("browsingContext.close", { context });
  }
});

test("closing a tab rejects both its running input and its queued input", async () => {
  const context = await page(`<button style="position:absolute;left:100px;top:100px;width:120px;height:40px">Button</button>`);
  const running = host.call("webkit:input", { context, action: "click", x: 150, y: 120, holdMs: 10000 });
  const queued = host.call("webkit:input", { context, action: "key", key: "Enter" });
  const results = Promise.allSettled([running, queued]);
  await host.call("browsingContext.close", { context });
  for (const result of await results) {
    expect(result.status).toBe("rejected");
    if (result.status === "rejected") expect(result.reason.message).toBe("the tab closed");
  }
});

test("offscreen input refuses system clipboard shortcuts", async () => {
  const context = await page("<input>");
  try {
    for (const key of ["cmd+c", "cmd+x", "cmd+v"]) {
      await expect(host.call("webkit:input", { context, action: "key", key })).rejects.toThrow("clipboard is available only during a handoff");
    }
  } finally {
    await host.call("browsingContext.close", { context });
  }
});

test("a page's exception comes back as one, and a screenshot is the requested tab's pixels", async () => {
  const context = await page("<body style='margin:0;background:rgb(0,128,255)'>");
  const thrown = await host.call<Remote>("script.callFunction", { functionDeclaration: "() => { throw new Error('boom') }", target: { context }, awaitPromise: true, arguments: [] });
  expect(thrown.exceptionDetails?.text).toContain("boom");
  const other = await page("<body style='margin:0;background:rgb(235,32,21)'>");
  await host.call("browsingContext.activate", { context: other });
  const { data } = await host.call<{ data: string }>("browsingContext.captureScreenshot", { context });
  const bytes = Buffer.from(data, "base64");
  const blob = () => new Blob([new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)]);
  const image = await createImageBitmap(blob());
  const center = (Math.floor(image.height / 2) * image.width + Math.floor(image.width / 2)) * 4;
  expect(image.width).toBeGreaterThan(100);
  expect(image.height).toBeGreaterThan(100);
  expect(Array.from(image.data.subarray(center, center + 4))).toEqual([0, 128, 255, 255]);
  const canvas = new OffscreenCanvas(2, 1);
  const drawing = canvas.getContext("2d");
  drawing.drawImage(image, 40, 50, 2, 1, 0, 0, 2, 1);
  drawing.fillStyle = "#000000";
  drawing.fillRect(0, 0, 1, 1);
  expect(Array.from((await createImageBitmap(await canvas.convertToBlob())).data)).toEqual([0, 0, 0, 255, 0, 128, 255, 255]);
  bytes[29] ^= 0x01;
  await expect(createImageBitmap(blob())).rejects.toThrow("checksum");
});

test("raster masks cover fractional edges and do not color unrelated rows or columns", async () => {
  const canvas = new OffscreenCanvas(3, 2);
  const drawing = canvas.getContext("2d");
  drawing.fillStyle = "#123456";
  drawing.fillRect(-1, 1.5, 2.5, 1);
  drawing.fillRect(-4, 0, 2, 1);
  const pixels = (await createImageBitmap(await canvas.convertToBlob())).data;
  expect(Array.from(pixels)).toEqual([
    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    18, 52, 86, 255, 18, 52, 86, 255, 0, 0, 0, 0,
  ]);
});

test("an expired replacement removes only its owned predecessor and an unrepresentable replacement leaves ownership intact", async () => {
  const common = { domain: ".example.test", path: "/", value: "fixture" };
  const unrepresentable = { ...common, name: "not-representable" };
  const expired = { ...common, name: "expired-before-apply" };
  const initial = [{ cookie: unrepresentable }, { cookie: expired }];
  const { rows } = await host.call<{ rows: Array<{ position: number; signature: string }> }>("webkit:prepareCookies", { set: initial });
  const { set: stored } = await host.call<{ set: Array<{ position: number; digest: string }> }>("webkit:syncCookies", {
    set: initial.map((row, i) => ({ ...row, ...rows[i] })), remove: [],
  });
  expect(stored).toHaveLength(2);
  const set = [
    { cookie: { ...unrepresentable, expirationDate: Number.MAX_VALUE }, previous: stored[0].digest },
    { cookie: { ...expired, expirationDate: 100 }, previous: stored[1].digest },
  ];
  expect(await host.call("webkit:syncCookies", { set, remove: [] })).toEqual({
    set: [{ position: 0, preservePrevious: true }, { position: 1 }], removed: [],
  });
  const { cookies } = await host.call<{ cookies: Array<{ name: string }> }>("storage.getCookies");
  expect(cookies.map(({ name }) => name)).toContain(unrepresentable.name);
  expect(cookies.map(({ name }) => name)).not.toContain(expired.name);
  await host.call("storage.deleteCookies", { filter: { name: unrepresentable.name } });
});

test("a cookie removed after preparation is not recreated by the pending import", async () => {
  const cookie = { name: "prepared-delete", value: "fixture", domain: ".example.test", path: "/" };
  const { rows: [first] } = await host.call<{ rows: Array<{ position: number; signature: string; requiresCurrent: boolean }> }>("webkit:prepareCookies", { set: [{ cookie }] });
  const { set: [stored] } = await host.call<{ set: Array<{ position: number; digest: string }> }>("webkit:syncCookies", { set: [{ cookie, ...first }], remove: [] });
  expect(stored.digest).toMatch(/^[a-f0-9]{64}$/);
  const updated = { ...cookie, value: "new fixture" };
  const { rows: [update] } = await host.call<{ rows: Array<{ position: number; signature: string; requiresCurrent: boolean }> }>("webkit:prepareCookies", { set: [{ cookie: updated, previous: stored.digest }] });
  expect(await host.call("storage.deleteCookies", { filter: { name: cookie.name } })).toEqual({ deleted: 1 });
  expect(await host.call("webkit:syncCookies", { set: [{ cookie: updated, previous: stored.digest, ...update }], remove: [] })).toEqual({ set: [{ position: 0 }], removed: [] });
  const { cookies } = await host.call<{ cookies: Array<{ name: string }> }>("storage.getCookies");
  expect(cookies.map(({ name }) => name)).not.toContain(cookie.name);
});

test("script.callFunction formats thrown Symbols and null-prototype objects without crashing", async () => {
  const context = await page("<p>hi</p>");
  try {
    const sym = await host.call<Remote>("script.callFunction", {
      functionDeclaration: "() => { throw Symbol('boom'); }",
      target: { context },
    });
    expect(sym).toEqual({ type: "exception", exceptionDetails: { text: "boom" } });
    const nulled = await host.call<Remote>("script.callFunction", {
      functionDeclaration: "() => { throw Object.create(null); }",
      target: { context },
    });
    expect(nulled).toEqual({ type: "exception", exceptionDetails: { text: "thrown" } });
    expect(await evaluate(context, "1 + 1")).toBe(2);
  } finally {
    await host.call("browsingContext.close", { context });
  }
});

test("navigating from a fragment URL to its base URL reloads instead of resolving sameDocument", async () => {
  const fixture = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch: () => new Response("<p id='part'>Fragment</p>", { headers: { "Content-Type": "text/html" } }),
  });
  const context = await page("<title>Before</title>");
  try {
    const url = `http://127.0.0.1:${fixture.port}/`;
    await host.call("browsingContext.navigate", { context, url: `${url}#part`, wait: "commit" });
    await evaluate(context, "window.originalDocument = document");
    expect(await host.call("browsingContext.navigate", { context, url, wait: "commit" })).toMatchObject({ url, sameDocument: false });
    expect(await evaluate(context, "window.originalDocument === undefined")).toBe(true);
  } finally {
    await host.call("browsingContext.close", { context });
    await fixture.stop(true);
  }
});

test("javascript: URLs fail cleanly when wait is set and downloadable responses interrupt offscreen navigations", async () => {
  const fixture = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch: () => new Response("PK\x03\x04payload", {
      headers: { "Content-Type": "application/zip", "Content-Disposition": "attachment; filename=\"test.zip\"" },
    }),
  });
  const context = await page("<title>Before</title>");
  try {
    await expect(host.call("browsingContext.navigate", { context, url: "javascript:1", wait: "commit" })).rejects.toThrow("javascript: URLs do not navigate");
    expect(await host.call("browsingContext.navigate", { context, url: `http://127.0.0.1:${fixture.port}/dl`, wait: "commit" })).toEqual({ interrupted: true });
  } finally {
    await host.call("browsingContext.close", { context });
    await fixture.stop(true);
  }
});

test("offscreen tabs present realistic window bounds and native globals without monkey-patching", async () => {
  const context = await page("<title>Fingerprint</title>");
  try {
    const info = JSON.parse(String(await evaluate(context, `JSON.stringify({
      outerWidth: window.outerWidth,
      outerHeight: window.outerHeight,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      screenX: window.screenX,
      screenY: window.screenY,
      webdriver: navigator.webdriver,
      alertFn: Function.prototype.toString.call(window.alert),
      fetchFn: Function.prototype.toString.call(window.fetch),
    })`)));
    expect(info.outerWidth).toBe(info.innerWidth);
    expect(info.outerHeight).toBeGreaterThan(info.innerHeight);
    expect(info.screenX).toBeGreaterThanOrEqual(0);
    expect(info.screenY).toBeGreaterThanOrEqual(0);
    expect(info.webdriver).toBe(false);
    expect(info.alertFn).toContain("[native code]");
    expect(info.fetchFn).toContain("[native code]");
  } finally {
    await host.call("browsingContext.close", { context });
  }
});

test("native WKUIDelegate handles alert, confirm, prompt, print, and beforeunload without blocking offscreen tabs", async () => {
  const context = await page("<title>Dialogs</title>");
  try {
    const firstSeen = next((e) => e.method === "webkit.dialogSeen" && e.params.context === context && (e.params.dialog as { type?: string })?.type === "prompt");
    await evaluate(context, "window.r0 = [alert('native-alert'), confirm('native-confirm'), prompt('native-prompt', 'def')]");
    await firstSeen;
    expect(JSON.parse(String(await evaluate(context, "JSON.stringify(window.r0)")))).toEqual([null, false, null]);

    expect(await host.call("webkit:dialogs", { context, policy: { accept: true, text: "accepted-val" } })).toMatchObject({ answer: "accept" });
    await evaluate(context, "window.r1 = [confirm('native-confirm-2'), prompt('native-prompt-2', 'def')]");
    await evaluate(context, "window.print()");
    expect(JSON.parse(String(await evaluate(context, "JSON.stringify(window.r1)")))).toEqual([true, "accepted-val"]);

    const logged = await host.call<{ dialogs: { type: string; message: string; answer: unknown }[]; answer: string }>("webkit:dialogs", { context });
    expect(logged.answer).toBe("accept");
    expect(logged.dialogs.map((d) => [d.type, d.answer])).toEqual([
      ["alert", null],
      ["confirm", false],
      ["prompt", null],
      ["confirm", true],
      ["prompt", "accepted-val"],
      ["print", null],
    ]);

    await evaluate(context, "(window.onbeforeunload = () => 'Stay here?', 1)");
    const dest = "data:text/html,%3Ctitle%3ELeft%3C%2Ftitle%3E";
    expect(await host.call("browsingContext.navigate", { context, url: dest, wait: "commit" })).toMatchObject({ url: dest });
  } finally {
    await host.call("browsingContext.close", { context });
  }
});

test("replyChannel and webkit:messageReply support native async request-response from isolated worlds", async () => {
  await host.call("script.addPreloadScript", {
    functionDeclaration: "(rpc) => { window.__rpcSend = rpc; }",
    arguments: [{ type: "replyChannel", value: { channel: "rpc-test" } }],
    sandbox: "rpc-world",
  });
  const context = await page("<title>RPC</title>");
  try {
    const startIdx = events.length;
    const pendingCall = host.call<Remote>("script.callFunction", {
      functionDeclaration: `() => Promise.allSettled([
        window.__rpcSend("ping"),
        window.__rpcSend("fail"),
      ]).then((res) => JSON.stringify(res.map((r) => r.status === "fulfilled" ? "ok:" + r.value : "err:" + r.reason)))`,
      target: { context, sandbox: "rpc-world" },
      awaitPromise: true,
    });
    const waitEvent = async (payload: string) => {
      const { promise, resolve } = Promise.withResolvers<number>();
      const check = () => {
        for (let i = startIdx; i < events.length; i++) {
          const ev = events[i];
          if (ev.method === "script.message" && ev.params.channel === "rpc-test" &&
              (ev.params.data as { value?: string })?.value === payload && typeof ev.params.replyId === "number") {
            return ev.params.replyId;
          }
        }
        return undefined;
      };
      const hit = check();
      if (hit !== undefined) return hit;
      const off = host.on(() => {
        const rid = check();
        if (rid !== undefined) { off(); resolve(rid); }
      });
      return promise;
    };
    const [rid1, rid2] = await Promise.all([waitEvent("ping"), waitEvent("fail")]);
    await host.call("webkit:messageReply", { replyId: rid1, ok: true, value: "pong" });
    await host.call("webkit:messageReply", { replyId: rid2, ok: false, error: "denied" });
    const res = await pendingCall;
    expect(JSON.parse(String(res.result?.value))).toEqual(["ok:pong", "err:Error: denied"]);
  } finally {
    await host.call("browsingContext.close", { context });
  }
});

test("WKFrameInfo cache serves repeated subframe calls and cleanly falls back on detached frames", async () => {
  const context = await page(`<title>Parent</title><iframe id="child" srcdoc="<title>ChildFrame</title>"></iframe>`);
  try {
    await evaluate(context, "new Promise((r) => { const f = document.getElementById('child'); if (f.contentDocument?.readyState === 'complete') r(true); else f.onload = () => r(true); })");
    await host.call("webkit:refreshFrames", { context });
    const tree = await host.call<{ contexts: { children: { context: string }[] }[] }>("browsingContext.getTree", { root: context });
    const childCtx = tree.contexts[0].children[0].context;
    expect(await evaluate(childCtx, "document.title")).toBe("ChildFrame");
    expect(await evaluate(childCtx, "document.title")).toBe("ChildFrame");
    const gone = next((e) => e.method === "browsingContext.contextDestroyed" && e.params.context === childCtx);
    await evaluate(context, "document.getElementById('child').remove()");
    await gone;
    await expect(evaluate(childCtx, "document.title")).rejects.toThrow(`no such frame: ${childCtx}`);
  } finally {
    await host.call("browsingContext.close", { context });
  }
});

test("offscreen tabs start muted, allow muting toggle, hibernate and auto-wake on activity", async () => {
  const context = await page("<title>Sleepy</title>");
  try {
    expect(await host.call("webkit:stats")).toMatchObject({ contentBlockingReady: true });
    expect((await host.call<{ muted: number }>("webkit:stats")).muted).toBeGreaterThanOrEqual(1);
    expect(await host.call("webkit:setMuted", { context, muted: false })).toEqual({ muted: false });
    expect(await host.call("webkit:setMuted", { context, muted: true })).toEqual({ muted: true });
    expect(await host.call("webkit:hibernate", { context, hibernated: true })).toEqual({ hibernated: true });
    expect((await host.call<{ hibernated: number }>("webkit:stats")).hibernated).toBeGreaterThanOrEqual(1);
    expect(await evaluate(context, "document.title")).toBe("Sleepy");
    expect(await host.call("webkit:hibernate", { context, hibernated: false })).toEqual({ hibernated: false });
  } finally {
    await host.call("browsingContext.close", { context });
  }
});

test("armed WKDownload captures binary and attachment downloads to isolated directory while unarmed still cancels", async () => {
  const fixture = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/report.bin") {
        return new Response("hello-download", {
          headers: { "Content-Type": "application/octet-stream", "Content-Disposition": 'attachment; filename="report.bin"' },
        });
      }
      if (path === "/daily.csv") {
        return new Response("a,b\n1,2", {
          headers: { "Content-Type": "text/plain; charset=utf-8", "Content-Disposition": 'attachment; filename="daily.csv"' },
        });
      }
      return new Response("<title>Host</title>", { headers: { "Content-Type": "text/html" } });
    },
  });
  const context = await page("<title>Downloads</title>");
  const cleanups: string[] = [];
  try {
    const dl1 = await host.call<{ downloadId: string }>("webkit:armDownload", { context });
    const done1 = next((e) => e.method === "webkit.downloadFinished" && e.params.downloadId === dl1.downloadId);
    expect(await host.call("browsingContext.navigate", { context, url: `http://127.0.0.1:${fixture.port}/report.bin`, wait: "commit" })).toEqual({ interrupted: true });
    const ev1 = await done1;
    const p1 = String(ev1.params.path);
    cleanups.push(dirname(p1));
    expect(ev1.params).toMatchObject({ name: "report.bin", size: 14 });
    expect(readFileSync(p1, "utf8")).toBe("hello-download");

    const dl2 = await host.call<{ downloadId: string }>("webkit:armDownload", { context });
    const done2 = next((e) => e.method === "webkit.downloadFinished" && e.params.downloadId === dl2.downloadId);
    await host.call("browsingContext.navigate", { context, url: `http://127.0.0.1:${fixture.port}/daily.csv`, wait: "commit" });
    const ev2 = await done2;
    const p2 = String(ev2.params.path);
    cleanups.push(dirname(p2));
    expect(readFileSync(p2, "utf8")).toBe("a,b\n1,2");

    const dl3 = await host.call<{ downloadId: string }>("webkit:armDownload", { context });
    await host.call("webkit:cancelDownload", { context, downloadId: dl3.downloadId });
    expect(await host.call("browsingContext.navigate", { context, url: `http://127.0.0.1:${fixture.port}/report.bin`, wait: "commit" })).toEqual({ interrupted: true });
    expect(events.some((e) => e.method === "webkit.downloadFinished" && e.params.downloadId === dl3.downloadId)).toBe(false);
  } finally {
    for (const d of cleanups) if (existsSync(d)) rmSync(d, { recursive: true, force: true });
    await host.call("browsingContext.close", { context });
    await fixture.stop(true);
  }
});

test("captureScreenshot applies native CoreGraphics privacy masking and top-down cropping without Y-flip", async () => {
  const context = await page("<body style='margin:0;background:rgb(10,100,220)'>");
  try {
    const vp = JSON.parse(String(await evaluate(context, "JSON.stringify({ width: window.innerWidth, height: window.innerHeight })"))) as { width: number; height: number };
    const masked = await host.call<{ data: string; width: number; height: number }>("browsingContext.captureScreenshot", {
      context,
      viewport: vp,
      masks: [{ x: 0, y: 0, width: vp.width / 2, height: vp.height / 2 }],
    });
    const bytes = Buffer.from(masked.data, "base64");
    const img = await createImageBitmap(new Blob([bytes]));
    const px = (x: number, y: number) => {
      const at = (Math.floor(y) * img.width + Math.floor(x)) * 4;
      return Array.from(img.data.subarray(at, at + 4));
    };
    expect(px(img.width * 0.25, img.height * 0.25)).toEqual([0, 0, 0, 255]);
    expect(px(img.width * 0.75, img.height * 0.75)).toEqual([10, 100, 220, 255]);

    const cropped = await host.call<{ data: string; width: number; height: number }>("browsingContext.captureScreenshot", {
      context,
      viewport: vp,
      masks: [{ x: 0, y: 0, width: vp.width / 2, height: vp.height / 2 }],
      crop: { x: vp.width / 2, y: vp.height / 2, width: vp.width / 2, height: vp.height / 2 },
    });
    const cropImg = await createImageBitmap(new Blob([Buffer.from(cropped.data, "base64")]));
    expect(cropImg.width).toBeLessThanOrEqual(Math.ceil(img.width / 2) + 1);
    const center = (Math.floor(cropImg.height / 2) * cropImg.width + Math.floor(cropImg.width / 2)) * 4;
    expect(Array.from(cropImg.data.subarray(center, center + 4))).toEqual([10, 100, 220, 255]);
  } finally {
    await host.call("browsingContext.close", { context });
  }
});

test("webkit:pdf renders live DOM to valid PDF bytes", async () => {
  const context = await page("<h1>Live PDF</h1><p id='dyn'></p><script>dyn.textContent = 'Injected'</script>");
  try {
    const full = await host.call<{ data: string; bytes: number }>("webkit:pdf", { context });
    expect(full.bytes).toBeGreaterThan(400);
    expect(Buffer.from(full.data, "base64").subarray(0, 5).toString("ascii")).toBe("%PDF-");

    const clipped = await host.call<{ data: string; bytes: number }>("webkit:pdf", { context, rect: { x: 0, y: 0, width: 400, height: 300 } });
    expect(clipped.bytes).toBeGreaterThan(400);
    expect(Buffer.from(clipped.data, "base64").subarray(0, 5).toString("ascii")).toBe("%PDF-");
  } finally {
    await host.call("browsingContext.close", { context });
  }
});

test("fastRead tabs block image subresources via WKContentRuleList while keeping scripts functional", async () => {
  let htmlHits = 0;
  let imgHits = 0;
  const fixture = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/pic.png") {
        imgHits++;
        return new Response("fake-png", { headers: { "Content-Type": "image/png" } });
      }
      htmlHits++;
      return new Response("<title>FastRead</title><img src='/pic.png'><script>window.ran = 42</script>", {
        headers: { "Content-Type": "text/html" },
      });
    },
  });
  const { context } = await host.call<{ context: string }>("browsingContext.create", { type: "window", background: true, fastRead: true });
  try {
    const loaded = next((e) => e.method === "browsingContext.load" && e.params.context === context);
    await host.call("browsingContext.navigate", { context, url: `http://127.0.0.1:${fixture.port}/page`, wait: "commit" });
    await loaded;
    await Bun.sleep(100);
    expect(await evaluate(context, "window.ran")).toBe(42);
    expect(htmlHits).toBe(1);
    expect(imgHits).toBe(0);
  } finally {
    await host.call("browsingContext.close", { context });
    await fixture.stop(true);
  }
});

test("isolated Section 2.1 dialogs.js leaves globals native, hides pageKey and evtPrefix, and captures network logs", async () => {
  const isoHost = await Host.launch(join(dir, "Harness Browser.app"), { ephemeral: true });
  const fixture = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      if (new URL(req.url).pathname === "/ping.json") return Response.json({ ok: true });
      return new Response("<title>Section21</title>", { headers: { "Content-Type": "text/html" } });
    },
  });
  try {
    const dialogsSrc = readFileSync(join(import.meta.dir, "../extension/dialogs.js"), "utf8");
    const pageKey = "__wkhp_testsecret";
    const evtPrefix = "__wkhe_testevt_";
    await isoHost.call("script.addPreloadScript", {
      functionDeclaration: `() => {
        const __bhConfig = Object.freeze({ pageKey: ${JSON.stringify(pageKey)}, evtPrefix: ${JSON.stringify(evtPrefix)}, nativeDialogs: true, nativeTimers: true });
        ${dialogsSrc}
      }`,
    });
    const loaded = Promise.withResolvers<void>();
    let ctx = "";
    const off = isoHost.on((e) => {
      if (e.method === "browsingContext.load" && e.params.context === ctx) { off(); loaded.resolve(); }
    });
    ctx = (await isoHost.call<{ context: string }>("browsingContext.create", { type: "window", background: true })).context;
    await isoHost.call("browsingContext.navigate", { context: ctx, url: `http://127.0.0.1:${fixture.port}/`, wait: "commit" });
    await loaded.promise;
    const evalIso = async (expression: string) =>
      (await isoHost.call<Remote>("script.evaluate", { expression, target: { context: ctx }, awaitPromise: true })).result?.value;
    const probe = JSON.parse(String(await evalIso(`(async () => {
      await fetch("/ping.json");
      let legacyReceipt = null;
      document.addEventListener("__sh_receipt_answer", (e) => { legacyReceipt = e.detail; }, { once: true });
      document.dispatchEvent(new CustomEvent("__sh_receipt_ask", { detail: '{"since":0}' }));
      return JSON.stringify({
        legacySymbol: typeof window[Symbol.for("browser-harness.page")],
        enumerableKeys: Object.keys(window).filter((k) => k.startsWith("__wkh")),
        legacyReceipt,
        alertNative: Function.prototype.toString.call(window.alert).includes("[native code]"),
        timeoutNative: Function.prototype.toString.call(window.setTimeout).includes("[native code]"),
        rafNative: Function.prototype.toString.call(window.requestAnimationFrame).includes("[native code]"),
        netCount: window[${JSON.stringify(pageKey)}].net.log.length,
        firstUrl: window[${JSON.stringify(pageKey)}].net.log[0]?.url ?? "",
      });
    })()`)));
    expect(probe.legacySymbol).toBe("undefined");
    expect(probe.enumerableKeys).toEqual([]);
    expect(probe.legacyReceipt).toBeNull();
    expect(probe.alertNative).toBe(true);
    expect(probe.timeoutNative).toBe(true);
    expect(probe.rafNative).toBe(true);
    expect(probe.netCount).toBeGreaterThanOrEqual(1);
    expect(probe.firstUrl).toContain("/ping.json");
  } finally {
    await isoHost.close();
    await fixture.stop(true);
  }
});

test("ephemeralStore creates isolated non-persistent WKWebsiteDataStore tabs with zero cookie leakage", async () => {
  const fixture = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      return new Response("<!doctype html><title>Ephemeral</title>", { headers: { "Content-Type": "text/html" } });
    },
  });
  const originUrl = `http://127.0.0.1:${fixture.port}/`;
  const contexts: string[] = [];
  const evalCtx = async (ctx: string, expression: string) =>
    (await host.call<Remote>("script.evaluate", { expression, target: { context: ctx }, awaitPromise: true })).result?.value;
  try {
    const createAndLoad = async (ephemeralStore?: boolean) => {
      const { context } = await host.call<{ context: string }>("browsingContext.create", {
        type: "window", background: true, ...(ephemeralStore ? { ephemeralStore: true } : {}),
      });
      contexts.push(context);
      const loaded = next((e) => e.method === "browsingContext.load" && e.params.context === context);
      await host.call("browsingContext.navigate", { context, url: originUrl, wait: "commit" });
      await loaded;
      return context;
    };
    const std = await createAndLoad(false);
    await evalCtx(std, 'document.cookie = "persist=1; path=/"');
    expect(await evalCtx(std, "document.cookie")).toBe("persist=1");

    const eph1 = await createAndLoad(true);
    expect(await evalCtx(eph1, "document.cookie")).toBe("");
    await evalCtx(eph1, 'document.cookie = "ephem=1; path=/"');
    expect(await evalCtx(eph1, "document.cookie")).toBe("ephem=1");

    const eph2 = await createAndLoad(true);
    expect(await evalCtx(eph2, "document.cookie")).toBe("");
    expect(await evalCtx(std, "document.cookie")).toBe("persist=1");
  } finally {
    for (const context of contexts) await host.call("browsingContext.close", { context }).catch(() => {});
    await fixture.stop(true);
  }
});

test("closing a tab whose page is stuck in script ends its web process", async () => {
  const { symbols } = dlopen("/usr/lib/libSystem.B.dylib", { responsibility_get_pid_responsible_for_pid: { args: ["i32"], returns: "i32" } });
  const owner = symbols.responsibility_get_pid_responsible_for_pid(host.app.pid);
  const webProcesses = () =>
    Bun.spawnSync(["pgrep", "-f", "com.apple.WebKit.WebContent"]).stdout.toString().split("\n").filter(Boolean).map(Number)
      .filter((pid) => symbols.responsibility_get_pid_responsible_for_pid(pid) === owner);
  const cpuSeconds = (pid: number) => {
    const [minutes, seconds] = Bun.spawnSync(["ps", "-o", "time=", "-p", String(pid)]).stdout.toString().trim().split(":");
    return seconds === undefined ? 0 : Number(minutes) * 60 + Number(seconds);
  };
  // The spin starts on the first timer turn after load, which WebKit reports before that turn runs.
  const context = await page("<script>addEventListener('load', () => setTimeout(() => { for (;;) {} }))</script>");
  await host.call("browsingContext.close", { context });
  // Which process held the tab is not ours to know, so every one of this app's is watched: the leak is one still burning CPU.
  // CPU use by a foreign process has no event here; the real clock is the only way to see it.
  const mine = webProcesses();
  const at = mine.map(cpuSeconds);
  await Bun.sleep(1000);
  const burned = mine.map((pid, i) => Math.max(0, cpuSeconds(pid) - at[i]!));
  try {
    expect(Math.max(0, ...burned)).toBeLessThan(0.5);
  } finally {
    mine.forEach((pid, i) => { if (burned[i]! >= 0.5) process.kill(pid, "SIGKILL"); });
  }
});
