import { afterEach, expect, jest, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bridge } from "./bridge.ts";
import { connect } from "./fake-safari.ts";
import { runAs } from "./owner.ts";
import { HarnessError, rateLimited } from "./failures.ts";
import { PACE_TOOL } from "./pace.ts";
import { ReplSession, type ReplResult } from "./repl.ts";
import { urlMatch } from "./receipt.ts";
import { callTool } from "./tools.ts";
import { BrowserMemory } from "./browser-memory.ts";
import { BROWSER_NAME } from "./front.ts";

const BLOCKED = "this page's security policy blocks eval; use snapshot or extract";
const WEBKIT = "Refused to evaluate a string as JavaScript because 'unsafe-eval' is not an allowed source of script in the following Content Security Policy directive: \"script-src 'self'\".";

// A session over a stand-in Safari with one tab, 7, on a page whose policy
// refuses code in its own world; the extension's world runs it. calls holds
// every tool call the session made.
function session(refusal: "thrown" | "returned" = "thrown") {
  const calls: [string, Record<string, unknown>][] = [];
  const invoke = async (tool: string, args: Record<string, unknown>): Promise<unknown> => {
    calls.push([tool, args]);
    if (tool === "open") return { id: 7, url: String(args.url), title: "Example" };
    if (tool === "tabs") return { tabs: [{ id: 7, url: "https://example.com/", title: "Example" }] };
    if (tool === "tab_metadata") return [{ requested: 7, state: "open", full: true, tab: { id: 7, url: "https://example.com/", title: "Example" } }];
    if (tool === "eval" && args.page && refusal === "thrown") throw new HarnessError("eval_compile_refused", BLOCKED);
    if (tool === "eval" && args.page) return { error: WEBKIT, failure: { code: "eval_compile_refused", effect: "none" } };
    if (tool === "eval") return { result: "extension" };
    if (tool === "snapshot") return { url: "https://example.com", title: "Example", snapshot: 'heading "Example"', truncated: false };
    return { ok: true };
  };
  return { repl: new ReplSession("test", { cwd: mkdtempSync(join(tmpdir(), "repl-test-")), invoke }), calls };
}

test.each([
  ["after a top-level await", "const t = await Promise.resolve(2)\nreturn t * 21"],
  ["with no await", "const t = 6\nreturn t * 7"],
])("a script's top-level return prints its value, %s", async (_, code) => {
  expect(await session().repl.run(code)).toEqual({ output: "42" });
});

test("a REPL locator refuses several options without selecting the first one", async () => {
  const { repl, calls } = session();
  const rejected = await repl.run("await openTab('https://example.com/'); await page.locator('select').selectOption(['red', 'blue']);");
  expect(rejected).toMatchObject({ error: expect.stringContaining("no options were selected"), failure: { effect: "none" } });
  expect(calls.filter(([tool]) => tool === "select")).toEqual([]);
  expect(await repl.run("await page.locator('select').selectOption(['red']);")).not.toHaveProperty("error");
  expect(calls.filter(([tool]) => tool === "select")).toMatchObject([["select", { option: "red" }]]);
});

