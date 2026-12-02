import { expect, test } from "bun:test";
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { tryLock, withAsyncFileLock } from "./flock.ts";
import { parseBinaryCookies } from "./safari-cookies.ts";

// A Cookies.binarycookies CFNetwork wrote on 11-30 (Safari's own format),
// with one cookie for each SameSite: Strict, Lax, none given, and None
// written as "none" and as "None", the last two secure.
const FIXTURE = Buffer.from([
  "Y29vawAAAAEAAAL3AAABAAUAAAAgAAAAsgAAAEEBAADSAQAAYgIAAAAAAACSAAAAAAAAABhCAAAAAAAAOAAAAEUAAABMAAAATgAA",
  "AAAAAAAAAAAAAACA925fyEEAAIA3xl7IQS5leGFtcGxlLm9yZwBzdHJpY3QALwB2AGJwbGlzdDAw0QECWkFjY2Vzc1RpbWUjQche",
  "xjfrL6EICxYAAAAAAAABAQAAAAAAAAADAAAAAAAAAAAAAAAAAAAAH48AAAAAAAAACEIAAAAAAAA4AAAARQAAAEkAAABLAAAAAAAA",
  "AAAAAAAAAID3bl/IQQAAgDfGXshBLmV4YW1wbGUub3JnAGxheAAvAHYAYnBsaXN0MDDRAQJaQWNjZXNzVGltZSNByF7GN+sxkAgL",
  "FgAAAAAAAAEBAAAAAAAAAAMAAAAAAAAAAAAAAAAAAAAfkQAAAAAAAAAQQgAAAAAAADgAAABFAAAASwAAAE0AAAAAAAAAAAAAAAAA",
  "gPduX8hBAACAN8ZeyEEuZXhhbXBsZS5vcmcAdW5zZXQALwB2AGJwbGlzdDAw0QECWkFjY2Vzc1RpbWUjQchexjfrMtcICxYAAAAA",
  "AAABAQAAAAAAAAADAAAAAAAAAAAAAAAAAAAAH5AAAAAAAAAAAUIAAAAAAAA4AAAARQAAAEoAAABMAAAAAAAAAAAAAAAAAID3bl/I",
  "QQAAgDfGXshBLmV4YW1wbGUub3JnAG5vbmUALwB2AGJwbGlzdDAw0QECWkFjY2Vzc1RpbWUjQchexjfrNEAICxYAAAAAAAABAQAA",
  "AAAAAAADAAAAAAAAAAAAAAAAAAAAH5UAAAAAAAAAAUIAAAAAAAA4AAAARQAAAE8AAABRAAAAAAAAAAAAAAAAAID3bl/IQQAAgDfG",
  "XshBLmV4YW1wbGUub3JnAG5vbmVVcHBlcgAvAHYAYnBsaXN0MDDRAQJaQWNjZXNzVGltZSNByF7GN+s1sQgLFgAAAAAAAAEBAAAA",
  "AAAAAAMAAAAAAAAAAAAAAAAAAAAfAAAqbAcXIAUAAABLYnBsaXN0MDDRAQJfEBhOU0hUVFBDb29raWVBY2NlcHRQb2xpY3kQAAgL",
  "JgAAAAAAAAEBAAAAAAAAAAMAAAAAAAAAAAAAAAAAAAAo",
].join(""), "base64");

test("Safari's cookies keep their SameSite, secure flag, domain, path and expiry", () => {
  const cookies = parseBinaryCookies(FIXTURE);
  expect(cookies.map(({ name, sameSite, secure, domain, path, value }) => ({ name, sameSite, secure, domain, path, value }))).toEqual([
    { name: "strict", sameSite: "strict", secure: false, domain: ".example.org", path: "/", value: "v" },
    { name: "lax", sameSite: "lax", secure: false, domain: ".example.org", path: "/", value: "v" },
    { name: "unset", sameSite: undefined, secure: false, domain: ".example.org", path: "/", value: "v" },
    { name: "none", sameSite: "none", secure: true, domain: ".example.org", path: "/", value: "v" },
    { name: "noneUpper", sameSite: "none", secure: true, domain: ".example.org", path: "/", value: "v" },
  ]);
  for (const c of cookies) expect(c.expirationDate).toBeGreaterThan(Date.UTC(2026, 10, 30) / 1000);
});

