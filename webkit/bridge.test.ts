import { expect, test } from "bun:test";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authLogin } from "./bridge.ts";
import { OffscreenCanvas } from "./raster.ts";

function bridgeFixture(run: (dir: string, start: () => { stdout: string; stderr: string; exitCode: number | null }) => void, background?: string) {
  const dir = mkdtempSync(join(tmpdir(), "webkit-state-"));
  try {
    const preload = join(dir, "fake-browser.mjs");
    writeFileSync(preload, `
      const background = ${JSON.stringify(background ?? null)};
      const file = Bun.file.bind(Bun);
      if (background !== null) Bun.file = (path, ...args) => {
        if (typeof path === "string" && path.endsWith("/extension/background.js")) return { text: async () => background };
        if (typeof path === "string" && path.endsWith("/extension/content.js")) {
          console.log("opened release script");
          return { text: async () => "/* fixture content */" };
        }
        return file(path, ...args);
      };
      Bun.plugin({ name: "fake browser", setup(build) {
        build.onLoad({ filter: /\\/webkit\\/host\\.ts$/ }, () => ({ loader: "js", contents: \`
          export class Host {
            static async launch() { return new Host(); }
            userAgent = "Fixture";
            closed = ${background === undefined ? 'Promise.resolve("fixture closed")' : 'new Promise(() => {})'};
            on(receive) { this.receive = receive; }
            async close() {}
            async call(method, params) {
              this.wins ??= [{ clientWindow: "window-1", active: true }];
              this.byCtx ??= { one: "window-1" };
              if (method === "browsingContext.getTree") return { contexts: [{ context: "one", url: "https://example.test/", parent: null, clientWindow: "window-1" }] };
              if (method === "browsingContext.create") {
                this.created = (this.created ?? 0) + 1;
                const context = "new-" + this.created;
                if (params.fastRead) console.log("created fastRead=" + params.fastRead);
                const win = params.clientWindow ?? (params.type === "window" ? "window-" + (this.wins.length + 1) : "window-1");
                if (!this.wins.some((w) => w.clientWindow === win)) this.wins.push({ clientWindow: win, active: false });
                if (!params.background) for (const w of this.wins) w.active = w.clientWindow === win;
                this.byCtx[context] = win;
                this.receive({ method: "browsingContext.contextCreated", params: { context, clientWindow: win, url: "about:blank" } });
                return { context };
              }
              if (method === "browsingContext.activate") {
                const win = this.byCtx[params.context];
                if (win) for (const w of this.wins) w.active = w.clientWindow === win;
                return {};
              }
              if (method === "browsingContext.close") {
                const win = this.byCtx[params.context];
                delete this.byCtx[params.context];
                if (win && !Object.values(this.byCtx).includes(win)) {
                  this.wins = this.wins.filter((w) => w.clientWindow !== win);
                  if (this.wins.length && !this.wins.some((w) => w.active)) this.wins[this.wins.length - 1].active = true;
                }
                this.receive({ method: "browsingContext.contextDestroyed", params: { context: params.context } });
                return {};
              }
              if (method === "browser.getClientWindows") {
                console.log("native window inventory");
                return { clientWindows: this.wins.map((w) => ({ ...w })) };
              }
              if (method === "script.evaluate") return { type: "success", result: { value: "Fixture" } };
              if (method === "webkit:registerScript") {
                if (params.functionDeclaration.includes("/* fixture content */")) console.log("registered file script");
                return { script: "registered" };
              }
              if (method === "script.callFunction") {
                if (params.functionDeclaration?.includes(".reply(")) throw new Error("unexpected script.callFunction reply fallback");
                if (params.functionDeclaration && params.target?.context === "one") {
                  const changed = () => { throw new Error("page JSON is unavailable"); };
                  const fn = new Function("JSON", "return (" + params.functionDeclaration + ")")({ parse: changed, stringify: changed });
                  const value = await fn(...params.arguments.map(({ value }) => value));
                  return { type: "success", result: { type: "string", value } };
                }
                if (!params.script) throw new Error("file call needs its registered script");
                return { type: "success", result: { type: "string", value: "true" } };
              }
              if (method === "webkit:cookieStore") return { namespace: "fixture", store: "${"a".repeat(64)}" };
              if (method === "webkit:dialogs") return { dialogs: [], answer: params.policy?.accept ? "accept" : "dismiss" };
              if (method === "webkit:pdf") return { data: "JVBERi0=", bytes: 5 };
              if (method === "webkit:stats") return { tabs: 1, frames: 0, hibernated: 0, muted: 1, contentBlockingReady: true };
              if (method === "webkit:armDownload") {
                queueMicrotask(() => {
                  this.receive({ method: "webkit.dialogSeen", params: { context: "one", dialog: { type: "alert", message: "hi", answer: null, url: "https://example.test/" } } });
                  this.receive({ method: "script.message", params: { channel: "harness", replyId: 77, data: { type: "string", value: JSON.stringify({ k: "msg", msg: "ping-rpc" }) }, source: { context: "one" } } });
                });
                return { downloadId: "dl-1" };
              }
              if (method === "webkit:messageReply") {
                console.log("messageReply:" + JSON.stringify(params));
                return {};
              }
              if (method === "webkit:answerAuth") {
                console.log("answerAuth:" + JSON.stringify(params));
                return {};
              }
              // Test-only actions: the fake app raises what a page would.
              if (method === "webkit:input" && params.action === "fixture-dialogs") {
                for (let i = 0; i < params.n; i++) this.receive({ method: "webkit.dialogSeen", params: { context: "one", dialog: { type: "alert", message: "dialog " + i, answer: null, url: "https://example.test/" } } });
                return {};
              }
              if (method === "webkit:input" && params.action === "fixture-finish-download") {
                setTimeout(() => this.receive({ method: "webkit.downloadFinished", params: { context: "one", downloadId: "dl-1", path: "/tmp/fixture.bin", name: "fixture.bin", size: 3, mimeType: "application/octet-stream", url: "https://example.test/f" } }), params.ms);
                return {};
              }
              if (method === "webkit:input" && params.action === "fixture-auth") {
                this.receive({ method: "webkit.authChallenge", params: { context: "one", challenge: 7, host: "example.test", port: 443, protocol: "https", realm: "Fixture", method: "NSURLAuthenticationMethodHTTPBasic", proxy: false, failures: 0 } });
                return {};
              }
              if (method === "browsingContext.captureScreenshot") return { data: "iVBORw0=", width: 10, height: 10 };
              if (method === "storage.getCookies") return { cookies: [
                { name: "scope", domain: ".EXAMPLE.TEST", path: "/private", value: {type: "string", value: "fixture"}, sameSite: "none" },
              ] };
              return {};
            }
          }
        \` }));
      }});
      globalThis.WebSocket = class extends EventTarget {
        readyState = 0;
        close() {}
        send() {}
      };
      Bun.spawn = () => { throw new Error("unexpected fake browser subprocess"); };
    `);
    const start = () => {
      const result = Bun.spawnSync([process.execPath, "--preload", preload, join(import.meta.dir, "bridge.ts"), "--state", dir, "--daemon-port", "47500"],
        { env: { ...process.env, HOME: dir }, stdout: "pipe", stderr: "pipe", timeout: 3000 });
      return { stdout: result.stdout.toString(), stderr: result.stderr.toString(), exitCode: result.exitCode };
    };
    run(dir, start);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("Harness Browser's bridge does not overwrite unreadable extension state with an empty store", () => bridgeFixture((dir, start) => {
  const path = join(dir, "storage.json");
  const partial = '{"tabs":';
  writeFileSync(path, partial);
  const result = start();
  expect(result.stderr).toContain("storage.json");
  expect(result.exitCode).toBe(1);
  expect(readFileSync(path, "utf8")).toBe(partial);
}));

test("Harness Browser's bridge refuses invalid tab counters without resetting or reusing them", () => bridgeFixture((dir, start) => {
  const path = join(dir, "ids.json");
  const invalid = '{"tab":0,"win":5}';
  writeFileSync(path, invalid);
  const result = start();
  expect(result.stderr).toContain("invalid Harness Browser IDs");
  expect(result.exitCode).toBe(1);
  expect(readFileSync(path, "utf8")).toBe(invalid);
}));

test("open readers keep the old whole bridge state while new readers see the next IDs and storage, and the bridge fails when the app ends", () => bridgeFixture((dir, start) => {
  const ids = join(dir, "ids.json");
  const storage = join(dir, "storage.json");
  writeFileSync(ids, '{"tab":7,"win":5}');
  writeFileSync(storage, '{"fixture":true}');
  const oldIds = openSync(ids, "r");
  const oldStorage = openSync(storage, "r");
  try {
    const result = start();
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(readFileSync(oldIds, "utf8"))).toEqual({ tab: 7, win: 5 });
    expect(JSON.parse(readFileSync(oldStorage, "utf8"))).toEqual({ fixture: true });
    const saved = JSON.parse(readFileSync(ids, "utf8"));
    expect(saved.tab).toBeGreaterThan(7);
    expect(saved.win).toBeGreaterThan(5);
    expect(JSON.parse(readFileSync(storage, "utf8"))).toMatchObject({ fixture: true, daemonPort: 47500 });
  } finally {
    closeSync(oldIds);
    closeSync(oldStorage);
  }
}));

test("the next bridge starts beyond all IDs the stopped bridge could have allocated", () => bridgeFixture((dir, start) => {
  const ids = join(dir, "ids.json");
  writeFileSync(ids, '{"tab":7,"win":5}');
  const first = start();
  expect(first.exitCode, first.stderr).toBe(0);
  expect(first.stdout).toContain("used 7,5");
  expect(first.stdout).toContain("reserved file unchanged for a second tab true");
  const saved = JSON.parse(readFileSync(ids, "utf8"));
  expect(saved.tab).toBeGreaterThan(8);
  expect(saved.win).toBeGreaterThan(6);
  const restarted = start();
  expect(restarted.exitCode, restarted.stderr).toBe(0);
  expect(restarted.stdout).toContain("used " + saved.tab + "," + saved.win);
}, `
  browser.runtime.onStartup.addListener(async () => {
    const [tab] = await browser.tabs.query({});
    console.log("used " + tab.id + "," + tab.windowId);
    const file = Bun.file(process.argv[process.argv.indexOf("--state") + 1] + "/ids.json");
    const before = (await file.stat()).ino;
    await browser.tabs.create({ windowId: tab.windowId, active: false });
    console.log("reserved file unchanged for a second tab " + (before === (await file.stat()).ino));
    process.exit(0);
  });
`));

test("cookie paths stop at a separator, domains ignore case, and epoch expiry stays explicit", () => bridgeFixture((_dir, start) => {
  const result = start();
  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.stdout).toContain("cookie scopes [1,0,1,0]");
}, `
  (async () => {
    const parent = await browser.cookies.getAll({ url: "https://sub.example.test/private" });
    const sibling = await browser.cookies.getAll({ url: "https://example.test/privately" });
    const domain = await browser.cookies.getAll({ domain: ".eXample.test" });
    const expired = await browser.cookies.set({ url: "https://example.test/", name: "old", expirationDate: 0 });
    console.log("cookie scopes " + JSON.stringify([parent.length, sibling.length, domain.length, expired.expirationDate]));
    process.exit(0);
  })();
`));