test("a REPL refresh uses only its held tabs and keeps unanswered pages until they are confirmed closed", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "repl-refresh-"));
  const probes: unknown[] = [];
  let state: "open" | "unanswered" | "closed" = "open";
  const repl = new ReplSession("refresh", { cwd, invoke: async (tool, args) => {
    if (tool === "open") return { id: 7, url: args.url };
    if (tool !== "tab_metadata") throw new Error(`unexpected ${tool}`);
    probes.push(args.ids);
    return [{ requested: 7, state, ...(state === "open" ? { full: true, tab: { id: 7, url: "https://fixture.test/next?field=kept#part" } } : {}) }];
  } });
  try {
    await repl.run("await openTab('https://fixture.test/first');");
    expect((await repl.run("page.url()")).output).toBe("https://fixture.test/next?field=kept#part");
    state = "unanswered";
    expect((await repl.run("page.url()")).output).toBe("https://fixture.test/next?field=kept#part");
    state = "closed";
    await repl.run("null");
    expect(repl.tabs).toEqual([]);
    expect(probes).toEqual([[7], [7], [7]]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test.each(["thrown", "returned"] as const)("page.evaluate on a page whose policy refuses eval answers from the extension's world (refusal %s)", async (refusal) => {
  const { repl } = session(refusal);
  expect(await repl.run("await openTab('https://example.com')\nawait page.evaluate(() => document.title)")).toEqual({ output: "extension" });
});

test("page.evaluate does not rerun code after a runtime policy error", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "repl-eval-refusal-"));
  let writes = 0;
  try {
    const repl = new ReplSession("eval", { cwd, invoke: async (tool, args) => {
      if (tool === "open") return { id: 7, url: args.url };
      if (tool === "tabs") return { tabs: [] };
      if (tool === "eval") {
        writes++;
        if (args.page === true) throw new Error("Content Security Policy refused a later operation");
        return { result: "ran again" };
      }
      throw new Error(`unexpected ${tool}`);
    } });
    const result = await repl.run("const p = await openTab('https://example.test/'); await p.evaluate(() => document.title)");
    expect(result).toMatchObject({ error: expect.stringContaining("refused a later operation"), failure: { effect: "possibly_effected" } });
    expect(writes).toBe(1);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("a popup wait does not attach an unrelated tab that appears during the wait", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "repl-popup-"));
  let arrived = false;
  try {
    const repl = new ReplSession("popup", { cwd, invoke: async (tool, args) => {
      if (tool === "open") return { id: 7, url: args.url };
      if (tool === "tabs") return { tabs: [{ id: 7 }, ...(arrived ? [{ id: 8, url: "https://other.example.test/" }] : [])] };
      if (tool === "click") { arrived = true; return { ok: true }; }
      if (tool === "popup_wait") return [];
      throw new Error(`unexpected ${tool}`);
    } });
    const result = await repl.run("const p = await openTab('https://example.test/'); const [w] = await Promise.all([p.waitForEvent('popup', {timeout: 1100}), p.click('Open')]); w.id");
    expect(result.error).toContain("no browser-reported popup");
    expect(repl.tabs.map((tab) => tab.id)).toEqual([7]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("an unconfirmed click cannot return another task's completed download", async () => {
  const home = mkdtempSync(join(tmpdir(), "repl-download-"));
  try {
    const script = `
      import { mkdirSync, writeFileSync } from "node:fs";
      import { ReplSession } from ${JSON.stringify(new URL("./repl.ts", import.meta.url).href)};
      import { HarnessError } from ${JSON.stringify(new URL("./failures.ts", import.meta.url).href)};
      const downloads = process.env.HOME + "/Downloads";
      mkdirSync(downloads);
      const repl = new ReplSession("download", { cwd: process.env.HOME, invoke: async (tool, args) => {
        if (tool === "open") return { id: 7, url: args.url };
        if (tool === "tabs") return { tabs: [] };
        if (tool !== "download") throw new Error("unexpected " + tool);
        writeFileSync(downloads + "/independent.txt", "Other task's file");
        throw new HarnessError("effect_unknown", "the click started no download the page could see");
      } });
      const result = await repl.run("const p = await openTab('https://example.test/'); const [file] = await Promise.all([p.waitForEvent('download'), p.click('Export')]); file.suggestedFilename()");
      console.log(JSON.stringify(result));
    `;
    const proc = Bun.spawnSync([process.execPath, "-e", script], { env: { ...process.env, HOME: home }, stdout: "pipe", stderr: "pipe" });
    expect({ exitCode: proc.exitCode, stderr: proc.stderr.toString() }).toEqual({ exitCode: 0, stderr: "" });
    expect(JSON.parse(proc.stdout.toString())).toMatchObject({ failure: { code: "effect_unknown" }, error: expect.stringContaining("the click started no download") });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// On 10-16 `const page = await openTab(url)` failed with "undefined is not
// an object (evaluating 'page.evaluate')": the transpiler hoists the
// declaration to `var page`, which read undefined over a global accessor.
test.each(["const", "let", "var"])("a script that declares page with %s over openTab's page uses it, and the next script still has it", async (decl) => {
  const { repl } = session();
  expect(await repl.run(`${decl} page = await openTab('https://example.com')\nawait page.evaluate(() => document.title)`)).toEqual({ output: "extension" });
  expect(await repl.run("page.url()")).toEqual({ output: "https://example.com/" });
});

// x is the X site global, and `const x = ...` read undefined the same way.
test("a script that declares a site global's name has its own value, in that script and the next", async () => {
  const { repl } = session();
  expect(await repl.run("const x = 5\nx")).toEqual({ output: "5" });
  expect(await repl.run("x * 2")).toEqual({ output: "10" });
});

// On 10-19 a paginated fetch began `let cursor;` and started from the cursor
// the previous call left, mid-list: the transpiler hoists the declaration to
// `var cursor`, and a var declared again keeps its value.
test.each(["let", "var"])("a script that declares a name with %s and no value starts it undefined, whatever an earlier script left in it", async (decl) => {
  const { repl } = session();
  await repl.run(`${decl} x = 5`);
  expect(await repl.run(`${decl} x; x`)).toEqual({ output: "" });
});


const saved: string[] = [];
afterEach(() => {
  for (const path of saved.splice(0)) rmSync(path, { force: true });
});

// Until 12-09 output past 10,000 characters came back as its first 2,000
// and a file.
test("a run's output past 10,000 characters comes back whole", async () => {
  const r = await session().repl.run("console.log('a'.repeat(6_000))\nconsole.log('b'.repeat(6_000))");
  expect(r.output).toBe(`${"a".repeat(6_000)}\n${"b".repeat(6_000)}`);
});

// Until 12-09 a failed run kept 8 lines of its output and of its error.
test("a failed run's output and its error come back whole, past 8 lines too", async () => {
  const r = await session().repl.run("for (let i = 0; i < 20; i++) console.log(`line ${i}`)\nthrow new Error(Array.from({ length: 12 }, (_, i) => `boom ${i}`).join('\\n'))");
  expect(r.output).toBe(Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n"));
  expect(r.error).toStartWith(`Error: ${Array.from({ length: 12 }, (_, i) => `boom ${i}`).join("\n")}`);
});

test("a printed value comes back whole: a list past 500 items, a string past 100,000 characters, nesting past 8 levels", async () => {
  const r = await session().repl.run("({ list: Array.from({ length: 600 }, (_, i) => i), text: 'x'.repeat(100_005), deep: { a: { b: { c: { d: { e: { f: { g: { h: { i: 'bottom' } } } } } } } } } })");
  expect(r.output).toContain("599");
  expect(r.output).not.toContain("more item");
  expect(r.output).toContain(`'${"x".repeat(100_005)}'`);
  expect(r.output).toContain("i: 'bottom'");
});

// On 10-22 getTab(745000) failed "getTab is not defined", and
// researchFinalTab.snapshot() "is not a function".
test.each([
  ["a global", "getTab(745000)", "hint: did you mean getTabs?"],
  ["a page's method", "await openTab('https://example.com')\nawait page.screenshoot()", "hint: did you mean page.screenshot()?"],
  ["a page's method on what is not a page", "const row = { id: 7 }\nawait row.snapshot()", "hint: row is not a page; openTab(url) or attachBrowserTab(id) gives one, with snapshot()"],
])("a name a script got wrong, %s, gets its nearest", async (_, code, hint) => {
  expect((await session().repl.run(code)).error).toEndWith(hint);
});

test("page.snapshot reads the page as snapshot(page) does", async () => {
  const { repl } = session();
  expect(await repl.run("await openTab('https://example.com')\nconst snap = await page.snapshot()\nsnap.tree")).toEqual({ output: "title: Example\nurl: https://example.com\nheading \"Example\"" });
});

// A script filters a tree's lines, and output past 10,000 characters is
// saved for grep: a line it keeps names where its link goes.
test("a script's tree gives every link's address, not the ref of a line that gave it", async () => {
  const invoke = async (tool: string, args: Record<string, unknown>): Promise<unknown> => {
    if (tool === "open") return { id: 7, url: "https://news.example/", title: "News" };
    if (tool === "snapshot") return { url: "https://news.example/", title: "News", truncated: false, snapshot: `[3] link "2 hours ago" /item?id=1\n[4] link "30 comments" ${args.everyAddress === true ? "/item?id=1" : "=[3]"}` };
    return { ok: true };
  };
  const repl = new ReplSession("test", { cwd: mkdtempSync(join(tmpdir(), "repl-test-")), invoke });
  expect(await repl.run("const news = await openTab('https://news.example/')\nconst { tree } = await snapshot(news)\ntree.split('\\n').find((line) => line.includes('30 comments'))")).toEqual({ output: '[4] link "30 comments" /item?id=1' });
});

test("page.fill types the text into the target it names", async () => {
  const { repl, calls } = session();
  await repl.run("await openTab('https://example.com')\nawait page.fill('#email', 'a@b.c')");
  expect(calls.filter(([tool]) => tool === "type")).toEqual([["type", { tab: 7, ref: "#email", text: "a@b.c" }]]);
});

// 10-02: an emailed code typed from a script waited 30 s for a text
// message, its source dropped; and a day picker's option 15 was clicked as
// ref 15, the page's language menu.
test("locator.type passes where its {{code}} comes from to the type tool", async () => {
  const { repl, calls } = session();
  await repl.run("await openTab('https://example.com')\nawait page.locator('10').type('{{code}}', { secret: 'page', from: 9 })");
  expect(calls.filter(([tool]) => tool === "type")).toEqual([["type", { tab: 7, ref: "10", text: "{{code}}", append: true, secret: "page", from: 9 }]]);
});

test("a getByRole name of digits names that text, not the ref of that number", async () => {
  const { repl, calls } = session();
  await repl.run("await openTab('https://example.com')\nawait page.getByRole('option', { name: '15' }).click()");
  expect(calls.filter(([tool]) => tool === "click")).toEqual([["click", { tab: 7, ref: "text=15" }]]);
});

// The guide gives page.extract(selector), and a selector passed so was
// dropped: the whole page came back as if it were the part asked for.
test("page.extract reads only the part its selector names", async () => {
  const { repl, calls } = session();
  await repl.run("await openTab('https://example.com')\nawait page.extract('h1')");
  expect(calls.filter(([tool]) => tool === "extract")).toEqual([["extract", { tab: 7, selector: "h1" }]]);
});

// A script's actions dropped the next step their answers carried (what to
// try when the page ignored or refused a click), so on 10-02 an agent
// scripting TikTok's sign-up saw none of it.
test("a script's action that came back with a next step prints it as a hint, once", async () => {
  const invoke = async (tool: string, args: Record<string, unknown>): Promise<unknown> => {
    if (tool === "open") return { id: 7, url: String(args.url), title: "Sign up" };
    if (tool === "click") return { ok: true, effect: { added: 1 }, next: "do this step once with real_input" };
    return { ok: true };
  };
  const repl = new ReplSession("test", { cwd: mkdtempSync(join(tmpdir(), "repl-test-")), invoke });
  expect(await repl.run("await openTab('https://example.com')\nawait page.click('#next')\nawait page.click('#next')")).toEqual({ output: "hint: do this step once with real_input" });
});

afterEach(() => jest.useRealTimers());


// Repeated sleep guidance must not turn one result into many hint lines.
test("a script with repeated sleep guidance prints one hint line", async () => {
  jest.useFakeTimers();
  // A page that never goes quiet, on a Safari slow to answer: its waits
  // hold 30 s, then 40 s, then 70 s.
  const holds = [30_000, 40_000, 70_000];
  connect({
    send(data: string) {
      const { id, op, args } = JSON.parse(data);
      if (op === "relay" && args[1] === "wait") jest.advanceTimersByTime(holds.shift() ?? 30_000);
      queueMicrotask(() => bridge.handleMessage(JSON.stringify(op === "relay" ? { id, value: { found: true } } : { id, error: `no ${op} here` })));
    },
    close() {},
  });
  const owner = 110;
  const invoke = async (tool: string, args: Record<string, unknown>, model?: boolean): Promise<unknown> => {
    if (tool === "open") return { id: 7, url: String(args.url), title: "Example" };
    if (tool === "wait") return runAs(owner, () => callTool(tool, args, model));
    return { ok: true };
  };
  const repl = new ReplSession("test", { cwd: mkdtempSync(join(tmpdir(), "repl-test-")), invoke });
  await runAs(owner, () => callTool("wait", { tab: 7, ms: 30_000 }, true));
  const result = await repl.run("await openTab('https://example.com')\nfor (let i = 0; i < 2; i++) await page.waitForTimeout(30_000)");
  expect(result.output.split("\n").filter((line) => line.trim().length > 0)).toEqual([expect.stringMatching(/^hint: \S/)]);
});

// On 09-30 (01a0f14c) waitForURL('**/apply/frm?<id>') ran out its 30 s on
// that very address: the glob was read as text the url must contain.
test.each([
  ["** crosses slashes", "**/apply/frm?ebbbc633-1226", true],
  ["* stops at a slash", "*/apply/frm?ebbbc633-1226", false],
  ["the glob covers the whole url", "**/apply/frm", false],
  ["{} gives choices and * the rest of a part", "https://apply.example.edu/apply/{form,frm}?*", true],
  ["text without a wildcard is still enough when the url contains it", "/apply/frm?ebbbc633", true],
  ["a bar is literal text, not two alternatives", "apply|frm", false],
])("page.waitForURL with a string: %s", async (_, pattern, met) => {
  const arrived = "https://apply.example.edu/apply/frm?ebbbc633-1226";
  let waits = 0;
  const invoke = async (tool: string, args: Record<string, unknown>): Promise<unknown> => {
    if (tool === "open") return { id: 7, url: String(args.url), title: "Awards and Honors" };
    if (tool === "wait") {
      waits++;
      return { found: urlMatch(arrived, String(args.url)), url: arrived };
    }
    if (tool === "info") return { url: arrived, title: "Awards and Honors", ready: "complete" };
    return { ok: true };
  };
  const repl = new ReplSession("test", { cwd: mkdtempSync(join(tmpdir(), "repl-test-")), invoke });
  const r = await repl.run(`await openTab('https://apply.example.edu/apply/frm?ebbbc633-1226')\nawait page.waitForURL(${JSON.stringify(pattern)}, { timeout: 300 })`);
  expect(r.error ?? "").toMatch(met ? /^$/ : /did not match/);
  expect(waits).toBe(1);
});

test("load state, visibility, and regular-expression waits are observed once and report the new address", async () => {
  const waited: Record<string, unknown>[] = [];
  const reached = "https://fixture.test/Ready?changed=yes#part";
  const repl = new ReplSession("wait-events", { cwd: tmpdir(), invoke: async (tool, args) => {
    if (tool === "open") return { id: 7, url: args.url };
    if (tool === "wait") {
      waited.push(args);
      return { found: args.ready === true || args.visible === "role=button[name=\"Continue\"]" || typeof args.url === "string" && urlMatch(reached, args.url) };
    }
    if (tool === "info") return { url: reached, title: "Ready", ready: "complete" };
    throw new Error(`unexpected ${tool}`);
  } });
  const result = await repl.run(`await openTab("https://fixture.test/first");
    await page.waitForLoadState();
    await page.locator('role=button[name="Continue"]').waitFor();
    await page.waitForURL(/ready\\?changed=yes#/i);
    page.url();`);
  expect(result).toEqual({ output: reached });
  expect(waited).toMatchObject([{ ready: true }, { visible: 'role=button[name="Continue"]' }, { url: "/ready\\?changed=yes#/i" }]);
});

test("waitForURL rechecks the current address after a redirect and takes one reading with a zero timeout", async () => {
  const done = "https://fixture.test/arrived";
  const redirected = "https://fixture.test/redirected";
  let reads = 0;
  let waited = 0;
  const repl = new ReplSession("url-redirected", { cwd: tmpdir(), invoke: async (tool, args) => {
    if (tool === "open") return { id: 7, url: args.url };
    if (tool === "wait") { waited++; return { found: true }; }
    if (tool === "info") return { url: ++reads === 1 ? redirected : done };
    throw new Error(`unexpected ${tool}`);
  } });
  expect(await repl.run(`await openTab("${redirected}"); await page.waitForURL("arrived"); page.url();`)).toEqual({ output: done });
  expect(waited).toBe(2);
  expect(await repl.run(`await page.waitForURL("arrived", { timeout: 0 }); page.url();`)).toEqual({ output: done });
  expect(waited).toBe(2);
  expect(reads).toBe(3);
});

// On 09-30 (01a0f14c) a named session attached a tab its agent had opened:
// the tab list, which cuts a tab not the caller's to origin and path, gave
// page.url() without the query the page's own info carried.
test("attachBrowserTab starts page.url() at the tab's full address, query included", async () => {
  const invoke = async (tool: string): Promise<unknown> => {
    if (tool === "tabs") return { tabs: [{ id: 7, url: "https://apply.example.edu/apply/frm", title: "Awards" }] };
    if (tool === "info") return { url: "https://apply.example.edu/apply/frm?ebbbc633-1226", title: "Awards and Honors", ready: "complete" };
    return { ok: true };
  };
  const repl = new ReplSession("test", { cwd: mkdtempSync(join(tmpdir(), "repl-test-")), invoke });
  expect(await repl.run("const p = await attachBrowserTab(7)\np.url()")).toEqual({ output: "https://apply.example.edu/apply/frm?ebbbc633-1226" });
});

// On 10-05 a page attached from the user's tab began each later script at
// the tab list's cut address, its query gone.
test("a page attached from a tab this session did not open keeps its full address in the next script", async () => {
  const invoke = async (tool: string): Promise<unknown> => {
    if (tool === "tabs") return { tabs: [{ id: 7, url: "https://apply.example.edu/apply/frm", title: "Awards" }] };
    if (tool === "info") return { url: "https://apply.example.edu/apply/frm?ebbbc633-1226", title: "Awards and Honors", ready: "complete" };
    return { ok: true };
  };
  const repl = new ReplSession("test", { cwd: mkdtempSync(join(tmpdir(), "repl-test-")), invoke });
  await repl.run("await attachBrowserTab(7)");
  expect(await repl.run("page.url()")).toEqual({ output: "https://apply.example.edu/apply/frm?ebbbc633-1226" });
});

// Addresses of an AWS event sign-up on 10-05: the event's link went to
// Cvent's sign-on, which sent the tab on to AWS's sign-in; after it came
// Cvent's form, whose Submit moved the page within its document to the
// confirmation.
const EVENT = "https://events.builder.aws.com/YxNrnq";
const SIGN_ON = "https://login.app.cvent.com/en-US/sign-on?transferId=1cb7926e";
const SIGN_IN = "https://us-east-1.signin.aws/platform/d-9067642ac7/login?workflowStateHandle=4203ba48";
const REGISTER = "https://events.builder.aws.com/event/74dc7afc/register?eventId=74dc7afc";
const CONFIRMED = "https://events.builder.aws.com/event/74dc7afc/confirmation?eventId=74dc7afc";

// A session whose tools answer as answers gives; open answers with the
// address asked for, and any other tool with { ok: true }.
function answering(answers: Record<string, unknown>) {
  const invoke = async (tool: string, args: Record<string, unknown>): Promise<unknown> => {
    if (tool in answers) return answers[tool];
    if (tool === "open") return { id: 7, url: String(args.url), title: "AWS Builder Loft" };
    return { ok: true };
  };
  return new ReplSession("test", { cwd: mkdtempSync(join(tmpdir(), "repl-test-")), invoke });
}

test.each([
  ["it loaded another page", SIGN_ON, "await page.click('Continue')", { click: { ok: true, navigated: { url: SIGN_IN, title: "Amazon Web Services" } } }, SIGN_IN],
  ["it moved the page within its document", REGISTER, "await page.click('Submit')", { click: { ok: true, effect: { url: CONFIRMED, changed: 3 } } }, CONFIRMED],
  ["a script it ran in the page loaded another page", SIGN_ON, "await page.evaluate(() => document.forms[0].submit())", { eval: { result: null, navigated: { url: SIGN_IN, title: "Amazon Web Services" } } }, SIGN_IN],
])("page.url() is the address an action's answer says the page went to: %s", async (_, start, step, answers, address) => {
  expect(await answering(answers).run(`await openTab(${JSON.stringify(start)})\n${step}\npage.url()`)).toEqual({ output: address });
});

// On 10-05 goto answered with Cvent's sign-on, the first page it loaded,
// and the page went on to AWS's sign-in.
test.each([
  ["a snapshot of the page", "await snapshot(page)", { snapshot: { url: SIGN_IN, title: "Amazon Web Services", snapshot: "", truncated: false } }],
  ["an extract of the page", "await page.extract()", { extract: { url: SIGN_IN, title: "Amazon Web Services", text: "" } }],
  ["a waitForSelector that missed", "await page.waitForSelector('#email', { timeout: 100 }).catch(() => {})", { wait: { ok: true, found: false, waitedMs: 100, url: SIGN_IN, title: "Amazon Web Services" } }],
])("after a goto, page.url() is the address %s gave", async (_, step, answers) => {
  const repl = answering({ goto: { url: SIGN_ON, title: "Login" }, ...answers });
  expect(await repl.run(`await openTab(${JSON.stringify(EVENT)})\nawait page.goto(${JSON.stringify(EVENT)})\n${step}\npage.url()`)).toEqual({ output: SIGN_IN });
});

// On 10-05 three scripts printed page.url() after page.waitForTimeout and
// got where the page had been: Cvent's sign-on after a goto, AWS's sign-in
// after its Continue, and the form after its Submit, while a snapshot
// right after showed AWS's sign-in, the form, and the confirmation. A
// wait's answer says nothing of where the tab is.
test.each([
  ["page.waitForTimeout", "await page.waitForTimeout(10_000)"],
  ["page.waitForSelector", "await page.waitForSelector('h1')"],
  ["locator.waitFor", "await page.locator('h1').waitFor()"],
  ["page.waitForChange", "await page.waitForChange()"],
])("after %s, page.url() is where the page is, though the wait's answer gave no address", async (_, wait) => {
  const repl = answering({
    wait: { ok: true, found: true, waitedMs: 120 },
    element: true,
    info: { url: CONFIRMED, title: "Confirmation - Multimodal Agent Workflows", ready: "complete" },
  });
  expect(await repl.run(`await openTab(${JSON.stringify(REGISTER)})\n${wait}\npage.url()`)).toEqual({ output: CONFIRMED });
});


// On 10-16, with Safari slow after a deploy, a wait on example.com, which
// showed its words all along, read as a miss.
test("a waitForSelector the page gave no answer says whether it appeared is unknown, not that it did not appear", async () => {
  const invoke = async (tool: string, args: Record<string, unknown>): Promise<unknown> => {
    if (tool === "open") return { id: 7, url: String(args.url), title: "Example" };
    if (tool === "wait") return { ok: false, found: false, unanswered: true, waitedMs: 2000 };
    return { ok: true };
  };
  const repl = new ReplSession("test", { cwd: mkdtempSync(join(tmpdir(), "repl-test-")), invoke });
  const { error } = await repl.run("await openTab('https://example.com')\nawait page.waitForSelector('h1', { timeout: 1000 })");
  expect(error).toContain(`the page gave no answer in time (${BROWSER_NAME} or the page is slow), so whether h1 appeared within 1 s is unknown; wait for it again`);
});

// A script after a click or a scroll can rarely name the text to come, so
// it slept: in the two weeks of logs before 10-19, 1,935 s past the sleep
// budget in 19 sessions, whose hint said to wait on text or a selector.
// Until 12-09 a waitForChange without timeout gave up after 10 s.
test("page.waitForChange waits for lines the page did not have, as wait's changed does, and returns them; without timeout, until they come", async () => {
  const asked: Record<string, unknown>[] = [];
  let quiet = 0;
  const invoke = async (tool: string, args: Record<string, unknown>): Promise<unknown> => {
    if (tool === "open") return { id: 7, url: String(args.url), title: "Example" };
    if (tool === "tabs") return { tabs: [{ id: 7, url: "https://example.com/", title: "Example" }] };
    if (tool !== "wait") return { ok: true };
    asked.push(args);
    if (args.ms === 1000 || quiet-- > 0) return { ok: false, found: false, waitedMs: Number(args.ms) };
    return { ok: true, found: true, waitedMs: 400, added: ["Result one", "Result two"] };
  };
  const repl = new ReplSession("test", { cwd: mkdtempSync(join(tmpdir(), "repl-test-")), invoke });
  quiet = 2;
  expect(await repl.run("await openTab('https://example.com')\nawait page.click('More')\nconst lines = await page.waitForChange()\nlines.join(' | ')")).toEqual({ output: "Result one | Result two" });
  expect((await repl.run("await page.waitForChange({ timeout: 1000 })")).error).toContain("nothing new appeared within 1 s");
  expect(asked).toEqual([...Array(3).fill({ tab: 7, changed: true, ms: 30_000 }), { tab: 7, changed: true, ms: 1000 }]);
});

// In the two weeks of logs before 10-19, three scripts took a locator's nth
// match and one its last, which locators lacked. The page counts matches
// (matchesOf in content.js), so each locator names its place in its target.
test("a locator's nth, last, and all name each match by its place, and allTextContents reads every match in one call", async () => {
  const calls: [string, Record<string, unknown>][] = [];
  const invoke = async (tool: string, args: Record<string, unknown>): Promise<unknown> => {
    calls.push([tool, args]);
    if (tool === "open") return { id: 7, url: String(args.url), title: "Booking" };
    if (tool === "element" && args.what === "count") return 3;
    if (tool === "element" && args.what === "texts") return ["9 am", "Noon", "5 pm"];
    return { ok: true };
  };
  const repl = new ReplSession("test", { cwd: mkdtempSync(join(tmpdir(), "repl-test-")), invoke });
  const script = [
    "await openTab('https://example.com')",
    "const slots = page.locator('input[type=radio]')",
    "await slots.nth(2).click()",
    "await slots.last().click()",
    "const all = await slots.all()",
    "const texts = await slots.allTextContents()",
    "all.map((s) => s.target).join(', ') + ': ' + texts.join(', ')",
  ];
  expect(await repl.run(script.join("\n"))).toEqual({ output: "input[type=radio] >> nth=0, input[type=radio] >> nth=1, input[type=radio] >> nth=2: 9 am, Noon, 5 pm" });
  expect(calls.filter(([tool]) => tool === "click")).toEqual([
    ["click", { tab: 7, ref: "input[type=radio] >> nth=2" }],
    ["click", { tab: 7, ref: "input[type=radio] >> nth=-1" }],
  ]);
  expect(calls.filter(([tool]) => tool === "element").map(([, a]) => a.what)).toEqual(["count", "texts"]);
});

// On 10-05 a script waited with page.waitForFunction for a button to show.
test("page.waitForFunction runs the function in the page until it returns something truthy, and returns that", async () => {
  let looks = 0;
  const invoke = async (tool: string, args: Record<string, unknown>): Promise<unknown> => {
    if (tool === "open") return { id: 7, url: String(args.url), title: "Tires" };
    if (tool === "tabs") return { tabs: [{ id: 7, url: "https://example.com/", title: "Tires" }] };
    if (tool === "eval") return { result: ++looks < 3 ? false : args.expression };
    return { ok: true };
  };
  const repl = new ReplSession("test", { cwd: mkdtempSync(join(tmpdir(), "repl-test-")), invoke });
  await repl.run("await openTab('https://example.com')\nawait page.waitForFunction((label) => document.body.innerText.includes(label), 'See price')");
  expect(looks).toBe(3);
  looks = -1e9;
  expect((await repl.run("await page.waitForFunction(() => false, undefined, { timeout: 1000 })")).error).toContain("the function returned nothing truthy within 1 s");
});

// 5 of the 8 "Bun is not defined" in the two weeks of logs before 10-19 came
// from Bun.write, which scripts reach for to save a page's text.
test("Bun.write writes a file, its relative path from the session's folder as fs's are, and returns the bytes written", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "repl-test-"));
  const repl = new ReplSession("test", { cwd, invoke: async () => ({ ok: true }) });
  expect(await repl.run("await Bun.write('notes/today.md', 'héllo')")).toEqual({ output: "6" });
  expect(readFileSync(join(cwd, "notes", "today.md"), "utf8")).toBe("héllo");
});

// 10-22: a script that saved its results with Bun.write had no way to read
// them back in its next run; Bun.file was not defined.
test("Bun.file reads a file by its path from the session's folder, as text or JSON, and says whether one exists", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "repl-test-"));
  mkdirSync(join(cwd, "data"));
  writeFileSync(join(cwd, "data", "people.json"), '{"found":7}');
  const repl = new ReplSession("test", { cwd, invoke: async () => ({ ok: true }) });
  expect(await repl.run("(await Bun.file('data/people.json').json()).found")).toEqual({ output: "7" });
  expect(await repl.run("(await Bun.file('data/people.json').text()).length")).toEqual({ output: "11" });
  expect(await repl.run("await Bun.file('data/missing.json').exists()")).toEqual({ output: "false" });
});

test("imessage.search passes the chat it keeps to the search tool", async () => {
  const { repl, calls } = session();
  await repl.run("await imessage.search('lunch', { chat: 'Mom' })");
  expect(calls.filter(([tool]) => tool === "imessage_search")).toEqual([["imessage_search", { text: "lunch", chat: "Mom" }]]);
});

test("a REPL snapshot preserves its read receipt so the same caller can save after closing the source tab", async () => {
  const directory = mkdtempSync(join(tmpdir(), "repl-research-"));
  const memory = new BrowserMemory({ directory: join(directory, "memory") });
  memory.configure({ researchEnabled: true });
  const source = { url: "https://example.com/research", title: "Public report", body: "The public report describes lithium battery recycling.", partial: true };
  const receipt = memory.holdResearch(source, 123);
  if (!receipt) throw new Error("expected a held source read");
  const invoke = async (tool: string, args: Record<string, unknown>): Promise<unknown> => {
    if (tool === "open") return { id: 7, url: source.url, title: source.title };
    if (tool === "snapshot") return { ...source, snapshot: '- text "The public report describes lithium battery recycling."', memoryReceipt: receipt };
    if (tool === "save_source") return { page: memory.saveResearch(String(args.receipt), 123, String(args.reason)) };
    return { ok: true };
  };
  const repl = new ReplSession("research", { cwd: directory, invoke });
  try {
    const result = await repl.run("const sourceTab=await openTab('https://example.com/research'); const read=await snapshot(sourceTab); await closeTab(sourceTab); await saveSource(read.memoryReceipt.id,'Used the public report.');");
    expect(result.error).toBeUndefined();
    expect(memory.list().pages).toMatchObject([{ observation: "agent_research", url: source.url, partial: true, scope: "public" }]);
  } finally {
    await repl.close();
    memory.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

// A session whose open of slow.example waits until the test lets it
// answer: a run held there passes its time limit, a real 20 ms timer,
// which is what these tests are about.
function heldSession() {
  const gate = Promise.withResolvers<void>();
  const opened: string[] = [];
  const invoke = async (tool: string, args: Record<string, unknown>): Promise<unknown> => {
    if (tool === "tabs") return { tabs: opened.map((url) => ({ id: 7, url })) };
    if (tool !== "open") return { ok: true };
    if (String(args.url).includes("slow.example")) await gate.promise;
    opened.push(String(args.url));
    return { id: 7, url: String(args.url), title: "Example" };
  };
  return { repl: new ReplSession("test", { cwd: mkdtempSync(join(tmpdir(), "repl-test-")), invoke }), gate, opened };
}

// The session's next run once the timed-out run has ended, asked until
// it no longer answers that the run is still running.
async function afterTimedOut(repl: ReplSession, code: string): Promise<ReplResult> {
  const deadline = Date.now() + 5000;
  for (;;) {
    const r = await repl.run(code);
    if (!r.error?.includes("is still running") || Date.now() > deadline) return r;
    const turn = Promise.withResolvers<void>();
    setImmediate(turn.resolve);
    await turn.promise;
  }
}

// On 11-03 a run that timed out kept going, and its console.log came back
// in the next run's answer (AuditSafariHarness-13). Once it has ended, a
// run that changed no page is reported, and the next code runs after its
// report: on 11-28 two reads were dropped after a slow read.
test("a run past its time limit keeps its output out of the next run, which does not run beside it", async () => {
  const { repl, gate } = heldSession();
  const a = await repl.run(`await openTab("https://slow.example/"); console.log("from run A"); "A done"`, 20);
  expect(a.error).toContain("timed out after 0 s");
  const b = await repl.run(`globalThis.bRan = true; "B done"`);
  gate.resolve();
  expect(b.output).not.toContain("from run A");
  expect(b).toMatchObject({ error: expect.stringContaining("is still running"), failure: { effect: "none" } });
  const c = await afterTimedOut(repl, `globalThis.cRan = true; "C done"`);
  expect(c.error).toBeUndefined();
  expect(c.output).toBe("from run A\nA done\n(the run before this one, which passed its time limit, has ended, having changed no page; its output is above. This run's follows.)\nC done");
  expect(await repl.run("`${typeof bRan} ${typeof cRan}`")).toEqual({ output: "undefined boolean" });
});

// Review, 11-29: a click the script never awaited was still in flight when
// its run ended, and the next code ran beside it, or as if the run had
// changed no page.
test("a timed-out run whose unawaited action is still in flight holds the next code until it ends, then reports it", async () => {
  const read = Promise.withResolvers<void>();
  const click = Promise.withResolvers<void>();
  const invoke = async (tool: string, args: Record<string, unknown>): Promise<unknown> => {
    if (tool === "open") return { id: 7, url: String(args.url), title: "Example" };
    if (tool === "tabs") return { tabs: [{ id: 7, url: "https://a.example/" }] };
    if (tool === "click") await click.promise;
    if (tool === "extract") await read.promise;
    return { ok: true };
  };
  const repl = new ReplSession("test", { cwd: mkdtempSync(join(tmpdir(), "repl-test-")), invoke });
  const a = await repl.run(`const p = await openTab("https://a.example/"); p.click("1"); await p.extract(); "A done"`, 20);
  expect(a.error).toContain("timed out");
  read.resolve();
  const b = await repl.run(`globalThis.bRan = true; "B done"`);
  expect(b.error).toContain("is still running");
  click.resolve();
  const c = await afterTimedOut(repl, `globalThis.cRan = true; "C done"`);
  expect(c.error).toContain("it may have changed a page or sent something");
  expect(await repl.run("`${typeof bRan} ${typeof cRan}`")).toEqual({ output: "undefined undefined" });
});

test("a run past its time limit sends no call after it", async () => {
  const { repl, gate, opened } = heldSession();
  await repl.run(`await openTab("https://slow.example/"); await openTab("https://late.example/")`, 20);
  gate.resolve();
  const after = await afterTimedOut(repl, "1");
  // the run's own next turns, had its second open gone out
  for (let turns = 0; turns < 20; turns++) {
    const turn = Promise.withResolvers<void>();
    setImmediate(turn.resolve);
    await turn.promise;
  }
  expect(opened).toEqual(["https://slow.example/"]);
  expect(after.output).toContain("this repl run passed its time limit");
});

// On 11-03 an approved post outlived its run's timeout, and the same
// script run again posted a second time (AuditSafariHarness-22).
test("an approved send still running when its run timed out is not sent again by a rerun", async () => {
  const gate = Promise.withResolvers<void>();
  const posts: string[] = [];
  const invoke = async (tool: string, args: Record<string, unknown>): Promise<unknown> => {
    if (tool === "open") return { id: 1, url: String(args.url) };
    if (tool === "pace") return PACE_TOOL.run(args);
    if (tool !== "eval") return { ok: true };
    const method = [...String(args.expression).matchAll(/\/api\/([\w.]+)/g)].at(-1)?.[1];
    if (method === undefined) return { result: { lastActiveTeamId: "T1", teams: [{ teamId: "T1", name: "Acme", domain: "acme", url: "https://acme.slack.com/", userId: "U1", signedIn: true, lastActive: true }] } };
    await gate.promise;
    posts.push(method);
    return { result: { status: 200, retryAfter: null, text: JSON.stringify({ ok: true, ts: "1.0", channel: "C1" }), truncated: false } };
  };
  const repl = new ReplSession("test", { cwd: mkdtempSync(join(tmpdir(), "repl-test-")), invoke });
  // The draft comes from an earlier run: a draft cannot be approved in the run that made it.
  const drafted = await repl.run("const c = await slack.getClient(); const d = await c.postMessage('C1', 'hello'); d.status");
  expect(drafted.output).toContain("draft");
  const code = "await c.postMessage('C1', 'hello', { approved: d.draftId })";
  const first = await repl.run(code, 20);
  gate.resolve();
  const rerun = await afterTimedOut(repl, code);
  expect(posts).toEqual(["chat.postMessage"]);
  expect(rerun.error).toContain("This code did not run");
  expect(first.failure).toMatchObject({ code: "timeout", effect: "possibly_effected", retryable: false });
});

// A failure inside a run keeps its code, and says nothing happened only
// while no call of the run may have changed a page (AuditSafariHarness-23,
// MineSessionD-6).
test.each([
  { name: "a rate limit", code: "await snapshot(page)", thrown: () => rateLimited("x.com", Date.now() + 60_000), failure: { code: "rate_limited", effect: "none", retryable: true } },
  { name: "a stale tab", code: "await snapshot(page)", thrown: () => new HarnessError("stale_view", "tab 7 had closed; it is open again, loaded fresh as tab 8"), failure: { code: "stale_view", effect: "none", retryable: true } },
  { name: "a stale tab after a click", code: "await page.click('#send'); await snapshot(page)", thrown: () => new HarnessError("stale_view", "tab 7 had closed; it is open again, loaded fresh as tab 8"), failure: { code: "stale_view", effect: "possibly_effected", retryable: false } },
])("a run failing on $name answers that failure", async ({ code, thrown, failure }) => {
  const invoke = async (tool: string, args: Record<string, unknown>): Promise<unknown> => {
    if (tool === "open") return { id: 7, url: String(args.url), title: "Example" };
    if (tool === "tabs") return { tabs: [{ id: 7, url: "https://example.com/" }] };
    if (tool === "snapshot") throw thrown();
    return { ok: true };
  };
  const repl = new ReplSession("test", { cwd: mkdtempSync(join(tmpdir(), "repl-test-")), invoke });
  await repl.run("await openTab('https://example.com')");
  expect((await repl.run(code)).failure).toMatchObject(failure);
});

test("a timed-out run redacts its whole output without losing the timeout failure", async () => {
  const { repl, gate } = heldSession();
  const key = ["gh", "p_", "Fixture0123456789abcdefghijklmnopqrst"].join("");
  try {
    const result = await repl.run(`console.log(${JSON.stringify(key)}); for (let i = 1; i < 12; i++) console.log("line " + i); await openTab("https://slow.example/")`, 20);
    expect(result.failure).toMatchObject({ code: "timeout", effect: "none" });
    expect(result.redacted).toEqual({ github: 1 });
    expect(result.output).toBe(["[REDACTED:github]", ...Array.from({ length: 11 }, (_, i) => `line ${i + 1}`)].join("\n"));
  } finally {
    gate.resolve();
    await afterTimedOut(repl, "null");
  }
});

test("a held tab refresh consumes the run's timeout and cannot later run its script or forget its tab", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "repl-refresh-deadline-"));
  const metadata = Promise.withResolvers<unknown>();
  let held = true;
  const repl = new ReplSession("refresh-deadline", { cwd, invoke: async (tool, args) => {
    if (tool === "open") return { id: 7, url: args.url };
    if (tool === "tab_metadata" && held) {
      held = false;
      return metadata.promise;
    }
    if (tool === "tab_metadata") return [{ requested: 7, state: "unanswered" }];
    return { ok: true };
  } });
  try {
    await repl.run('await openTab("https://fixture.test/")');
    const result = await repl.run("globalThis.refreshedRan = true", 20);
    expect(result.failure).toMatchObject({ code: "timeout", effect: "none" });
    metadata.resolve([{ requested: 7, state: "closed" }]);
    const next = await afterTimedOut(repl, "`${typeof refreshedRan} ${page.id}`");
    expect(next.output).toEndWith("undefined 7");
    expect(next.error).toBeUndefined();
  } finally {
    metadata.resolve([]);
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("a run waits for an action it did not await before the next script reads that action's result", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "repl-unawaited-"));
  const entered = Promise.withResolvers<void>();
  const action = Promise.withResolvers<void>();
  let landed = false;
  const repl = new ReplSession("unawaited", { cwd, invoke: async (tool, args) => {
    if (tool === "open") return { id: 7, url: args.url };
    if (tool === "click") {
      entered.resolve();
      await action.promise;
      landed = true;
      return { ok: true };
    }
    if (tool === "extract") return { text: landed ? "sent" : "not sent" };
    return { ok: true };
  } });
  try {
    const first = repl.run('await openTab("https://fixture.test/"); void page.click("Send"); "first"');
    await entered.promise;
    const second = repl.run("(await page.extract()).text");
    const turn = Promise.withResolvers<void>();
    setImmediate(turn.resolve);
    await turn.promise;
    action.resolve();
    expect(await first).toEqual({ output: "first" });
    expect(await second).toEqual({ output: "sent" });
  } finally {
    action.resolve();
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("a finished run's background callback cannot send an action or print into a newer run", async () => {
  const { repl, calls } = session();
  expect(await repl.run('await openTab("https://fixture.test/"); var trigger = Promise.withResolvers(); var background = trigger.promise.then(() => page.click("Send")).catch((e) => console.log(e.message)); "first"')).toEqual({ output: "first" });
  expect(await repl.run('trigger.resolve(); await background; "second"')).toEqual({ output: "second" });
  expect(calls.filter(([tool]) => tool === "click")).toEqual([]);
});

test.each(["popup", "timeout", "refused"] as const)("a popup wait releases its daemon wait when its result is %s", async (outcome) => {
  const cwd = mkdtempSync(join(tmpdir(), "repl-popup-cancel-"));
  const waiting = new Map<string, { until: number; resolve: (value: unknown) => void }>();
  const cancelled: Record<string, unknown>[] = [];
  const repl = new ReplSession("popup-cancel", { cwd, invoke: async (tool, args) => {
    if (tool === "open") return { id: 7, url: args.url };
    if (tool === "popup_wait") {
      const gate = Promise.withResolvers<unknown>();
      waiting.set(String(args.waitId), { until: Number(args.since) + Number(args.ms), resolve: gate.resolve });
      return gate.promise;
    }
    if (tool === "popup_cancel") {
      const waiter = waiting.get(String(args.waitId));
      expect(args.until).toBe(waiter?.until);
      cancelled.push(args);
      waiting.delete(String(args.waitId));
      waiter?.resolve([]);
      return { ok: true };
    }
    if (tool === "click" && outcome === "refused") throw new HarnessError("invalid_argument", "the action was refused before dispatch", { effect: "none" });
    if (tool === "click") return { ok: true, newTab: { id: 8, url: "https://fixture.test/popup" } };
    return { ok: true };
  } });
  try {
    const code = outcome === "timeout"
      ? 'await openTab("https://fixture.test/"); await page.waitForEvent("popup");'
      : 'await openTab("https://fixture.test/"); const [popup] = await Promise.all([page.waitForEvent("popup"), page.click("Open")]); popup.id';
    const result = await repl.run(code, outcome === "timeout" ? 20 : 1000);
    if (outcome === "timeout") expect(result.failure).toMatchObject({ code: "timeout", effect: "none" });
    else if (outcome === "refused") expect(result.failure).toMatchObject({ code: "invalid_argument", effect: "none" });
    else expect(result).toEqual({ output: "8" });
    expect(waiting.size).toBe(0);
    expect(cancelled).toHaveLength(1);
    expect(cancelled[0]).toMatchObject({ tab: 7, waitId: expect.any(String), until: expect.any(Number) });
  } finally {
    for (const waiter of waiting.values()) waiter.resolve([]);
    rmSync(cwd, { recursive: true, force: true });
  }
});
