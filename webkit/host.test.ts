import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
