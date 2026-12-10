import { afterEach, beforeEach, expect, mock, setSystemTime, spyOn, test } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as phone from "./phone.ts";
import * as tell from "./tell-aktan.ts";

// Every alert to the user's phone goes through phone.ts, which holds them to
// six an hour across every process. The fake phone helper records each line.

let dir = "";
let sent: string[] = [];
let failing = false;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "safari-phone-"));
  sent = [];
  failing = false;
  spyOn(phone, "dataFile").mockImplementation((name) => join(dir, name));
  spyOn(tell, "sendAlert").mockImplementation(async (line) => {
    if (failing) throw new tell.AlertNotSent("the phone did not take the message: no route to host");
    sent.push(line);
  });
});
afterEach(() => {
  mock.restore();
  setSystemTime();
  rmSync(dir, { recursive: true, force: true });
});

test("the harness alerts the user's phone at most six times an hour; the seventh waits until the first is an hour old", async () => {
  const start = Date.UTC(2026, 8, 28, 12);
  for (let i = 0; i < 6; i++) {
    setSystemTime(start + i * 60_000);
    await phone.alert(`alert ${i}`);
  }
  setSystemTime(start + 30 * 60_000);
  // the agent learns when it may alert again
  await expect(phone.alert("alert 6")).rejects.toThrow(/\b30 min\b/);
  setSystemTime(start + 60 * 60_000);
  await phone.alert("alert 6");
  expect(sent).toEqual(["alert 0", "alert 1", "alert 2", "alert 3", "alert 4", "alert 5", "alert 6"]);
});

test("a confirmed non-send gives back its place in the hour", async () => {
  failing = true;
  await expect(phone.alert("alert 0")).rejects.toThrow("the phone did not take the message");
  failing = false;
  for (let i = 1; i <= 6; i++) await phone.alert(`alert ${i}`);
  expect(sent).toHaveLength(6);
});

test("a failed alert's reason is kept whole for status and doctor, past 200 characters too", async () => {
  spyOn(tell, "alertsOff").mockReturnValue(undefined);
  const why = `the phone did not take the message: ${"a long reason from the helper ".repeat(20)}end`;
  spyOn(tell, "sendAlert").mockRejectedValueOnce(new tell.AlertNotSent(why));
  await expect(phone.alert("alert")).rejects.toThrow("end");
  expect(phone.alertHealth()).toMatchObject({ on: true, lastFailed: why });
});

test("the alert log keeps every line, however old", async () => {
  const now = Date.UTC(2026, 11, 1, 12);
  const old = Array.from({ length: 105 }, (_, i) => JSON.stringify({ id: `old-${i}`, at: now - 2 * 3_600_000, pid: 99 })).join("\n") + "\n";
  appendFileSync(join(dir, "alerts.jsonl"), old);
  setSystemTime(now);
  await phone.alert("new");
  expect(readFileSync(join(dir, "alerts.jsonl"), "utf8")).toStartWith(old);
});

test("a failed reservation never releases another alert started in the same millisecond", async () => {
  const now = Date.UTC(2026, 8, 28, 12);
  setSystemTime(now);
  failing = true;
  await expect(phone.alert("failed")).rejects.toThrow("the phone did not take the message");
  failing = false;
  await phone.alert("first");
  setSystemTime(now + 1);
  for (let i = 0; i < 5; i++) await phone.alert(`sent ${i}`);
  await expect(phone.alert("one too many")).rejects.toThrow("the most it may");
  expect(sent).toHaveLength(6);
});

test("a failed confirmation of delivery still counts against the cap", async () => {
  const send = spyOn(tell, "sendAlert").mockRejectedValueOnce(new Error("delivery confirmation timed out"));
  await expect(phone.alert("may have been sent")).rejects.toThrow("delivery confirmation timed out");
  for (let i = 1; i < 6; i++) await phone.alert(`sent ${i}`);
  await expect(phone.alert("one too many")).rejects.toThrow("the most it may");
  expect(send).toHaveBeenCalledTimes(6);
});