test("extension-only reload keeps a live tab's ownership proof without persisting it to disk", () => bridgeFixture((dir, start) => {
  const result = start();
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toContain('proof after reload: {"kept:1":"fixture-proof","dialogs:1":{"accept":false},"driven":[1]}');
  expect(JSON.parse(readFileSync(join(dir, "storage.json"), "utf8"))).toEqual({ daemonPort: 47500 });
}, `
  if (globalThis.reloadFixture) {
    browser.storage.session.get().then((proof) => {
      console.log("proof after reload: " + JSON.stringify(proof));
      process.exit(0);
    });
  } else {
    globalThis.reloadFixture = true;
    browser.runtime.onStartup.addListener(async () => {
      const [tab] = await browser.tabs.query({});
      await browser.storage.session.set({ ["kept:" + tab.id]: "fixture-proof", ["dialogs:" + tab.id]: { accept: false }, driven: [tab.id] });
      browser.runtime.reload();
    });
  }
`));

test("repeated file injections reuse the same release script", () => bridgeFixture((_dir, start) => {
  const result = start();
  expect(result.exitCode).toBe(0);
  expect(result.stdout.match(/^opened release script$/gm)).toHaveLength(1);
  expect(result.stdout.match(/^registered file script$/gm)).toHaveLength(1);
  expect(result.stdout.match(/^injected: true$/gm)).toHaveLength(2);
}, `
  browser.runtime.onStartup.addListener(async () => {
    const [tab] = await browser.tabs.query({});
    for (const i of [1, 2]) {
      const [shot] = await browser.scripting.executeScript({ target: { tabId: tab.id }, files: ["content.js"] });
      console.log("injected: " + shot.result);
    }
    process.exit(0);
  });
`));

