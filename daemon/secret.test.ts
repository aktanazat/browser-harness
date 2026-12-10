import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bridge } from "./bridge.ts";
import { invoke } from "./call.ts";
import { CALLER_TOOLS } from "./caller.ts";
import { connect } from "./fake-safari.ts";
import { recent } from "./journal.ts";
import { callTool as mcpCall } from "./mcp-tools.ts";
import { watched } from "./mission.ts";
import * as daemonRpc from "./rpc.ts";
import { tabSecrets } from "./redact.ts";
import { callTool } from "./tools.ts";

// A stand-in page that keeps what each type put in its field, shows shown
// when read, takes a login, and whose request log and own script repeat
// the code, as USCIS's code field repeated it in its name (09-30); and a
// daemon port that records each call as the daemon does (mission.ts).
// CUT_NET is the request log with the code cut, and a longer number
// holding its digits whole.
const CODE = "402913";
const fields: unknown[] = [];
let shown = "";
const selections = new Map<string, { text: string } | { error: string }>();
const answers: Record<string, unknown> = {
  netRead: { entries: [{ url: "https://my.example/verify", t: 1, body: `{"code":"${CODE}","case":"1${CODE}"}` }] },
  evalPage: { ok: true, result: `Secure Verification Code required ${CODE}` },
  fillLogin: { ok: true, filled: ["password"] },
};
const CUT_NET = { entries: [{ url: "https://my.example/verify", t: 1, body: `{"code":"...","case":"1${CODE}"}` }] };
const APPROVED_ORIGIN = "https://my.example";
let targetOrigin = APPROVED_ORIGIN;
connect({
  send(data: string) {
    const { id, op, args } = JSON.parse(data) as { id: string; op: string; args: unknown[] };
    const ask = op === "relay" ? String(args[1]) : op;
    const known = Object.hasOwn(answers, ask);
    if (ask === "typeApprovedSecret" && (args[2] as unknown[])[2] !== targetOrigin) {
      queueMicrotask(() => bridge.handleMessage(JSON.stringify({ id, error: "the approved fill origin does not match", failure: { code: "stale_view", effect: "none" } })));
      return;
    }
    if (op === "relay" && ask !== "extract" && !known) fields.push(args[2]);
    const options = op === "relay" && ask === "extract" ? (args[2] as { selector?: string }[])[0] : undefined;
    const selection = options?.selector === undefined ? { text: shown } : selections.get(options.selector) ?? { error: "source selector matches 0 elements, not one" };
    const value = ask === "extract" ? { title: "Your code", url: "https://mail.example/1", ...selection } : known ? answers[ask] : op === "relay" ? { ok: true, kept: true } : [];
    queueMicrotask(() => bridge.handleMessage(JSON.stringify(ask === "extract" && "error" in selection ? { id, error: selection.error } : { id, value })));
  },
  close() {},
});
afterEach(() => {
  mock.restore();
  fields.length = 0;
  tabSecrets.clear();
  selections.clear();
  shown = "";
  targetOrigin = APPROVED_ORIGIN;
});
const watchedPort = () => spyOn(daemonRpc, "rpc").mockImplementation((tool: string, args: Record<string, unknown> = {}, model = false) => watched(process.pid, tool, args, () => callTool(tool, args, model)));

