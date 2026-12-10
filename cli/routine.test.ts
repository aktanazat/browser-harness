import { afterAll, expect, test } from "bun:test";
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codeHash } from "../daemon/codehash.ts";
import { watchOwner } from "../daemon/owner.ts";

// `browser routine run` starts omp, and omp starts the browser MCP server for
// the model's calls. Here omp is a stand-in in the scratch home: it runs the
// MCP server as omp does, makes the calls its prompt lists, then prints the
// summary a model would end with. The daemon is a fake that answers every
// call but one at tab 99.
const REPO = realpathSync(join(import.meta.dir, ".."));
const TYPED = "typed-in-words-7731";
const daemon = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    if (new URL(req.url).pathname === "/health") return Response.json({ ok: true, code: codeHash(REPO), root: REPO });
    const { args }: { args: { tab?: number } } = await req.json();
    return args.tab === 99 ? Response.json({ ok: false, error: "no tab 99" }) : Response.json({ ok: true, value: { ok: true } });
  },
});
afterAll(() => daemon.stop(true));

const home = mkdtempSync(join(tmpdir(), "routine-cli-"));
const routines = join(home, ".local", "share", "browser-harness", "routines");
mkdirSync(routines, { recursive: true });
mkdirSync(join(home, ".bun", "bin"), { recursive: true });
writeFileSync(join(home, "omp.ts"), `
const prompt = Bun.argv.at(-1)!.slice(1);
await Bun.write(prompt + ".argv", JSON.stringify(Bun.argv.slice(2)));
const input: unknown = JSON.parse(await Bun.file(prompt).text());
if (!Array.isArray(input)) {
  const gate = input as { gate: string };
  await fetch(gate.gate, { headers: { "x-worker-pid": String(process.pid) } });
  console.log("The scheduled task finished.");
  process.exit(0);
}
const calls = input as { name: string; arguments: Record<string, unknown> }[];
const mcp = Bun.spawn([process.execPath, ${JSON.stringify(join(REPO, "daemon", "mcp.ts"))}], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
const lines = mcp.stdout.pipeThrough(new TextDecoderStream()).getReader();
let buf = "";
for (const [i, params] of calls.entries()) {
  mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: i + 1, method: "tools/call", params }) + "\\n");
  mcp.stdin.flush();
  while (!buf.includes("\\n")) buf += (await lines.read()).value;
  buf = buf.slice(buf.indexOf("\\n") + 1);
}
mcp.stdin.end();
await mcp.exited;
console.log("Summary: the model's closing words.");
`);
writeFileSync(join(home, ".bun", "bin", "omp"), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(home, "omp.ts"))} "$@"\n`);
chmodSync(join(home, ".bun", "bin", "omp"), 0o755);
const launchctlLog = join(home, "launchctl.log");
writeFileSync(join(home, ".bun", "bin", "launchctl"), `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(launchctlLog)}\ncase "$1" in print) exit 1;; *) exit 0;; esac\n`);
chmodSync(join(home, ".bun", "bin", "launchctl"), 0o755);
afterAll(() => rmSync(home, { recursive: true, force: true }));

const clock = join(home, "routine-clock.mjs");
writeFileSync(clock, `
  const Original = Date;
  const now = Number(process.env.ROUTINE_TEST_TIME);
  Date = class extends Original {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  };
`);

function startCommand(args: string[], now?: Date) {
  const preload = now === undefined ? [] : ["--preload", clock];
  return Bun.spawn([process.execPath, ...preload, join(import.meta.dir, "browser.ts"), ...args], {
    env: {
      ...process.env, HOME: home,
      PATH: `${join(home, ".bun", "bin")}:${process.env.PATH ?? ""}`,
      BROWSER_HARNESS_HTTP: `http://127.0.0.1:${daemon.port}`,
      ...(now === undefined ? {} : { ROUTINE_TEST_TIME: String(now.getTime()), TZ: "UTC" }),
    },
    stdout: "pipe", stderr: "pipe",
  });
}