test("main-world network text comes back unchanged without using the page JSON functions", () => bridgeFixture((_dir, start) => {
  const result = start();
  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.stdout).toContain("read body: b00fixture:line\\nline");
}, `
  browser.runtime.onStartup.addListener(async () => {
    const [{ id: tabId }] = await browser.tabs.query({});
    const text = await browser.harness.mainText({ tabId, frameIds: [0] }, (prefix, value, end) => prefix + value + end, ["b00", "fixture:", "line\\nline"]);
    console.log("read body: " + text.replaceAll("\\n", "\\\\n"));
    process.exit(0);
  });
`));

test("background file injection skips a detached subframe without hiding explicit script errors", () => bridgeFixture((_dir, start) => {
  const result = start();
  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.stdout).toContain("file frames [0], detached 0, direct request refused");
}, `
  browser.runtime.onStartup.addListener(async () => {
    const [{id: tabId}] = await browser.tabs.query({});
    const files = ["content.js"];
    const detached = await browser.scripting.executeScript({ target: { tabId, frameIds: [99] }, files });
    const live = await browser.scripting.executeScript({ target: { tabId, frameIds: [0, 99] }, files });
    const direct = await browser.scripting.executeScript({ target: { tabId, frameIds: [99] }, func: () => true })
      .then(() => "ran", (error) => error.message.startsWith("No frame with id 99") ? "refused" : "other failure");
    console.log("file frames " + JSON.stringify(live.map((r) => r.frameId)) + ", detached " + detached.length + ", direct request " + direct);
    process.exit(0);
  });
`));