test("an expiry before the 2001 epoch stays expired and only an exact zero denotes a session cookie", () => {
  const bytes = Buffer.from(FIXTURE);
  const first = 12 + bytes.readUInt32LE(20);
  const second = 12 + bytes.readUInt32LE(24);
  bytes.writeDoubleLE(-60, first + 40);
  bytes.writeDoubleLE(0, second + 40);
  const [expired, session] = parseBinaryCookies(bytes);
  expect(expired.expirationDate).toBe(Date.UTC(2001, 0, 1) / 1000 - 60);
  expect(session).not.toHaveProperty("expirationDate");
});

test("a skipped import never reports success or makes the next Safari snapshot unchanged", async () => {
  const home = mkdtempSync(join(tmpdir(), "bh-cookie-sync-"));
  const file = join(home, "Library/Containers/com.apple.Safari/Data/Library/Cookies/Cookies.binarycookies");
  mkdirSync(dirname(file), { recursive: true });
  const bytes = Buffer.from(FIXTURE);
  const pageStart = 12;
  const cookieCount = bytes.readUInt32LE(pageStart + 4);
  for (let i = 0; i < cookieCount; i++) {
    const offset = pageStart + bytes.readUInt32LE(pageStart + 8 + i * 4);
    bytes.writeDoubleLE(Date.now() / 1000 - Date.UTC(2001, 0, 1) / 1000 + 86400, offset + 40);
  }
  writeFileSync(file, bytes);
  let calls = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const { args, tool } = await req.json() as { tool: string; args: { cookies: unknown[] } };
    if (tool !== "cookies_import" || args.cookies.length !== cookieCount) return new Response("wrong request", { status: 400 });
    calls++;
    return Response.json({ ok: true, value: { set: 0, skipped: cookieCount, imported: 0, unresolved: cookieCount } });
  } });
  try {
    const child = Bun.spawn([process.execPath, "-e", `
      import { syncSafariCookies } from ${JSON.stringify(import.meta.resolve("./safari-cookies.ts"))};
      const first = await syncSafariCookies();
      const second = await syncSafariCookies();
      console.log(JSON.stringify([first, second]));
    `], { env: { ...process.env, HOME: home, BROWSER_HARNESS_HTTP: `http://127.0.0.1:${server.port}` }, stdout: "pipe", stderr: "pipe" });
    const [out, err, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(exit, err).toBe(0);
    expect(JSON.parse(out)).toEqual(Array(2).fill({ imported: 0, unresolved: cookieCount }));
    expect(calls).toBe(2);
  } finally {
    await server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
});