async function command(args: string[], now?: Date): Promise<{ code: number; out: string; err: string }> {
  const p = startCommand(args, now);
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out, err };
}

function routineMeta(name: string): { generation: string; paused?: boolean; pauseReason?: string } {
  return JSON.parse(readFileSync(join(routines, `${name}.json`), "utf8"));
}

function outputLog(out: string): string {
  const path = /log: (.+)$/m.exec(out)?.[1];
  if (!path) throw new Error(`routine returned no log: ${out}`);
  return readFileSync(path, "utf8");
}

async function addScript(name: string): Promise<string> {
  const path = join(home, `${name}.js`);
  writeFileSync(path, `console.log("script ran:", DRY)`);
  const added = await command(["routine", "add", name, "--every", "60", "--script", path]);
  expect(added.code).toBe(0);
  return path;
}

async function run(name: string, calls: unknown[]): Promise<string[]> {
  writeFileSync(join(routines, `${name}.md`), JSON.stringify(calls));
  writeFileSync(join(routines, `${name}.json`), JSON.stringify({ name, schedule: { everyMinutes: 60 }, created: "2026-09-30" }));
  const p = Bun.spawn([process.execPath, join(import.meta.dir, "browser.ts"), "routine", "run", name], {
    env: { ...process.env, HOME: home, BROWSER_HARNESS_HTTP: `http://127.0.0.1:${daemon.port}` },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
  expect(code).toBe(0);
  const log = /log: (.+)$/m.exec(out)?.[1];
  return readFileSync(String(log), "utf8").trimEnd().split("\n");
}

test("a routine's log has a line for each tool call, with its status and time, before the summary, and no typed secret", async () => {
  const lines = await run("calls", [
    { name: "type", arguments: { tab: 1, ref: "Password", text: TYPED } },
    { name: "goto", arguments: { tab: 99, url: "https://portal.example/signin?code=482913&next=home" } },
  ]);
  expect(lines).toHaveLength(3);
  expect(lines[0]).toMatch(/ type .*tab=1 .*ok \d+ ms$/);
  expect(lines[1]).toMatch(/ goto .*tab=99 .*portal\.example.*error \d+ ms$/);
  expect(lines[2]).toBe("Summary: the model's closing words.");
  expect(lines.join("\n")).not.toContain(TYPED);
  expect(lines.join("\n")).not.toContain("482913");
});

test("a routine that makes more calls than the log keeps logs the first ones, says the rest were not, and still ends with its summary", async () => {
  const lines = await run("loop", Array.from({ length: 450 }, () => ({ name: "tabs", arguments: {} })));
  expect(lines.filter((l) => / tabs .*ok \d+ ms$/.test(l)).length).toBeLessThan(450);
  expect(lines).toHaveLength(lines.filter((l) => / tabs /.test(l)).length + 2);
  expect(lines.at(-1)).toBe("Summary: the model's closing words.");
});

test("a completed routine keeps every run log and its whole launchd output", async () => {
  const name = "retention";
  const logs = join(home, "Library/Logs/browser-harness/routines");
  mkdirSync(logs, { recursive: true });
  const old = Array.from({ length: 25 }, (_, i) => `${name}-2020-01-${String(i + 1).padStart(2, "0")}T00-00-00-000Z-1234abcd.log`);
  for (const file of old) writeFileSync(join(logs, file), "past output");
  const output = join(logs, `${name}.launchd.log`);
  const launchd = `${"old line\n".repeat(140000)}newest launchd line\n`;
  writeFileSync(output, launchd);
  await run(name, []);
  expect(old.map(file => existsSync(join(logs, file)))).toEqual(Array(25).fill(true));
  expect(readdirSync(logs).filter(file => file.startsWith(`${name}-`))).toHaveLength(26);
  expect(readFileSync(output, "utf8")).toBe(launchd);
});

test("a model routine runs omp with no time limit of its own", async () => {
  const name = "unlimited-model";
  await run(name, []);
  const argv: string[] = JSON.parse(readFileSync(join(routines, `${name}.md.argv`), "utf8"));
  expect(argv).not.toContain("--max-time");
});

test("a script routine texts the phone everything it printed, past 1,500 characters too", async () => {
  const sent = join(home, "alert-text");
  const tell = join(home, ".local", "bin", "tell-aktan");
  mkdirSync(join(home, ".local", "bin"), { recursive: true });
  writeFileSync(tell, `#!/bin/sh\ncat > ${JSON.stringify(sent)}\n`, { mode: 0o700 });
  try {
    const said = Array.from({ length: 300 }, (_, i) => `line ${i} of what the script found`).join("\n");
    const { code } = await runScript("long-said", `console.log(${JSON.stringify(said)})`, { everyMinutes: 60 }, []);
    expect(code).toBe(0);
    expect(said.length).toBeGreaterThan(1500);
    expect(readFileSync(sent, "utf8")).toBe(`long-said: ${said}\n`);
  } finally { rmSync(tell, { force: true }); }
});

// A script routine runs a saved repl script with no model.
async function runScript(name: string, code: string, schedule: unknown, flags: string[]): Promise<{ code: number; out: string; err: string }> {
  writeFileSync(join(routines, `${name}.js`), code);
  writeFileSync(join(routines, `${name}.json`), JSON.stringify({ name, schedule, created: "2026-10-07" }));
  const p = Bun.spawn([process.execPath, join(import.meta.dir, "browser.ts"), "routine", "run", name, ...flags], {
    env: { ...process.env, HOME: home, BROWSER_HARNESS_HTTP: `http://127.0.0.1:${daemon.port}` },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, exit] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code: exit, out, err };
}

test("a script routine's practice run (--dry) runs the script with DRY true", async () => {
  const { code, out } = await runScript("practice", `console.log("dry:", DRY)`, { everyMinutes: 60 }, ["--dry"]);
  expect(code).toBe(0);
  const log = /log: (.+)$/m.exec(out)?.[1];
  expect(readFileSync(String(log), "utf8").trim()).toBe("dry: true");
});

test("a routine set for one day that launchd starts on another day runs nothing", async () => {
  const { code, out } = await runScript("missed", `console.log("ran")`, { at: { hour: 6, minute: 36 }, on: { year: 2020, month: 1, day: 1 } }, ["--scheduled"]);
  expect(code).toBe(1);
  expect(out).toContain("missed did not run");
  expect(existsSync(join(home, "Library", "Logs", "browser-harness", "routines", "missed.last"))).toBe(false);
});

test("an earlier occurrence of a dated schedule leaves it loaded for the intended year", async () => {
  const name = "dated-next-year";
  const generation = "next-year";
  const plist = join(home, "Library", "LaunchAgents", `at.aktan.browser-harness.routine.${name}.plist`);
  mkdirSync(join(home, "Library", "LaunchAgents"), { recursive: true });
  writeFileSync(plist, "synthetic launchd job");
  writeFileSync(join(routines, `${name}.js`), 'console.log("the intended run")');
  writeFileSync(join(routines, `${name}.json`), JSON.stringify({
    name, generation, created: "2030-01-01",
    schedule: { at: { hour: 9, minute: 0 }, on: { year: 2031, month: 1, day: 17 } },
  }));
  const args = ["routine", "run", name, "--scheduled", "--generation", generation];
  const early = await command(args, new Date("2030-01-17T09:00:00Z"));
  expect(existsSync(plist)).toBe(true);
  expect(routineMeta(name).generation).toBe(generation);
  expect(early.out).not.toContain("log:");
  expect(early.code).toBe(0);
  const due = await command(args, new Date("2031-01-17T09:00:00Z"));
  expect(due.code).toBe(0);
  expect(outputLog(due.out).split("\n")[0]).toBe("the intended run");
  expect(existsSync(plist)).toBe(false);
  expect(routineMeta(name).paused).toBe(true);
});

test("adding a dated routine does not keep the Mac awake until its run", async () => {
  const name = "future-during-sleep";
  const path = join(home, `${name}.js`);
  const holdFile = join(home, "power-hold-attempt");
  const caffeinate = join(home, ".bun", "bin", "caffeinate");
  writeFileSync(path, 'console.log("ran after wake")');
  writeFileSync(caffeinate, `#!/bin/sh\nprintf '%s\\n' "$*" > "${holdFile}"\n`, { mode: 0o700 });
  const added = await command(["routine", "add", name, "--at", "09:00", "--on", "2031-01-17", "--script", path], new Date("2030-01-17T09:00:00Z"));
  expect(added).toMatchObject({ code: 0, err: "" });
  expect(routineMeta(name)).not.toHaveProperty("awake");
  expect(existsSync(holdFile)).toBe(false);
  const late = await command(["routine", "run", name, "--scheduled", "--generation", routineMeta(name).generation], new Date("2031-01-17T12:00:00Z"));
  expect(late.code).toBe(0);
  expect(outputLog(late.out).split("\n")[0]).toBe("ran after wake");
});

test("selecting the default browser leaves an already-open reader its original complete file", async () => {
  const file = join(home, ".local", "share", "browser-harness", "browser.json");
  const installed = join(home, ".local", "share", "browser-harness", "current", "daemon");
  mkdirSync(installed, { recursive: true });
  writeFileSync(join(installed, "main.ts"), "");
  writeFileSync(file, '{"marker":"preserve"}');
  const reader = openSync(file, "r");
  try {
    const selected = await command(["mode", "safari"]);
    expect(JSON.parse(readFileSync(reader, "utf8"))).toEqual({ marker: "preserve" });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ marker: "preserve", mode: "safari" });
    expect({ code: selected.code, err: selected.err }).toEqual({ code: 0, err: "" });
  } finally {
    closeSync(reader);
    rmSync(file, { force: true });
  }
});