// Until 12-09 the Gmail look stopped after 3 pages of 20, and a code had 30 s to come whatever the caller set.
test("Harness Browser types a recent Gmail code through Workspace, past 3 pages, and never returns its digits", async () => {
  const home = await mkdtemp(join(tmpdir(), "harness-mail-"));
  const calls: string[] = [];
  const daemon = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const { tool, args } = await req.json() as { tool: string; args: { texts?: string[] } };
    calls.push(tool);
    return Response.json({ ok: true, value: tool === "info" ? { url: "https://example.test/verify" } :
      tool === "keep_secret" && args.texts?.[0] === CODE ? {} : null });
  } });
  try {
    await writeFile(join(home, "gws"), `#!/usr/bin/env bun
const [flag, account, service, users, resource, method, params, json] = Bun.argv.slice(2);
const query = JSON.parse(json);
if ([flag, account, service, users, resource, params, query.userId].join(" ") !== "--account personal gmail users messages --params me") process.exit(1);
if (method === "list") {
  if (!/^from:example[.]test after:[0-9]+$/.test(query.q)) process.exit(1);
  const page = Number(query.pageToken ?? 0);
  console.log(JSON.stringify(page < 5 ? { nextPageToken: String(page + 1), messages: page === 0 ? [{ id: "old" }, { id: "other" }] : [] } : { messages: [{ id: "correct" }] }));
} else {
  const id = query.id;
  const data = (html) => ({ data: Buffer.from(html).toString("base64url") });
  const part = (html) => ({ mimeType: "text/html", body: data(html) });
  console.log(JSON.stringify({
    internalDate: String(Date.now() - (id === "old" ? 150000 : id === "other" ? 1 : 2000)),
    payload: { mimeType: "multipart/mixed", headers: [
      { name: "From", value: id === "other" ? "Example <sender@example.invalid>" : "Example <sender@example.test>" },
      { name: "Subject", value: "Your verification code" },
    ], parts: [
      part("Enter this code: <strong>" + (id === "correct" ? "${CODE}" : "123456") + "</strong>."),
      { mimeType: "text/plain", filename: "attachment.txt", body: data("Code: 999999") },
    ] },
  }));
}
`, { mode: 0o700 });
    const proc = Bun.spawn([process.execPath, "-e", `
      import { typeSecret } from "./daemon/secret.ts";
      const result = await typeSecret({ tab: 7, text: "{{code}}", secret: "mail" }, false,
        async (value) => { if (value !== "${CODE}") throw new Error("wrong code typed"); return { ok: true }; });
      console.log(JSON.stringify(result));
    `], {
      cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe", timeout: 4000,
      env: { HOME: home, PATH: `${home}:${process.env.PATH}`, BROWSER_HARNESS_MODE: "webkit", BROWSER_HARNESS_HTTP: `http://127.0.0.1:${daemon.port}` },
    });
    const [out, err, status] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect({ status, err }).toEqual({ status: 0, err: "" });
    expect(JSON.parse(out)).toEqual({ ok: true, typed: "code, 6 chars", source: "mail from sender@example.test" });
    expect(calls).toEqual(["info", "keep_secret"]);
    const quick = Bun.spawn([process.execPath, "-e", `
      import { typeSecret } from "./daemon/secret.ts";
      try { await typeSecret({ tab: 7, text: "{{code}}", secret: "mail", sender: "nobody.example", codeMs: 0 }, false, async () => ({ ok: true })); }
      catch (e) { console.log(e.message); }
    `], {
      cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe", timeout: 4000,
      env: { HOME: home, PATH: `${home}:${process.env.PATH}`, BROWSER_HARNESS_MODE: "webkit", BROWSER_HARNESS_HTTP: `http://127.0.0.1:${daemon.port}` },
    });
    const said = await new Response(quick.stdout).text();
    expect(said).toContain("came in Gmail in 0 s");
    expect(said).toContain("call type again to keep waiting (codeMs sets how long)");
  } finally {
    daemon.stop(true);
    await rm(home, { recursive: true });
  }
});

// An emailed code: the times, counts, years, and digits run into a word
// (Gmail's "recentdata" after Delta's footer, 09-29) around it are not codes.
test("secret page types the one code tab from shows, and the code comes back nowhere", async () => {
  shown = `Inbox 339 · Today, 16:24\nEnter this code: ${CODE}\n© 1999-2026 PayPal\nAtlanta, GA 30320-6001\n\n481516recentdata`;
  watchedPort();
  const result = await invoke("type", { tab: 6001, ref: "1", text: "{{code}}", secret: "page", from: 6002 }, true);
  expect(result).toEqual({ ok: true, kept: true, typed: "code, 6 chars" });
  expect(fields).toEqual([["1", CODE, { append: false, secret: true }]]);
  expect(JSON.stringify(recent(500))).not.toContain(CODE);
});

test("a page showing two codes types neither, and names neither", async () => {
  shown = `Old code: 118822\nNew code: ${CODE}`;
  watchedPort();
  const typed = invoke("type", { tab: 6001, ref: "1", text: "{{code}}", secret: "page", from: 6002 }, true);
  await expect(typed).rejects.toThrow("tab 6002 shows 2 codes, not one");
  await typed.catch((e: Error) => expect(e.message).not.toContain(CODE));
  expect(fields).toEqual([]);
});