test("ordinary tab queries use the known placement while a focused-window query consults the app", () => bridgeFixture((_dir, start) => {
  const result = start();
  expect(result.exitCode, result.stderr).toBe(0);
  const steps = result.stdout.trim().split("\n").filter((line) => /^(?:native window inventory|known tabs|focused tabs)/.test(line));
  expect(steps).toEqual(["native window inventory", "known tabs [1,1,0]", "native window inventory", "focused tabs 1"]);
}, `
  browser.runtime.onStartup.addListener(async () => {
    const tabs = await browser.tabs.query({});
    const active = await browser.tabs.query({ windowId: tabs[0].windowId, active: true });
    const miss = await browser.tabs.query({ url: "https://other.example.test/" });
    console.log("known tabs " + JSON.stringify([tabs.length, active.length, miss.length]));
    const focused = await browser.tabs.query({ lastFocusedWindow: true });
    console.log("focused tabs " + focused.length);
    process.exit(0);
  });
`));

test("an active-tab lookup in one window does not visit the other tabs", () => bridgeFixture((_dir, start) => {
  const result = start();
  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.stdout).toContain("active lookup [true,0,0,0]");
}, `
  browser.runtime.onStartup.addListener(async () => {
    const [tab] = await browser.tabs.query();
    await browser.tabs.create({ windowId: tab.windowId, active: false });
    const values = Map.prototype.values;
    let visited = 0;
    Map.prototype.values = function* () {
      for (const value of values.call(this)) {
        if (value?.windowId === tab.windowId && typeof value?.context === "string") visited++;
        yield value;
      }
    };
    try {
      const active = await browser.tabs.query({ active: true, windowId: tab.windowId, url: tab.url });
      const miss = await browser.tabs.query({ active: true, windowId: tab.windowId, url: "https://other.example.test/" });
      const empty = await browser.tabs.query({ active: true, windowId: tab.windowId + 1 });
      console.log("active lookup " + JSON.stringify([active[0]?.id === tab.id, miss.length, empty.length, visited]));
    } finally {
      Map.prototype.values = values;
      process.exit(0);
    }
  });
`));