// Under -q a failed run printed nothing at all, its failure with the rest
// (Tools.md, 10-16): its one line on stderr says why.
test("a routine run that fails under -q prints its one line on stderr and nothing else", async () => {
  const { code, out, err } = await runScript("missed-quiet", `console.log("ran")`, { at: { hour: 6, minute: 36 }, on: { year: 2020, month: 1, day: 1 } }, ["--scheduled", "-q"]);
  expect({ code, out }).toEqual({ code: 1, out: "" });
  expect(err.trimEnd().split("\n")).toEqual([expect.stringMatching(/^error: exit 1: missed-quiet did not run: it was set to run /)]);
});

test("pause survives a new CLI process, blocks manual and scheduled runs, and resume rejects the old queued schedule", async () => {
  await addScript("pausable");
  const before = routineMeta("pausable").generation;
  expect((await command(["routine", "pause", "pausable"])).code).toBe(0);
  const list = await command(["routine", "list", "--json"]);
  const rows: { name: string; paused: boolean }[] = JSON.parse(list.out);
  expect(rows.find((row) => row.name === "pausable")?.paused).toBe(true);
  const manual = await command(["routine", "run", "pausable", "--dry"]);
  expect(manual.code).toBe(1);
  expect(manual.out).toContain("is paused");
  const queued = await command(["routine", "run", "pausable", "--scheduled", "--generation", before, "--dry"]);
  expect(queued.code).toBe(1);
  expect(queued.out).not.toContain("log:");
  expect((await command(["routine", "resume", "pausable"])).code).toBe(0);
  const stale = await command(["routine", "run", "pausable", "--scheduled", "--generation", before, "--dry"]);
  expect(stale.code).toBe(1);
  expect(stale.out).toContain("schedule changed");
  const current = await command(["routine", "run", "pausable", "--scheduled", "--generation", routineMeta("pausable").generation, "--dry"]);
  expect(current.code).toBe(0);
  expect(outputLog(current.out).trim()).toBe("script ran: true");
});

