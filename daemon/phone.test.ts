import { afterEach, beforeEach, expect, mock, setSystemTime, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as phone from "./phone.ts";
import * as telegram from "./telegram.ts";

// Every alert to the user's phone goes through phone.ts, which holds them to
// six an hour across every process. Telegram is a fake that records each
// line, or fails while failing says so.

let dir = "";
let sent: string[] = [];
let failing = false;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "safari-phone-"));
  sent = [];
  failing = false;
  spyOn(phone, "dataFile").mockImplementation((name) => join(dir, name));
  spyOn(telegram, "sendTelegram").mockImplementation(async (line) => {
    if (failing) throw new telegram.AlertNotSent("Telegram did not take the message: no route to host");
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

test("an alert Telegram fails to take gives back its place in the hour", async () => {
  failing = true;
  await expect(phone.alert("alert 0")).rejects.toThrow("Telegram did not take the message");
  failing = false;
  for (let i = 1; i <= 6; i++) await phone.alert(`alert ${i}`);
  expect(sent).toHaveLength(6);
});

test("a failed reservation never releases another alert started in the same millisecond", async () => {
  const now = Date.UTC(2026, 8, 28, 12);
  setSystemTime(now);
  failing = true;
  await expect(phone.alert("failed")).rejects.toThrow("Telegram did not take the message");
  failing = false;
  await phone.alert("first");
  setSystemTime(now + 1);
  for (let i = 0; i < 5; i++) await phone.alert(`sent ${i}`);
  await expect(phone.alert("one too many")).rejects.toThrow("the most it may");
  expect(sent).toHaveLength(6);
});

test("a failed confirmation of delivery still counts against the cap", async () => {
  const send = spyOn(telegram, "sendTelegram").mockRejectedValueOnce(new Error("delivery confirmation timed out"));
  await expect(phone.alert("may have been sent")).rejects.toThrow("delivery confirmation timed out");
  for (let i = 1; i < 6; i++) await phone.alert(`sent ${i}`);
  await expect(phone.alert("one too many")).rejects.toThrow("the most it may");
  expect(send).toHaveBeenCalledTimes(6);
});

test("separate alert processes cannot both take the last place in the same hour", async () => {
  for (let i = 0; i < 5; i++) await phone.alert(`sent ${i}`);
  const program = `
    import { spyOn } from "bun:test";
    import * as phone from ${JSON.stringify(new URL("./phone.ts", import.meta.url).href)};
    import * as telegram from ${JSON.stringify(new URL("./telegram.ts", import.meta.url).href)};
    const dir = ${JSON.stringify(dir)};
    spyOn(phone, "dataFile").mockImplementation((name) => dir + "/" + name);
    spyOn(telegram, "sendTelegram").mockImplementation(async () => console.log("sent"));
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