test("only a confirmed launchd delivery establishes unattended alert readiness", async () => {
  spyOn(tell, "alertsOff").mockReturnValue(undefined);
  const previous = process.env.XPC_SERVICE_NAME;
  const previousLauncher = process.env.BROWSER_HARNESS_LAUNCHD;
  const now = Date.UTC(2026, 11, 1, 12);
  setSystemTime(now);
  try {
    delete process.env.XPC_SERVICE_NAME;
    delete process.env.BROWSER_HARNESS_LAUNCHD;
    await phone.alert("terminal fixture");
    expect(phone.alertHealth()).toEqual({ on: true, lastAt: now });
    process.env.BROWSER_HARNESS_LAUNCHD = "at.aktan.browser-harness.daemon.webkit";
    await phone.alert("launchd fixture");
    expect(phone.alertHealth()).toEqual({ on: true, lastAt: now, launchdAt: now });
    appendFileSync(join(dir, "alerts.jsonl"), JSON.stringify({ id: "interrupted-legacy", at: now + 1, pid: 1234 }) + "\n");
    expect(phone.alertHealth()).toEqual({ on: true, lastAt: now + 1, launchdAt: now });
    appendFileSync(join(dir, "alerts.jsonl"), JSON.stringify({ id: "interrupted-fixture", at: now + 2, pid: 1234, confirmable: true }) + "\n");
    expect(phone.alertHealth()).toEqual({ on: true, lastAt: now + 2, launchdAt: now, lastFailed: "no delivery confirmation was recorded", lastUnconfirmed: true });
    // Past 100 old lines, launchdAt still comes from a launchd confirmation older than an hour.
    const oldLines = Array.from({ length: 105 }, (_, i) => JSON.stringify({ id: `old-${i}`, at: now - 2 * 3_600_000, pid: 99, failed: true, error: "old" })).join("\n") + "\n";
    appendFileSync(join(dir, "alerts.jsonl"), oldLines);
    setSystemTime(now + 2 * 3_600_000);
    delete process.env.BROWSER_HARNESS_LAUNCHD;
    await phone.alert("after old lines");
    expect(phone.alertHealth()).toEqual({ on: true, lastAt: now + 2 * 3_600_000, launchdAt: now });
  } finally {
    if (previous === undefined) delete process.env.XPC_SERVICE_NAME;
    else process.env.XPC_SERVICE_NAME = previous;
    if (previousLauncher === undefined) delete process.env.BROWSER_HARNESS_LAUNCHD;
    else process.env.BROWSER_HARNESS_LAUNCHD = previousLauncher;
  }
});

test("separate alert processes cannot both take the last place in the same hour", async () => {
  for (let i = 0; i < 5; i++) await phone.alert(`sent ${i}`);
  const program = `
    import { spyOn } from "bun:test";
    import * as phone from ${JSON.stringify(new URL("./phone.ts", import.meta.url).href)};
    import * as tell from ${JSON.stringify(new URL("./tell-aktan.ts", import.meta.url).href)};
    const dir = ${JSON.stringify(dir)};
    spyOn(phone, "dataFile").mockImplementation((name) => dir + "/" + name);
    spyOn(tell, "sendAlert").mockImplementation(async () => console.log("sent"));
    console.log("ready");
    await new Response(Bun.stdin.stream()).text();
    try { await phone.alert("synthetic"); }
    catch (error) { console.log(error.message.includes("the most it may") ? "limited" : error.message); }
  `;
  const children = Array.from({ length: 6 }, () => Bun.spawn([process.execPath, "-e", program], { stdin: "pipe", stdout: "pipe", stderr: "pipe" }));
  const output = children.map((child) => child.stdout.pipeThrough(new TextDecoderStream()).getReader());
  try {
    expect(await Promise.all(output.map((stream) => stream.read()))).toEqual(children.map(() => ({ value: "ready\n", done: false })));
    for (const child of children) child.stdin.end();
    const results = await Promise.all(output.map(async (stream) => {
      let text = "";
      for (;;) {
        const next = await stream.read();
        if (next.done) return text.trim();
        text += next.value;
      }
    }));
    expect(results.sort()).toEqual(["limited", "limited", "limited", "limited", "limited", "sent"]);
    expect(await Promise.all(children.map((child) => child.exited))).toEqual(children.map(() => 0));
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill();
    await Promise.all(children.map((child) => child.exited));
  }
});