test("OffscreenCanvas fillRect ignores zero or negative width and height", () => {
  const canvas = new OffscreenCanvas(2, 2);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ff0000";
  ctx.fillRect(0, 0, 0, 2);
  ctx.fillRect(0, 0, 2, -1);
  expect([...canvas.data]).toEqual(Array(16).fill(0));
});

test("bridge keeps windows.getLastFocused synchronized across window create, tab activate, and close", () => bridgeFixture((_dir, start) => {
  const result = start();
  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.stdout).toContain("lastFocused transitions [true,true,true,true]");
}, `
  browser.runtime.onStartup.addListener(async () => {
    const [tab1] = await browser.tabs.query({});
    const w2 = await browser.windows.create({ focused: true });
    const f1 = (await browser.windows.getLastFocused()).id === w2.id;
    const f2 = (await browser.windows.create({ focused: false })).id !== (await browser.windows.getLastFocused()).id;
    await browser.tabs.update(tab1.id, { active: true });
    const f3 = (await browser.windows.getLastFocused()).id === tab1.windowId;
    await browser.tabs.remove(w2.tabs[0].id);
    const f4 = (await browser.windows.getLastFocused()).id === tab1.windowId;
    console.log("lastFocused transitions " + JSON.stringify([f1, f2, f3, f4]));
    process.exit(0);
  });
`));

test("bridge exposes random pageKey, forwards fastRead and native harness ops, and answers replyChannel without script.callFunction", () => bridgeFixture((_dir, start) => {
  const result = start();
  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.stdout).toContain("created fastRead=true");
  expect(result.stdout).toContain('harnessSummary {"hasRandomKey":true,"pdfBytes":5,"muted":1,"shotW":10,"dialogAns":"accept","dlId":"dl-1"}');
  expect(result.stdout).toContain('messageReply:{"replyId":77,"ok":true,"value":"{\\"pong\\":1}"}');
  expect(result.stdout).toContain("dialogEvents 1");
}, `
  browser.runtime.onMessage.addListener(async (msg) => {
    if (msg === "ping-rpc") return { pong: 1 };
  });
  browser.runtime.onStartup.addListener(async () => {
    await browser.tabs.create({ fastRead: true });
    const [tab] = await browser.tabs.query({});
    const hasRandomKey = typeof browser.harness.pageKey === "string" && browser.harness.pageKey.startsWith("__wkhp_");
    const since = browser.harness.dialogSeq();
    const pdf = await browser.harness.pdf(tab.id);
    const stats = await browser.harness.stats();
    const shot = await browser.harness.captureTab(tab.id, { format: "png" });
    const dlg = await browser.harness.dialogs(tab.id, { accept: true });
    const arm = await browser.harness.armDownload(tab.id);
    await new Promise((r) => setTimeout(r, 30));
    const seen = browser.harness.dialogsSince(tab.id, since);
    console.log("harnessSummary " + JSON.stringify({
      hasRandomKey, pdfBytes: pdf.bytes, muted: stats.muted, shotW: shot.width, dialogAns: dlg.answer, dlId: arm.downloadId,
    }));
    console.log("dialogEvents " + seen.length);
    process.exit(0);
  });
`));