test("removing then reusing a name does not let an old queued schedule run the replacement", async () => {
  await addScript("replaced");
  const old = routineMeta("replaced").generation;
  expect((await command(["routine", "remove", "replaced"])).code).toBe(0);
  const removed = await command(["routine", "run", "replaced", "--scheduled", "--generation", old, "--dry"]);
  expect(removed.code).toBe(1);
  expect(removed.out).toContain("no routine named");
  await addScript("replaced");
  const stale = await command(["routine", "run", "replaced", "--scheduled", "--generation", old, "--dry"]);
  expect(stale.code).toBe(1);
  expect(stale.out).toContain("schedule changed");
  const manual = await command(["routine", "run", "replaced", "--dry"]);
  expect(manual.code).toBe(0);
  expect(outputLog(manual.out).trim()).toBe("script ran: true");
});

test.each([false, true])("scheduled invocations cannot overlap a task after wrapper death=%s", async (killWrapper) => {
  const entered = Promise.withResolvers<number>();
  const release = Promise.withResolvers<Response>();
  let requests = 0;
  const gate = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req) {
      requests++;
      entered.resolve(Number(req.headers.get("x-worker-pid")));
      return requests === 1 ? release.promise : new Response("continue");
    },
  });
  writeFileSync(join(routines, "single.md"), JSON.stringify({ gate: `http://127.0.0.1:${gate.port}` }));
  writeFileSync(join(routines, "single.json"), JSON.stringify({ name: "single", schedule: { everyMinutes: 60 }, created: "2026-10-22", generation: "selected-schedule" }));
  const first = startCommand(["routine", "run", "single"]);
  const firstOutput = new Response(first.stdout).text();
  const firstError = new Response(first.stderr).text();
  let childExited: Promise<void> | undefined;
  try {
    const child = await Promise.race([entered.promise, first.exited.then((code) => { throw new Error(`routine exited before its task started: ${code}`); })]);
    childExited = new Promise<void>((resolve) => watchOwner(child, resolve));
    if (killWrapper) {
      first.kill("SIGKILL");
      expect(await first.exited).toBeGreaterThan(0);
    }
    const second = await command(["routine", "run", "single", "--scheduled", "--generation", "selected-schedule"]);
    expect(second.code).toBe(1);
    expect(second.out).toContain("already running");
    expect(requests).toBe(1);
    release.resolve(new Response("continue"));
    await childExited;
    await first.exited;
    if (killWrapper) {
      const recovered = await command(["routine", "run", "single"]);
      expect(recovered.code).toBe(0);
      expect(outputLog(recovered.out).trim()).toBe("The scheduled task finished.");
      expect(requests).toBe(2);
    } else {
      expect(outputLog(await firstOutput).trim()).toBe("The scheduled task finished.");
    }
  } finally {
    release.resolve(new Response("continue"));
    await first.exited;
    await childExited;
    gate.stop(true);
  }
  expect(await firstError).toBe("");
}, 15_000);