// 10-02: a print view opened by the wrong id showed Gmail's deleted-thread
// page, and type put its footer's year into TikTok's code field.
test("a page whose only number is its copyright year types nothing", async () => {
  shown = "Konversation gelöscht\n© 2026 Google – Gmail-Startseite – Datenschutzerklärung";
  watchedPort();
  await expect(invoke("type", { tab: 6001, ref: "1", text: "{{code}}", secret: "page", from: 6002 }, true)).rejects.toThrow("tab 6002 shows 0 codes, not one");
  expect(fields).toEqual([]);
});

// Threaded reset emails must not require deleting older messages to select
// the intended code. The extension boundary supplies the selected subtree.
const SECRET_TOOLS = ["type", "real_input"];
function watchSecretTyping() {
  watchedPort();
  spyOn(CALLER_TOOLS.real_input, "run").mockImplementation(async (a) => {
    fields.push(a);
    return { ok: true, kept: true };
  });
}
const secretArgs = (tool: string, from_selector: string) => ({
  tab: 6001, ref: "1", text: "{{code}}", secret: "page", from: 6002, from_selector,
  ...(tool === "real_input" ? { do: "type" } : {}),
});

test.each(SECRET_TOOLS)("%s types only the selected email's code from a two-code thread and keeps it secret", async (tool) => {
  shown = `Old code: 118822\nNew code: ${CODE}`;
  selections.set("#current-email", { text: `Enter this code: ${CODE}` });
  watchSecretTyping();
  const result = await invoke(tool, secretArgs(tool, "#current-email"), true);
  expect(result).toEqual({ ok: true, kept: true, typed: "code, 6 chars" });
  expect(fields).toEqual(tool === "type" ? [["1", CODE, { append: false, secret: true }]] : [{ tab: 6001, ref: "1", do: "type", text: CODE }]);
  expect(await callTool("net", { tab: 6001 })).toEqual(CUT_NET);
  expect(await callTool("eval", { tab: 6001, expression: "document.title", page: true })).toEqual({ ok: true, result: "Secure Verification Code required ..." });
  expect(JSON.stringify(recent(500))).not.toContain(CODE);
  expect(JSON.stringify(recent(500))).not.toContain("118822");
});

test.each(SECRET_TOOLS)("%s refuses two codes inside the selected email without naming or typing either", async (tool) => {
  shown = `Enter this code: ${CODE}`;
  selections.set("#current-email", { text: `Old code: 118822\nNew code: ${CODE}` });
  watchSecretTyping();
  const typed = invoke(tool, secretArgs(tool, "#current-email"));
  await expect(typed).rejects.toThrow("shows 2 codes, not one");
  await typed.catch((e: Error) => {
    expect(e.message).not.toContain(CODE);
    expect(e.message).not.toContain("118822");
  });
  expect(fields).toEqual([]);
});

test.each(SECRET_TOOLS)("%s refuses a missing selected email instead of typing the whole-page code", async (tool) => {
  shown = `Enter this code: ${CODE}`;
  watchSecretTyping();
  await expect(invoke(tool, secretArgs(tool, "#missing-email"))).rejects.toThrow("source selector matches 0 elements, not one");
  expect(fields).toEqual([]);
});

test.each(SECRET_TOOLS)("%s refuses an empty selected email instead of typing the whole-page code", async (tool) => {
  shown = `Enter this code: ${CODE}`;
  selections.set("#current-email", { text: "" });
  watchSecretTyping();
  await expect(invoke(tool, secretArgs(tool, "#current-email"))).rejects.toThrow("shows 0 codes, not one");
  expect(fields).toEqual([]);
});

test.each(SECRET_TOOLS)("%s refuses an empty source selector instead of typing the whole-page code", async (tool) => {
  shown = `Enter this code: ${CODE}`;
  watchSecretTyping();
  await expect(invoke(tool, secretArgs(tool, ""))).rejects.toThrow("from_selector");
  expect(fields).toEqual([]);
});