test("overlapping caller processes transfer an unacknowledged Safari snapshot only once", async () => {
  const home = mkdtempSync(join(tmpdir(), "bh-cookie-callers-"));
  const file = join(home, "Library/Containers/com.apple.Safari/Data/Library/Cookies/Cookies.binarycookies");
  const state = join(home, ".local/share/browser-harness/webkit/cookie-sync");
  mkdirSync(dirname(file), { recursive: true });
  mkdirSync(state, { recursive: true });
  writeFileSync(file, FIXTURE);
  const firstRequest = Promise.withResolvers<void>();
  const finishRequest = Promise.withResolvers<void>();
  const secondRead = Promise.withResolvers<void>();
  const store = "c".repeat(64);
  let requests = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const { tool, args } = await req.json() as { tool: string; args: { stamp: string; cookies: unknown[] } };
    if (tool !== "cookies_import") return new Response("wrong request", { status: 400 });
    if (++requests === 1) {
      firstRequest.resolve();
      await finishRequest.promise;
    }
    writeFileSync(join(state, `${store}.json`), `${args.stamp}\n${JSON.stringify({ stamp: args.stamp, entries: {} })}`);
    writeFileSync(join(state, `port-${server.port}`), store);
    return Response.json({ ok: true, value: { imported: args.cookies.length } });
  } });
  const start = (watch = false) => Bun.spawn([process.execPath, "-e", `
    import * as fs from "node:fs";
    import { mock } from "bun:test";
    import { syncSafariCookies } from ${JSON.stringify(import.meta.resolve("./safari-cookies.ts"))};
    const read = fs.readFileSync;
    const marker = ${JSON.stringify(join(state, `port-${server.port}`))};
    if (${watch}) mock.module("node:fs", () => ({ ...fs, readFileSync(path, ...args) {
      try { return read(path, ...args); }
      catch (error) {
        if (path === marker && error.code === "ENOENT") process.send("not yet acknowledged");
        throw error;
      }
    } }));
    console.log(JSON.stringify(await syncSafariCookies()));
    process.disconnect?.();
  `], {
    env: { ...process.env, HOME: home, BROWSER_HARNESS_HTTP: server.url.origin },
    stdout: "pipe", stderr: "pipe",
    ...(watch ? { ipc: (message: unknown) => { if (message === "not yet acknowledged") secondRead.resolve(); } } : {}),
  });
  const read = async (who: ReturnType<typeof start>) => {
    const [out, err, exit] = await Promise.all([new Response(who.stdout).text(), new Response(who.stderr).text(), who.exited]);
    expect(exit, err).toBe(0);
    return JSON.parse(out);
  };
  const first = start();
  let second: ReturnType<typeof start> | undefined;
  try {
    await Promise.race([firstRequest.promise, first.exited.then(() => { throw new Error("first caller did not reach the fixture daemon"); })]);
    second = start(true);
    await Promise.race([secondRead.promise, second.exited.then(() => { throw new Error("second caller did not check the checkpoint"); })]);
    finishRequest.resolve();
    const results = await Promise.all([read(first), read(second)]);
    expect(requests).toBe(1);
    expect(results).toEqual([{ imported: parseBinaryCookies(FIXTURE).length }, { imported: 0, unchanged: true }]);
  } finally {
    finishRequest.resolve();
    if (first.exitCode === null && first.signalCode === null) first.kill();
    if (second?.exitCode === null && second.signalCode === null) second.kill();
    await Promise.all([first.exited, second?.exited]);
    await server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
});

test("a corrupt cookie source is refused rather than treated as an empty jar", () => {
  const short = FIXTURE.subarray(0, FIXTURE.length - 150);
  expect(() => parseBinaryCookies(short)).toThrow(/incomplete/);
  const bad = Buffer.from(FIXTURE);
  const first = 12 + bad.readUInt32LE(20);
  bad.writeUInt32LE(bad.length, first + 28);
  expect(() => parseBinaryCookies(bad)).toThrow(/incomplete/);
});