test("pause lets an active scheduled model finish and resume never interrupts it", async () => {
  const name = "draining-model";
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<Response>();
  let requests = 0;
  const endpoint = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch() {
      requests++;
      entered.resolve();
      return requests === 1 ? release.promise : new Response("continue");
    },
  });
  expect((await command(["routine", "add", name, "--every", "60", "continue"])).code).toBe(0);
  writeFileSync(join(routines, `${name}.md`), JSON.stringify({ gate: `http://127.0.0.1:${endpoint.port}` }));
  const generation = routineMeta(name).generation;
  const first = startCommand(["routine", "run", name, "--scheduled", "--generation", generation]);
  const stdout = new Response(first.stdout).text();
  const stderr = new Response(first.stderr).text();
  try {
    await Promise.race([entered.promise, first.exited.then((code) => { throw new Error(`routine ended before its task started: ${code}`); })]);
    const priorCommands = readFileSync(launchctlLog, "utf8");
    expect((await command(["routine", "pause", name])).code).toBe(0);
    expect(routineMeta(name).paused).toBe(true);
    expect(routineMeta(name).generation).not.toBe(generation);
    // launchctl removal terminates its active job and remaining process group.
    // This stand-in records commands without touching any launchd service.
    expect(readFileSync(launchctlLog, "utf8")).toBe(priorCommands);
    const earlyResume = await command(["routine", "resume", name]);
    expect(earlyResume.code).toBe(1);
    expect(earlyResume.err).toContain("is running");
    expect(readFileSync(launchctlLog, "utf8")).toBe(priorCommands);
    expect(routineMeta(name).paused).toBe(true);
    const overlap = await command(["routine", "run", name, "--scheduled", "--generation", generation]);
    expect(overlap.code).toBe(1);
    expect(overlap.out).toContain("already running");
    expect(requests).toBe(1);
    release.resolve(new Response("continue"));
    expect(await first.exited).toBe(0);
    expect(outputLog(await stdout)).toContain("The scheduled task finished.");
    expect(await stderr).toBe("");
    const paused = await command(["routine", "run", name, "--scheduled", "--generation", generation]);
    expect(paused.code).toBe(1);
    expect(paused.out).toContain("is paused");
    expect((await command(["routine", "resume", name])).code).toBe(0);
    const resumed = routineMeta(name);
    expect(resumed.paused).toBe(false);
    expect(resumed.generation).not.toBe(generation);
    const installed = readFileSync(join(home, "Library", "LaunchAgents", `at.aktan.browser-harness.routine.${name}.plist`), "utf8");
    expect(installed).toContain(`<string>${resumed.generation}</string>`);
    const stale = await command(["routine", "run", name, "--scheduled", "--generation", generation]);
    expect(stale.code).toBe(1);
    expect(stale.out).toContain("schedule changed");
    const current = await command(["routine", "run", name, "--scheduled", "--generation", resumed.generation]);
    expect(current.code).toBe(0);
    expect(requests).toBe(2);
  } finally {
    release.resolve(new Response("continue"));
    await first.exited;
    await Promise.all([stdout, stderr]);
    endpoint.stop(true);
  }
}, 15_000);