// GEICO's emailed codes are 6 capital letters and digits ("56625F", 09-30);
// such a run with no word code beside it is a policy or order number.
test("a code of letters and digits is typed when the page calls it a code, and one elsewhere is not a code", async () => {
  shown = "Your GEICO Verification Code\nUse this code to verify it's you: 5F9E8E\nRef A1B2C3\n© 2026 GEICO";
  watchedPort();
  const result = await invoke("type", { tab: 6001, ref: "1", text: "{{code}}", secret: "page", from: 6002 }, true);
  expect(result).toEqual({ ok: true, kept: true, typed: "code, 6 chars" });
  expect(fields).toEqual([["1", "5F9E8E", { append: false, secret: true }]]);
});

// A field that ignores scripted typing (GEICO's code box, 09-30) takes the
// code only from the real keyboard.
test("{{code}} in real_input's text types the code the page shows with the real keyboard, and the code comes back nowhere", async () => {
  shown = `Enter this code: ${CODE}`;
  watchedPort();
  const typed: unknown[] = [];
  spyOn(CALLER_TOOLS.real_input, "run").mockImplementation(async (a) => {
    typed.push(a);
    return { ok: true };
  });
  await invoke("real_input", { tab: 6001, ref: "1", type: "{{code}}", secret: "page", from: 6002 }, true);
  expect(typed).toEqual([{ tab: 6001, ref: "1", do: "type", text: CODE }]);
  expect(await callTool("net", { tab: 6001 })).toEqual(CUT_NET);
});

// USCIS named its code field by a label that repeats the code, and a
// snapshot printed it (09-30); a page's request log and its own script can
// hold it too. The email tab still gives it, for a second try.
test("a code typed as a secret is cut from what its tab answers after, the request log and page script too, and the email tab still gives it", async () => {
  shown = `Enter this code: ${CODE}`;
  watchedPort();
  await invoke("type", { tab: 6003, ref: "1", text: "{{code}}", secret: "page", from: 6002 }, true);
  expect(await callTool("net", { tab: 6003 })).toEqual(CUT_NET);
  expect(await callTool("eval", { tab: 6003, expression: "document.title", page: true })).toEqual({ ok: true, result: "Secure Verification Code required ..." });
  expect(await invoke("type", { tab: 6003, ref: "1", text: "{{code}}", secret: "page", from: 6002 }, true)).toEqual({ ok: true, kept: true, typed: "code, 6 chars" });
});

const envArgs = { tab: 6001, ref: "1", text: "x", secret: "env" };
const approved = { origin: APPROVED_ORIGIN, value: CODE };
test("an approved environment value is bound to the top-level site's origin and stays out of replies", async () => {
  watchSecretTyping();
  targetOrigin = "https://different.example.test";
  await expect(invoke("type", envArgs, true, false, approved)).rejects.toThrow("the approved fill origin does not match");
  expect(fields).toEqual([]);
  targetOrigin = APPROVED_ORIGIN;
  expect(await invoke("type", envArgs, true, false, approved)).toEqual({ ok: true, kept: true, typed: "secret, 6 chars" });
  expect(fields).toEqual([["1", CODE, APPROVED_ORIGIN, { append: false, secret: true }]]);
  expect(await callTool("net", { tab: 6001 })).toEqual(CUT_NET);
  expect(JSON.stringify(recent(500))).not.toContain(CODE);
});

test("native typing and MCP cannot read the command's environment value", async () => {
  watchSecretTyping();
  await expect(invoke("type", envArgs, true, false, approved)).resolves.toMatchObject({ ok: true, typed: "secret, 6 chars" });
  fields.length = 0;
  await expect(invoke("type", { ...envArgs, append: true }, true, false, approved)).rejects.toThrow("cannot append");
  await expect(invoke("real_input", { ...envArgs, do: "type" }, true, false, approved)).rejects.toThrow("secret");
  await expect(mcpCall("type", envArgs)).rejects.toThrow("requires a direct local browser type call");
  expect(fields).toEqual([]);
});

test("a text an agent types as a secret itself is cut from what its tab answers after", async () => {
  await callTool("type", { tab: 6004, ref: "1", text: CODE, secret: true });
  expect(await callTool("net", { tab: 6004 })).toEqual(CUT_NET);
});
