import { expect, test } from "bun:test";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function bridgeFixture(run: (dir: string, start: () => { stderr: string; exitCode: number | null }) => void) {
  const dir = mkdtempSync(join(tmpdir(), "ladybird-state-"));
  try {
    const preload = join(dir, "fake-browser.mjs");
    writeFileSync(preload, `
      Bun.plugin({ name: "fake browser", setup(build) {
        build.onLoad({ filter: /\\/ladybird\\/bidi\\.ts$/ }, () => ({ loader: "js", contents: \`
          export function appRunning() { return false; }
          export class Ladybird {
            static async launch() { return new Ladybird(); }
            session = "fixture";
            userAgent = "Fixture";
            closed = Promise.resolve("fixture closed");
            on() {}
            async close() {}
            async call(method, args) {
              if (method === "session.subscribe" && args.events.includes("ladybird:action.clicked")) {
                throw new Error("The fixture does not implement the optional toolbar action event");
              }
              if (method === "browsingContext.getTree") return { contexts: [{ context: "one", url: "https://example.test/", parent: null }] };
              if (method === "browser.getClientWindows") return { clientWindows: [] };
              if (method === "script.evaluate") return { type: "success", result: { value: "Fixture" } };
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
      Bun.spawn = (argv) => {
        if (argv[0].endsWith("/scripts/input") && argv[1] === "windows") {
          return { stdout: new Response('{"screens":[]}').body };
        }
        throw new Error("unexpected fake browser subprocess");
      };
    `);
    const start = () => {
      const result = Bun.spawnSync([process.execPath, "--preload", preload, join(import.meta.dir, "bridge.ts"), "--state", dir, "--daemon-port", "47500"],
        { env: { ...process.env, HOME: dir }, stdout: "pipe", stderr: "pipe", timeout: 3000 });
      return { stderr: result.stderr.toString(), exitCode: result.exitCode };
    };
    run(dir, start);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("Ladybird does not overwrite unreadable extension state with an empty store", () => bridgeFixture((dir, start) => {
  const path = join(dir, "storage.json");
  const partial = '{"tabs":';
  writeFileSync(path, partial);
  const result = start();
  expect(result.stderr).toContain("storage.json");
  expect(result.exitCode).toBe(1);
  expect(readFileSync(path, "utf8")).toBe(partial);
}));

test("Ladybird refuses invalid tab counters without resetting or reusing them", () => bridgeFixture((dir, start) => {
  const path = join(dir, "ids.json");
  const invalid = '{"tab":0,"win":5}';
  writeFileSync(path, invalid);
  const result = start();
  expect(result.stderr).toContain("invalid Ladybird IDs");
  expect(result.exitCode).toBe(1);
  expect(readFileSync(path, "utf8")).toBe(invalid);
}));

test("open readers keep the old whole Ladybird state while new readers see the next IDs and storage", () => bridgeFixture((dir, start) => {
  const ids = join(dir, "ids.json");
  const storage = join(dir, "storage.json");
  writeFileSync(ids, '{"tab":7,"win":5}');
  writeFileSync(storage, '{"fixture":true}');
  const oldIds = openSync(ids, "r");
  const oldStorage = openSync(storage, "r");
  try {
    const result = start();
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(readFileSync(oldIds, "utf8"))).toEqual({ tab: 7, win: 5 });
    expect(JSON.parse(readFileSync(oldStorage, "utf8"))).toEqual({ fixture: true });
    expect(JSON.parse(readFileSync(ids, "utf8"))).toEqual({ tab: 8, win: 6 });
    expect(JSON.parse(readFileSync(storage, "utf8"))).toMatchObject({ fixture: true, daemonPort: 47500 });
  } finally {
    closeSync(oldIds);
    closeSync(oldStorage);
  }
}));