test("the receiving browser resumes partial imports, removes only old imported copies, and keeps separate store histories", async () => {
  const home = mkdtempSync(join(tmpdir(), "bh-cookie-stores-"));
  const source = `
    import { createHash } from "node:crypto";
    import { receiveSafariCookies } from ${JSON.stringify(import.meta.resolve("./safari-cookies.ts"))};
    const hash = (s) => createHash("sha256").update(s).digest("hex");
    const cookie = (name, value = "source fixture") => ({ name, value, domain: ".example.test", path: "/", secure: true, httpOnly: true });
    const snapshot = (n) => "1:2:3:" + n + ":" + n;
    const make = (name) => {
      const jar = new Map([["independent", "made by browser"]]);
      let attempts = 0;
      const destination = {
        identity: async () => hash(name),
        held: async (stored) => stored.flatMap(({ name: key, stored: digest }, position) => jar.has(key) && hash(jar.get(key)) === digest ? [position] : []),
        async prepare(set) {
          return set.flatMap(({ cookie, previous }, position) => cookie.value !== "not representable" &&
            (!jar.has(cookie.name) || hash(jar.get(cookie.name)) === previous)
            ? [{ position, signature: hash(cookie.value) }] : []);
        },
        async recover(pending) {
          return pending.flatMap(({ name, signature }, position) => jar.has(name) && hash(jar.get(name)) === signature
            ? [{ position, digest: signature }] : []);
        },
        async apply(set, remove) {
          attempts++;
          return {
            set: set.flatMap(({ cookie, signature }, position) => {
              if (name === "first" && attempts === 1 && cookie.name === "retry") return [];
              if (cookie.value === "not representable") return [{ position, preservePrevious: true }];
              if (!signature) return [{ position }];
              jar.set(cookie.name, cookie.value);
              return [{ position, digest: hash(cookie.value) }];
            }),
            removed: remove.map(({ name, stored }, position) => {
              if (jar.has(name) && hash(jar.get(name)) === stored) jar.delete(name);
              return position;
            }),
          };
        },
      };
      return { jar, destination, runs: () => attempts };
    };
    const first = make("first"), second = make("second"), rebuilt = make("rebuilt");
    const rows = [cookie("remove"), cookie("renewed"), cookie("retry"), cookie("independent")];
    const device = "fixture store family";
    const send = (store, stamp, values) => receiveSafariCookies(device, snapshot(stamp), values, store.destination).then(({ store, ...result }) => result);
    const partial = await send(first, 1, rows);
    const retry = await send(first, 1, rows);
    const skipped = await send(first, 1, rows);
    const isolated = await send(second, 1, rows);
    const newStore = await send(rebuilt, 1, rows);
    first.jar.set("renewed", "renewed by browser");
    await send(first, 2, []);
    const stale = await send(first, 1, rows).then(() => false, (e) => /older/.test(e.message));
    const refusedReplacement = await send(second, 2, [cookie("renewed", "not representable")]);
    const afterRefusal = [...second.jar.keys()].sort();
    await send(second, 3, []);
    console.log(JSON.stringify({ partial, retry, skipped, isolated, newStore, stale, refusedReplacement, afterRefusal, runs: first.runs(),
      first: [...first.jar.keys()].sort(), second: [...second.jar.keys()].sort(), rebuilt: [...rebuilt.jar.keys()].sort() }));
  `;
  try {
    const child = Bun.spawn([process.execPath, "-e", source], { env: { ...process.env, HOME: home }, stdout: "pipe", stderr: "pipe" });
    const [out, err, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(exit, err).toBe(0);
    expect(JSON.parse(out)).toEqual({
      partial: { imported: 2, unresolved: 1 }, retry: { imported: 1 }, skipped: { imported: 0, unchanged: true },
      isolated: { imported: 3 }, newStore: { imported: 3 }, stale: true, runs: 3,
      refusedReplacement: { imported: 0 }, afterRefusal: ["independent", "renewed"],
      first: ["independent", "renewed"], second: ["independent"], rebuilt: ["independent", "remove", "renewed", "retry"],
    });
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("Safari's current file wins equal and backwards clock times without admitting the superseded version", async () => {
  const home = mkdtempSync(join(tmpdir(), "bh-cookie-clock-"));
  const source = `
    import * as fs from "node:fs";
    import { mock } from "bun:test";
    import { dirname, join } from "node:path";
    import { receiveSafariCookies } from ${JSON.stringify(import.meta.resolve("./safari-cookies.ts"))};
    const file = join(process.env.HOME, "Library/Containers/com.apple.Safari/Data/Library/Cookies/Cookies.binarycookies");
    fs.mkdirSync(dirname(file), { recursive: true });
    fs.writeFileSync(file + ".next", "fixture metadata only");
    const readStat = fs.statSync;
    const info = readStat(file + ".next", { bigint: true });
    mock.module("node:fs", () => ({ ...fs, statSync(path, ...args) {
      const stat = readStat(path, ...args);
      return path === file ? { ...stat, ctimeNs: info.ctimeNs } : stat;
    } }));
    const stamp = (ino, ctime) => [info.dev, ino, info.size, info.mtimeNs, ctime].join(":");
    const family = "fixture store family";
    const destination = (letter) => ({ identity: async () => letter.repeat(64), held: async () => [], prepare: async () => [],
      recover: async () => [], apply: async () => ({ set: [], removed: [] }) });
    const tied = stamp(info.ino + 1n, info.ctimeNs);
    const future = stamp(info.ino + 2n, info.ctimeNs + 10_000_000_000n);
    await receiveSafariCookies(family, tied, [], destination("a"));
    await receiveSafariCookies(family, future, [], destination("b"));
    fs.renameSync(file + ".next", file);
    const current = stamp(info.ino, info.ctimeNs);
    const tiedResult = await receiveSafariCookies(family, current, [], destination("a"));
    const rewindResult = await receiveSafariCookies(family, current, [], destination("b"));
    const stale = await receiveSafariCookies(family, future, [], destination("b")).then(() => false, (e) => /older/.test(e.message));
    console.log(JSON.stringify({ tied: tiedResult.imported, rewind: rewindResult.imported, stale }));
  `;
  try {
    const child = Bun.spawn([process.execPath, "-e", source], { env: { ...process.env, HOME: home }, stdout: "pipe", stderr: "pipe" });
    const [out, err, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(exit, err).toBe(0);
    expect(JSON.parse(out)).toEqual({ tied: 0, rewind: 0, stale: true });
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("unchanged callers read only the watermark in the selected store's checkpoint", async () => {
  const home = mkdtempSync(join(tmpdir(), "bh-cookie-watermark-"));
  const file = join(home, "Library/Containers/com.apple.Safari/Data/Library/Cookies/Cookies.binarycookies");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, FIXTURE);
  const script = `
    import { readdirSync, statSync } from "node:fs";
    import { mock } from "bun:test";
    import * as fs from "node:fs";
    import { join } from "node:path";
    const { cookieStoreAt, receiveSafariCookies, syncSafariCookies } = await import(${JSON.stringify(import.meta.resolve("./safari-cookies.ts"))});
    const version = statSync(${JSON.stringify(file)}, { bigint: true });
    const stamp = [version.dev,version.ino,version.size,version.mtimeNs,version.ctimeNs].join(":");
    const store = "a".repeat(64);
    const entries = Array.from({ length: 2500 }, (_, i) => ({ name: "cookie-" + i, value: "fixture", domain: ".example.test", path: "/", secure: true, httpOnly: true }));
    const destination = { identity: async () => store, held: async (stored) => stored.map((_, position) => position), prepare: async (set) => set.map((_, position) => ({ position, signature: store })),
      recover: async () => [], apply: async (set) => ({ set: set.map((_, position) => ({ position, digest: "b".repeat(64) })), removed: [] }) };
    await receiveSafariCookies("fixture", stamp, entries, destination);
    cookieStoreAt(19001, store);
    const file = readdirSync(join(process.env.HOME, ".local/share/browser-harness/webkit/cookie-sync")).find(p => p.endsWith(".json"));
    const readFile = fs.readFileSync, read = fs.readSync;
    let fullReads = 0, headerReads = 0;
    mock.module("node:fs", () => ({ ...fs, readFileSync: (path, ...args) => {
      if (typeof path === "string" && (path.endsWith(file) || path.endsWith(".binarycookies"))) fullReads++;
      return readFile(path, ...args);
    }, readSync: (...args) => { headerReads++; return read(...args); } }));
    const unchanged = await syncSafariCookies("http://127.0.0.1:19001");
    const sourcePath = ${JSON.stringify(file)};
    fs.copyFileSync(sourcePath, sourcePath + ".next");
    fs.renameSync(sourcePath + ".next", sourcePath);
    const next = statSync(sourcePath, { bigint: true });
    const changed = await receiveSafariCookies("fixture", [next.dev,next.ino,next.size,next.mtimeNs,next.ctimeNs].join(":"), entries, destination);
    console.log(JSON.stringify({ unchanged, changed: changed.imported, fullReads, headerReads }));
  `;
  try {
    const child = Bun.spawn([process.execPath, "-e", script], { env: { ...process.env, HOME: home }, stdout: "pipe", stderr: "pipe" });
    const [out, err, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(exit, err).toBe(0);
    expect(JSON.parse(out)).toEqual({ unchanged: { imported: 0, unchanged: true }, changed: 0, fullReads: 1, headerReads: 2 });
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("a bridge that loses its reply leaves ownership provable and cannot race a newer snapshot", async () => {
  const home = mkdtempSync(join(tmpdir(), "bh-cookie-interrupt-"));
  const script = `
    import { readFileSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    import { receiveSafariCookies } from ${JSON.stringify(import.meta.resolve("./safari-cookies.ts"))};
    const path = join(process.env.HOME, "fixture-jar");
    const hash = "b".repeat(64);
    const cookie = { name: "session", value: "synthetic session", domain: ".example.test", path: "/", secure: true, httpOnly: true };
    const read = () => JSON.parse(readFileSync(path, "utf8"));
    const write = (entries) => writeFileSync(path, JSON.stringify(entries));
    const old = process.argv[1] === "old";
    const destination = {
      identity: async () => "a".repeat(64),
      held: async () => [],
      prepare: async (set) => set.map((_, position) => ({ position, signature: hash })),
      recover: async (pending) => pending.flatMap(({ name, signature }, position) => read()[name] === signature ? [{ position, digest: hash }] : []),
      async apply(set, remove) {
        const jar = read();
        if (old) {
          jar.session = hash;
          write(jar);
          console.log("written");
          await Bun.stdin.text();
          throw new Error("lost browser answer");
        }
        for (const row of remove) if (jar[row.name] === row.stored) delete jar[row.name];
        write(jar);
        return { set: [], removed: remove.map((_, position) => position) };
      },
    };
    const receive = (stamp, cookies) => receiveSafariCookies("fixture", stamp, cookies, destination);
    if (old) {
      await receive("1:2:3:1:1", [cookie]).catch(() => {});
    } else {
      const next = await receive("1:2:3:2:2", []);
      const stale = await receive("1:2:3:1:1", [cookie]).then(() => false, (e) => /older/.test(e.message));
      console.log(JSON.stringify({ next, stale, jar: read() }));
    }
  `;
  writeFileSync(join(home, "fixture-jar"), JSON.stringify({ independent: "unowned fixture" }));
  const start = (role: string) => Bun.spawn([process.execPath, "-e", script, role],
    { env: { ...process.env, HOME: home }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const old = start("old");
  const reader = old.stdout.getReader();
  try {
    const signal = await reader.read();
    expect(new TextDecoder().decode(signal.value)).toBe("written\n");
    const next = start("next");
    next.stdin.end();
    old.stdin.end();
    const [out, err, exit, exited] = await Promise.all([new Response(next.stdout).text(), new Response(next.stderr).text(), next.exited, old.exited]);
    expect(exit, err).toBe(0);
    expect(exited).toBe(0);
    expect(JSON.parse(out)).toEqual({ next: { store: "a".repeat(64), imported: 0 }, stale: true, jar: { independent: "unowned fixture" } });
  } finally {
    reader.releaseLock();
    if (old.exitCode === null) { old.kill(); await old.exited; }
    rmSync(home, { recursive: true, force: true });
  }
});

// 11-30: Google's session cookies left Harness Browser while Safari kept
// them, and every import after skipped them as unchanged in Safari, so its
// Google, Notion and Linear stayed signed out.
test("a cookie the browser lost comes back from Safari once its store is checked again, once per Safari value, and one a site replaced stays the site's", async () => {
  const home = mkdtempSync(join(tmpdir(), "bh-cookie-restore-"));
  const source = `
    import { createHash } from "node:crypto";
    import { receiveSafariCookies, recheckSafariCookies } from ${JSON.stringify(import.meta.resolve("./safari-cookies.ts"))};
    const hash = (s) => createHash("sha256").update(s).digest("hex");
    const store = hash("store");
    const cookie = (name) => ({ name, value: "safari " + name, domain: ".example.test", path: "/", secure: true, httpOnly: true });
    const jar = new Map();
    const destination = {
      identity: async () => store,
      held: async (stored) => stored.flatMap(({ name, stored: digest }, position) => jar.has(name) && hash(jar.get(name)) === digest ? [position] : []),
      prepare: async (set) => set.flatMap(({ cookie, previous }, position) => !jar.has(cookie.name) || hash(jar.get(cookie.name)) === previous ? [{ position, signature: hash(cookie.value) }] : []),
      recover: async () => [],
      async apply(set) {
        return { removed: [], set: set.map(({ cookie, signature }, position) => {
          if (!signature) return { position };
          jar.set(cookie.name, cookie.value);
          return { position, digest: hash(cookie.value) };
        }) };
      },
    };
    const rows = [cookie("session"), cookie("rotated")];
    const receive = () => receiveSafariCookies("fixture", "1:2:3:4:4", rows, destination).then(({ store, ...result }) => result);
    const first = await receive();
    jar.delete("session");
    jar.set("rotated", "set by the site");
    const unchecked = await receive();
    await recheckSafariCookies("fixture", store);
    const checked = await receive();
    jar.delete("session");
    await recheckSafariCookies("fixture", store);
    const signedOut = await receive();
    const settled = await receive();
    console.log(JSON.stringify({ first, unchecked, checked, signedOut, settled, jar: Object.fromEntries(jar) }));
  `;
  try {
    const child = Bun.spawn([process.execPath, "-e", source], { env: { ...process.env, HOME: home }, stdout: "pipe", stderr: "pipe" });
    const [out, err, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(exit, err).toBe(0);
    expect(JSON.parse(out)).toEqual({
      first: { imported: 2 }, unchecked: { imported: 0, unchanged: true }, checked: { imported: 1 },
      signedOut: { imported: 0 }, settled: { imported: 0, unchanged: true },
      jar: { rotated: "set by the site" },
    });
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("cookie operations share a kernel lock and the next operation runs after a rejected one", async () => {
  const home = mkdtempSync(join(tmpdir(), "bh-cookie-lock-"));
  const lock = join(home, "store.lock");
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const finished: string[] = [];
  const first = withAsyncFileLock(lock, async () => {
    entered.resolve();
    await release.promise;
    finished.push("failed");
    throw new Error("store did not answer");
  }).catch((error: Error) => error.message);
  const second = withAsyncFileLock(lock, async () => {
    finished.push("recovered");
    return "next";
  });
  try {
    await entered.promise;
    const fd = openSync(lock, "a");
    try { expect(await tryLock(fd)).toBe(false); } finally { closeSync(fd); }
    expect(finished).toEqual([]);
    release.resolve();
    expect(await first).toBe("store did not answer");
    expect(await second).toBe("next");
    expect(finished).toEqual(["failed", "recovered"]);
  } finally {
    release.resolve();
    await Promise.allSettled([first, second]);
    rmSync(home, { recursive: true, force: true });
  }
});