// A routine added before browser do was removed continued a saved session;
// its stored files stay, and it fails at once instead of starting omp.
test("a routine that continued a browser do session pauses without running and keeps its files", async () => {
  const name = "legacy-session";
  let requests = 0;
  const endpoint = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { requests++; return new Response("continue"); } });
  try {
    expect((await command(["routine", "add", name, "--every", "60", "continue"])).code).toBe(0);
    const prompt = join(routines, `${name}.md`);
    writeFileSync(prompt, JSON.stringify({ gate: `http://127.0.0.1:${endpoint.port}` }));
    const meta = routineMeta(name);
    writeFileSync(join(routines, `${name}.json`), JSON.stringify({ ...meta, session: { id: "abc12345", created: "2026-10-01T00:00:00.000Z", host: "local", model: "saved-model", baseUrl: "http://127.0.0.1:1/v1" } }));
    const run = await command(["routine", "run", name, "--scheduled", "--generation", meta.generation]);
    expect(run.code).toBe(1);
    expect(run.out).toContain("browser do is gone");
    expect(requests).toBe(0);
    expect(routineMeta(name).paused).toBe(true);
    expect(existsSync(prompt)).toBe(true);
    const resume = await command(["routine", "resume", name]);
    expect(resume.code).toBe(1);
    expect(resume.err).toContain("browser do is gone");
  } finally { endpoint.stop(true); }
});