// Until 12-09 the bridge kept a tab's last 50 dialogs, and an action that raised more lost the first ones.
test("an action's dialogs come back every one, past 50", () => bridgeFixture((_dir, start) => {
  const result = start();
  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.stdout).toContain('dialogs 60 first "dialog 0" last "dialog 59"');
}, `
  browser.runtime.onStartup.addListener(async () => {
    const [tab] = await browser.tabs.query({});
    const since = browser.harness.dialogSeq();
    await browser.harness.input(tab.id, "fixture-dialogs", { n: 60 });
    const seen = browser.harness.dialogsSince(tab.id, since);
    console.log("dialogs " + seen.length + " first " + JSON.stringify(seen[0].message) + " last " + JSON.stringify(seen.at(-1).message));
    process.exit(0);
  });
`));

// Until 12-09 a wait for an armed download answered null at its time and forgot the download, which went on to finish.
// The bridge runs as its own process here, on its real clock: the fake app finishes the download 50 ms on, past the 5 ms wait.
test("a download still running when its wait's time ends is kept, and a later wait gets the file", () => bridgeFixture((_dir, start) => {
  const result = start();
  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.stdout).toContain('download {"downloadId":"dl-1","running":true} then /tmp/fixture.bin');
}, `
  browser.runtime.onStartup.addListener(async () => {
    const [tab] = await browser.tabs.query({});
    const { downloadId } = await browser.harness.armDownload(tab.id);
    await browser.harness.input(tab.id, "fixture-finish-download", { ms: 50 });
    const first = await browser.harness.waitDownload(downloadId, 5);
    const second = await browser.harness.waitDownload(downloadId);
    console.log("download " + JSON.stringify(first) + " then " + second?.path);
    process.exit(0);
  });
`));

test("an HTTP sign-in the vault keeps no login for is answered with none, so only a shown tab asks the user", () => bridgeFixture((_dir, start) => {
  const result = start();
  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.stdout).toContain('answerAuth:{"challenge":7}');
}, `
  browser.runtime.onStartup.addListener(async () => {
    const [tab] = await browser.tabs.query({});
    await browser.harness.input(tab.id, "fixture-auth", {});
    // The bridge answers the app in its own task; the fake app logs the answer before this process exits.
    await new Promise((r) => setTimeout(r, 50));
    process.exit(0);
  });
`));

test("an HTTP sign-in takes the one login the vault keeps for its https host, and never a proxy's, a retry's, or an ambiguous one", async () => {
  const kept = { "example.test": [{ host: "example.test", username: "ada", password: "fixture-pass" }], "two.test": [{ host: "two.test", username: "a", password: "p" }, { host: "two.test", username: "b", password: "q" }] } as Record<string, { host: string; username: string; password: string }[]>;
  const vault = { logins: async (host: string) => kept[host] ?? [] };
  const asked = { host: "example.test", protocol: "https", proxy: false, failures: 0 };
  expect(await authLogin(vault, asked)).toEqual(kept["example.test"][0]);
  expect(await authLogin(vault, { ...asked, protocol: "http" })).toBeUndefined();
  expect(await authLogin(vault, { ...asked, proxy: true })).toBeUndefined();
  expect(await authLogin(vault, { ...asked, failures: 1 })).toBeUndefined();
  expect(await authLogin(vault, { ...asked, host: "two.test" })).toBeUndefined();
  expect(await authLogin(vault, { ...asked, host: "none.test" })).toBeUndefined();
});
