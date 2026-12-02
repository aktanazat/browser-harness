import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { callTool as mcpCall } from "../daemon/mcp-tools.ts";
import { onDaemon } from "../daemon/rpc.ts";

// A command's flags become its tool's parameters. The daemon here records
// what each call asked for.
const calls: { tool: string; args: Record<string, unknown> }[] = [];
let realSite: string | null = "done";
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const { tool, args }: { tool: string; args: Record<string, unknown> } = await req.json();
    calls.push({ tool, args });
    if (tool === "open" && args.url === "https://example.test/chain") return Response.json({ ok: true, value: { id: 73 } });
    if (tool === "click" && args.tab === 81) {
      const failure = args.ref === "21"
        ? { ok: false, code: "stale_view", retryable: true, effect: "none", message: "stale ref 21; re-run snapshot", next: "read a fresh snapshot of this tab before acting again." }
        : args.ref === "23"
          ? { ok: false, code: "effect_unknown", retryable: false, effect: "possibly_effected", repeatHeld: true, message: "the previous action may already have happened", next: "read the tab" }
          : args.ref === "24"
            ? { ok: false, code: "effect_unknown", retryable: false, effect: "possibly_effected", message: "this call was not sent", next: "inspect the error" }
            : { ok: false, code: "command_failed", retryable: false, effect: "possibly_effected", message: "the page did not answer", next: "inspect the error" };
      return Response.json({ ok: false, error: failure.message, failure });
    }
    if (tool === "snapshot" && args.tab === 81) return Response.json({ ok: true, value: { url: "https://example.test/form", title: "Form", nodes: 1, truncated: false, snapshot: '[34] button "Continue"' } });
    if (tool === "real_site" && args.tab === 73) return Response.json({ ok: true, value: null });
    if (tool === "type" && args.ref === "#height") return Response.json({
      ok: true,
      value: { ok: true, kept: args.text === '5 ft 9"' },
    });
    // type lists tabs first, to refuse a send from Slack's own page (input.ts).
    return Response.json({ ok: true, value: tool === "real_site" ? realSite : tool === "tabs" ? { tabs: [] } : "done" });
  },
});
// macOS's per-user temporary directory can leave no room for a REPL Unix socket.
const home = mkdtempSync("/private/var/tmp/flags-cli-");
afterAll(() => {
  server.stop(true);
  rmSync(home, { recursive: true, force: true });
});

async function safariOut(argv: string[], stdin?: string, fixture: Record<string, string> = {}) {
  const p = Bun.spawn([process.execPath, join(import.meta.dir, "browser.ts"), ...argv], {
    env: { ...process.env, BROWSER_HARNESS_MODE: undefined, HOME: home, BROWSER_HARNESS_HTTP: `http://127.0.0.1:${server.port}`, ...fixture },
    stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out: out.trim(), err: err.trim(), code };
}

async function safari(argv: string[], stdin?: string) {
  const { err, code } = await safariOut(argv, stdin);
  return { err, code };
}

// On 10-04 `browser eval --page true "const ..."` sent "true const ..." as
// the code, which failed at its second word.
test("a true or false after a flag that takes no value sets that flag and is not part of the command's words", async () => {
  calls.length = 0;
  expect(await safari(["eval", "--page", "true", "const a = 1; a", "--tab", "7"])).toEqual({ err: "", code: 0 });
  expect(await safari(["eval", "--page", "false", "document.title", "--tab", "7"])).toEqual({ err: "", code: 0 });
  expect(calls.map((c) => c.args)).toEqual([
    { tab: 7, expression: "const a = 1; a", page: true },
    { tab: 7, expression: "document.title", page: false },
  ]);
});

test("boolean switches do not swallow the next switch or its value", async () => {
  calls.length = 0;
  const script = join(home, "flag-script.js");
  writeFileSync(script, "document.title");
  expect((await safari(["eval", "--read", "--file", script, "--tab", "7"])).code).toBe(0);
  expect((await safari(["snapshot", "--interactive", "--max", "200", "--tab", "7"])).code).toBe(0);
  expect((await safari(["wait", "--ready", "--timeout", "5", "--tab", "7"])).code).toBe(0);
  expect(calls).toMatchObject([
    { tool: "eval", args: { expression: "document.title", read: true, tab: 7 } },
    { tool: "snapshot", args: { interactive: true, maxNodes: 200, tab: 7 } },
    { tool: "wait", args: { ready: true, ms: 5_000, tab: 7 } },
  ]);
  expect(await safari(["wait", "--ready", "--timeout", "Infinity", "--tab", "7"])).toMatchObject({ code: 2, err: expect.stringContaining("finite number") });
  expect(calls).toHaveLength(3);
});

test("help switches use the tool's flag types and never consume the short flag as a value of a switch", async () => {
  calls.length = 0;
  for (const [cmd, flag] of [["eval", "--read"], ["wait", "--ready"], ["open", "--new"]]) {
    expect(await safariOut([cmd, flag, "-h"])).toMatchObject({ code: 0, err: "", out: expect.stringContaining(`browser ${cmd}`) });
  }
  expect(await safariOut(["open", "--group", "--help"])).toMatchObject({ code: 0, err: "", out: expect.stringContaining("browser open") });
  expect(calls).toEqual([]);
  expect((await safariOut(["open", "https://example.test/group", "--group", "-h"])).code).toBe(0);
  expect(calls).toMatchObject([{ tool: "open", args: { group: "-h" } }]);
});

// The page after an action, whole or for some words, comes in its answer
// (PAGE in tools.ts). A word after a bare --snapshot stays the command's.
test("--snapshot reads the page after an action whole, and --snapshot=<words> only its lines that have them", async () => {
  calls.length = 0;
  for (const argv of [["press", "Enter", "--tab", "7", "--snapshot"], ["press", "Enter", "--tab", "7", "--snapshot=Total"], ["wait", "--tab", "7", "--snapshot", "3000"], ["wait", "--tab", "7", "--snapshot=false", "3000"]]) {
    expect(await safari(argv)).toEqual({ err: "", code: 0 });
  }
  expect(calls.map((c) => c.args)).toEqual([
    { tab: 7, key: "Enter", snapshot: true },
    { tab: 7, key: "Enter", snapshot: "Total" },
    { tab: 7, ms: 3000, snapshot: true },
    { tab: 7, ms: 3000 },
  ]);
});

// From 11-28 to 11-30 agents read the page in a reply of their own after
// each refusal that said to; the refusal now comes with that read. A quiet
// call stays one line, and a failure that may have reached the page is not
// followed by a read.
test("a click refused before it reached the page prints the page under the refusal, unless quiet", async () => {
  calls.length = 0;
  const stale = await safariOut(["click", "21", "--tab", "81"]);
  expect(stale.code).toBe(1);
  expect(stale.err).toBe("error: stale ref 21; re-run snapshot");
  expect(stale.out).toContain('[34] button "Continue"');
  expect(calls.map((c) => c.tool)).toEqual(["click", "snapshot"]);
  calls.length = 0;
  expect(await safariOut(["click", "21", "--tab", "81", "-q"])).toMatchObject({ code: 1, out: "" });
  expect(await safariOut(["click", "22", "--tab", "81"])).toMatchObject({ code: 1, out: "", err: "error: the page did not answer" });
  expect(calls.map((c) => c.tool)).toEqual(["click", "click"]);
});

test("MCP includes a whole snapshot for stale actions and held repeats without resending", async () => {
  calls.length = 0;
  await onDaemon(server.url.origin, async () => {
    await expect(mcpCall("click", { tab: 81, ref: "21" })).rejects.toMatchObject({
      code: "stale_view", effect: "none", message: expect.stringContaining('[34] button "Continue"'),
    });
    await expect(mcpCall("click", { tab: 81, ref: "23" })).rejects.toMatchObject({
      code: "effect_unknown", repeatHeld: true, message: expect.stringContaining('[34] button "Continue"'),
    });
    await expect(mcpCall("click", { tab: 81, ref: "24" })).rejects.toThrow(/^this call was not sent$/);
  });
  expect(calls.map((call) => call.tool)).toEqual(["click", "snapshot", "click", "snapshot", "click"]);
  expect(calls.filter((call) => call.tool === "snapshot").map((call) => call.args)).toEqual([{ tab: 81, full: true }, { tab: 81, full: true }]);
});

test("page readers accept a standalone positional tab while wait keeps milliseconds", async () => {
  calls.length = 0;
  for (const tool of ["snapshot", "extract", "info", "shot"]) {
    expect((await safariOut([tool, "713", "--json"])).code).toBe(0);
    expect(calls.at(-1)).toMatchObject({ tool, args: { tab: 713 } });
  }
  const before = calls.length;
  expect(await safariOut(["wait", "713", "--ready"])).toMatchObject({ code: 2, err: expect.stringContaining("--tab 713") });
  expect(await safariOut(["info", "713", "--tab", "714"])).toMatchObject({ code: 2, err: expect.stringContaining("one tab id") });
  expect(calls).toHaveLength(before);
  expect((await safariOut(["wait", "500", "--tab", "713", "--json"])).code).toBe(0);
  expect(calls.at(-1)).toMatchObject({ tool: "wait", args: { tab: 713, ms: 500 } });
});

// type replaces the field's text already; from 11-28 to 11-30 five calls
// that said --clear failed, wherever the flag sat.
test("type --clear types as type does, replacing the text, before or after its words", async () => {
  calls.length = 0;
  expect(await safari(["type", "5", "--clear", "Mina Chen", "--tab", "7"])).toEqual({ err: "", code: 0 });
  expect(await safari(["type", "5", "Mina Chen", "--tab", "7", "--clear"])).toEqual({ err: "", code: 0 });
  expect(await safari(["type", "5", "Mina Chen", "--tab", "7"])).toEqual({ err: "", code: 0 });
  const typed = calls.filter((c) => c.tool === "type").map((c) => c.args);
  expect(typed).toHaveLength(3);
  expect(typed[0]).toEqual(typed[2]);
  expect(typed[1]).toEqual(typed[2]);
  expect(typed[2]).toMatchObject({ tab: 7, ref: "5", text: "Mina Chen", append: false });
});

// On 10-07 and 10-08 `browser snapshot --interactive` failed twice: the
// snapshot took no such flag, though the repl's snapshot does.
test("--interactive asks the snapshot for only the lines with refs", async () => {
  calls.length = 0;
  expect(await safari(["snapshot", "--interactive", "--tab", "7"])).toEqual({ err: "", code: 0 });
  expect(calls).toEqual([{ tool: "snapshot", args: { tab: 7, interactive: true } }]);
});

// On 09-29 `browser learn geico.com --note "..."` saved nothing and said
// nothing: the CLI dropped every flag its tool did not name.
test("an unsupported flag is rejected before any call", async () => {
  calls.length = 0;
  const result = await safari(["learn", "geico.com", "--fcat", "The quote asks for the address twice"]);
  expect(result.code).toBe(2);
  expect(result.err).not.toBe("");
  expect(calls).toEqual([]);
});

test("secret env sends only the local command's destination-scoped value", async () => {
  const argv = ["type", "#fixture", "x", "--tab", "7", "--secret", "env", "--env", "VAULT_FIXTURE"];
  const origin = "https://example.test";
  const value = "synthetic fill";
  const fixture = {
    BROWSER_HARNESS_HTTP_PORT: String(server.port),
    VAULT_FIXTURE: value,
    OTHER_SECRET_FIXTURE: "synthetic unrelated value",
  };
  calls.length = 0;
  expect(await safariOut(argv, undefined, fixture)).toMatchObject({ code: 2, err: expect.stringContaining("HTTPS origin") });
  expect(await safariOut([...argv, "--origin", `${origin}/wrong`], undefined, fixture)).toMatchObject({ code: 2, err: expect.stringContaining("HTTPS origin") });
  expect(await safariOut([...argv, "--origin", origin], undefined, { ...fixture, BROWSER_HARNESS_REMOTE: "synthetic-host" })).toMatchObject({ code: 2, err: expect.stringContaining("local browser daemon") });
  expect(await safariOut([...argv, "--origin", origin], undefined, { ...fixture, VAULT_FIXTURE: "" })).toMatchObject({ code: 2, err: expect.stringContaining("empty or not set") });
  expect(await safariOut(["run", ...argv, "--origin", origin], undefined, fixture)).toMatchObject({ code: 2, err: expect.stringContaining("direct browser type") });
  expect(calls).toEqual([]);
  const accepted = await safariOut([...argv, "--origin", origin], undefined, fixture);
  expect(accepted.code).toBe(0);
  expect(accepted.out).not.toContain(value);
  expect(accepted.err).not.toContain(value);
  expect(calls.filter(({ tool }) => tool === "type")).toEqual([{ tool: "type", args: { tab: 7, ref: "#fixture", text: value, append: false, secret: true, approvedOrigin: origin } }]);
});

// From 11-11 to 11-12 `browser repl --close-all >/dev/null 2>&1` ran 7 times,
// and repl dropped the flag it did not know.
test("repl refuses a flag it does not know, naming the near one and its flags", async () => {
  calls.length = 0;
  expect(await safari(["repl", "--close-all"])).toEqual({ err: "error: repl takes no --close-all; did you mean --close? (flags: --session --list --close --file --host --json --quiet --save --out; browser repl --list lists the sessions running, browser repl --close <name> ends one)", code: 2 });
  expect(calls).toEqual([]);
});

test("a flag a model's call may use for a parameter is taken as that parameter, with a note", async () => {
  calls.length = 0;
  const result = await safari(["learn", "geico.com", "--note", "The quote asks for the address twice"]);
  expect(result.code).toBe(0);
  expect(result.err).toContain("--fact");
  expect(result.err).toContain("--note");
  expect(calls).toEqual([{ tool: "learn", args: { site: "geico.com", fact: "The quote asks for the address twice" } }]);
});

// On 09-30 an agent passed each call's JSON as the command's word:
// `browser dialog --tab front '{"do":"read"}'` sent the whole object as do,
// and open, snapshot, and goto failed with errors that hid the cause.
test("a JSON object supplied in place of command words is rejected before any call", async () => {
  calls.length = 0;
  for (const argv of [["dialog", "--tab", "front", '{"do":"read"}'], ["goto", "--tab", "24299", '{"url":"https://example.com"}'], ["snapshot", '{"tab":24299}']]) {
    const { err, code } = await safari(argv);
    expect(code).toBe(2);
    expect(err).not.toBe("");
  }
  expect(calls).toEqual([]);
});

test("a JSON object is still a call's arguments", async () => {
  calls.length = 0;
  expect(await safari(["call", "dialog", '{"do":"read","tab":7}'])).toEqual({ err: "", code: 0 });
  expect(calls).toEqual([{ tool: "dialog", args: { do: "read", tab: 7 } }]);
});

// On 10-22 two agents' --steps-file held the MCP call's object, as the run
// guide shows it, and was refused: "run needs steps".
test.each([
  ["a bare array", '[{"tool": "info", "args": {"tab": 7}}]'],
  ["the MCP call's object", '{"steps": [{"tool": "info"}], "tab": 7}'],
])("run --steps-file holding %s runs its steps", async (_shape, json) => {
  calls.length = 0;
  const file = join(home, "steps.json");
  writeFileSync(file, json);
  expect(await safari(["run", "--steps-file", file])).toEqual({ err: "", code: 0 });
  expect(calls.filter((c) => c.tool === "info")).toEqual([{ tool: "info", args: { tab: 7 } }]);
});

test("a chained form uses the opened tab and normal action flags", async () => {
  calls.length = 0;
  const result = await safari([
    "run", "open", "https://example.test/chain", "--bg",
    "then", "type", "Applicant name", "O'Neil",
    "then", "select", "Program", "Product Design",
    "then", "click", "Next",
    "then", "wait", "--text", "Review ready", "--snapshot=Review",
  ]);
  expect(result).toEqual({ err: "", code: 0 });
  expect(calls.filter(({ tool, args }) => tool !== "real_site" && !(tool === "wait" && args.look))).toEqual([
    { tool: "open", args: { url: "https://example.test/chain", background: true } },
    { tool: "type", args: { ref: "Applicant name", text: "O'Neil", append: false, tab: 73 } },
    { tool: "select", args: { ref: "Program", option: "Product Design", tab: 73 } },
    { tool: "click", args: { ref: "Next", tab: 73 } },
    { tool: "wait", args: { text: "Review ready", snapshot: "Review", tab: 73, after: expect.any(String) } },
  ]);
});

test("chained text can contain the separator and inherits the run's tab", async () => {
  calls.length = 0;
  expect(await safari(["run", "--tab", "73", "type", "Notes", "--text=then", "then", "info"])).toEqual({ err: "", code: 0 });
  expect(calls.filter(({ tool }) => tool !== "real_site")).toEqual([
    { tool: "type", args: { ref: "Notes", text: "then", append: false, tab: 73 } },
    { tool: "info", args: { tab: 73 } },
  ]);
});

test("a trailing -q quiets the whole run without skipping its steps", async () => {
  calls.length = 0;
  expect(await safariOut(["run", "--tab", "73", "info", "then", "snapshot", "-q"])).toEqual({ out: "", err: "", code: 0 });
  expect(calls.map(({ tool }) => tool)).toEqual(["info", "snapshot"]);
});

test.each([
  [["wait", "--ttext", "Done"], /wait takes no --ttext/, 2],
  [["press"], /press needs key/, 1],
  [["type", "Notes"], /type in run needs text/, 2],
  [["info", "--owner", "not-this-owner"], /--owner does not belong inside a run step/, 2],
  [[], /a command is needed on each side of then/, 2],
] as const)("a bad chained step %j fails before the earlier open", async (step, message, code) => {
  calls.length = 0;
  const result = await safariOut(["run", "open", "https://example.test/chain", "--bg", "then", ...step]);
  expect(result.code).toBe(code);
  expect(`${result.out}\n${result.err}`).toMatch(message);
  expect(calls).toEqual([]);
});

// On 10-29 `browser pdf --do read --url` failed "tab is required": the
// command had sent do save, which prints a tab's page.
test("pdf read with a url, as a flag or a word, asks for that address's text and no tab", async () => {
  calls.length = 0;
  const url = "https://arxiv.org/pdf/1706.03762";
  expect(await safari(["pdf", "--do", "read", "--url", url])).toEqual({ err: "", code: 0 });
  expect(await safari(["pdf", "read", url])).toEqual({ err: "", code: 0 });
  expect(calls).toEqual([{ tool: "pdf", args: { do: "read", url } }, { tool: "pdf", args: { do: "read", url } }]);
});

// From 10-05 to 11-11 open's --new took the word after it as its value:
// `browser open <url> --bg --new --group trip` opened a tab in no window for
// trip. Other tools' flags that take no value did the same, however they
// were written: `close --confirm --window 3` closed no window.
test("a tool's flag that takes no value leaves the flag or word after it to the command", async () => {
  calls.length = 0;
  expect(await safari(["open", "https://example.com/", "--bg", "--new", "--group", "trip"])).toEqual({ err: "", code: 0 });
  expect(await safari(["close", "--confirm", "--window", "3"])).toEqual({ err: "", code: 0 });
  expect(await safari(["map", "--what", "snapshot", "--every-address", "https://a.example/", "https://b.example/"])).toEqual({ err: "note: used --everyAddress for --every-address", code: 0 });
  expect(await safari(["call", "close", "--confirm", '{"tab":7}'])).toEqual({ err: "", code: 0 });
  expect(calls.filter((c) => ["open", "close", "map"].includes(c.tool))).toEqual([
    { tool: "open", args: { url: "https://example.com/", background: true, new: true, group: "trip" } },
    { tool: "close", args: { window: 3, confirm: true } },
    { tool: "map", args: { urls: ["https://a.example/", "https://b.example/"], what: "snapshot", everyAddress: true } },
    { tool: "close", args: { tab: 7, confirm: true } },
  ]);
});

// On 11-16 an eval agent's `type --tab N --ref 1 "Eval Agent"` looked for
// "Eval Agent" on the page, and `map --urls '[…]'` failed "map needs
// urls": both forms are the ones their --help offers.
test("a parameter given as its flag leaves the command's words to the next parameter", async () => {
  calls.length = 0;
  expect(await safari(["type", "--tab", "7", "--ref", "1", "Eval Agent"])).toEqual({ err: "", code: 0 });
  expect(await safari(["select", "--tab", "7", "--ref", "4", "Medium"])).toEqual({ err: "", code: 0 });
  expect(await safari(["map", "--urls", '["https://a.example/","https://b.example/"]'])).toEqual({ err: "", code: 0 });
  expect(calls).toEqual([
    { tool: "type", args: { tab: 7, ref: "1", text: "Eval Agent", append: false } },
    { tool: "select", args: { tab: 7, ref: "4", option: "Medium" } },
    { tool: "map", args: { urls: ["https://a.example/", "https://b.example/"] } },
  ]);
});

test("type takes --snapshot '<json>' as its snapshot value and rejects stray positional payload next to --text", async () => {
  calls.length = 0;
  realSite = null;
  try {
    expect(await safari(["type", "83", "--tab", "430", "--text", "2576", "--snapshot", '{"root":"[role=dialog]"}'])).toEqual({ err: "", code: 0 });
    expect(await safari(["type", "83", "--tab", "430", "--text", "2576", '--snapshot={"root":"[role=dialog]"}'])).toEqual({ err: "", code: 0 });
    expect(await safari(["type", "83", '{"a":1}', "--tab", "430"])).toEqual({ err: "", code: 0 });
    expect(calls.filter((c) => c.tool === "type")).toEqual([
      { tool: "type", args: { tab: 430, ref: "83", text: "2576", append: false, snapshot: { root: "[role=dialog]" } } },
      { tool: "type", args: { tab: 430, ref: "83", text: "2576", append: false, snapshot: { root: "[role=dialog]" } } },
      { tool: "type", args: { tab: 430, ref: "83", text: '{"a":1}', append: false } },
    ]);

    calls.length = 0;
    for (const argv of [
      ["type", "83", "extra", "--tab", "430", "--text", "2576"],
      ["type", "--ref", "83", "extra", "--tab", "430", "--text", "2576"],
      ["type", "83", "--tab", "430", "--text", "2576", "--snapshot", "dialog"],
    ]) {
      const res = await safari(argv);
      expect(res.code).toBe(2);
      expect(res.err).not.toBe("");
    }
    expect(calls).toEqual([]);
  } finally {
    realSite = "done";
  }
});

test("both type forms keep a literal trailing inch mark after shell quoting", async () => {
  calls.length = 0;
  realSite = null;
  try {
    for (const words of [['5 ft 9"'], ["--text", '5 ft 9"']]) {
      const reply = await safariOut(["type", "#height", ...words, "--tab", "430", "--json"]);
      expect(JSON.parse(reply.out)).toMatchObject({ ok: true, kept: true });
      expect({ err: reply.err, code: reply.code }).toEqual({ err: "", code: 0 });
    }
  } finally {
    realSite = "done";
  }
});

test("-j passes JSON arguments on the browser CLI and unknown single-dash flags fail with exit 2", async () => {
  calls.length = 0;
  realSite = null;
  try {
    expect(await safari(["type", "-j", '{"tab":"1185364","ref":"84","text":"hello","sender":"938763"}'])).toEqual({ err: "", code: 0 });
    expect(await safari(["type", "84", "hello", "--tab", "1185364", "-j", '{"sender":"938763"}'])).toEqual({ err: "", code: 0 });
    expect(await safari(["open", "-j", '{"url":"https://example.com/","background":true}'])).toEqual({ err: "", code: 0 });
    expect(await safari(["type", "84", "--tab", "430", "--text", "-j"])).toEqual({ err: "", code: 0 });
    expect(calls.filter((c) => c.tool === "type" || c.tool === "open")).toEqual([
      { tool: "type", args: { tab: "1185364", ref: "84", text: "hello", sender: "938763", append: false } },
      { tool: "type", args: { tab: 1185364, ref: "84", text: "hello", sender: "938763", append: false } },
      { tool: "open", args: { url: "https://example.com/", background: true } },
      { tool: "type", args: { tab: 430, ref: "84", text: "-j", append: false } },
    ]);

    calls.length = 0;
    const unknown = await safari(["type", "84", "hello", "--tab", "430", "-x"]);
    expect(unknown.code).toBe(2);
    expect(unknown.err).toContain("--");
    for (const argv of [
      ["type", "84", "extra", "--tab", "430", "-j", '{"text":"2576"}'],
      ["open", "-j", "[1,2]"],
      ["open", "-j"],
    ]) {
      const res = await safari(argv);
      expect(res.code).toBe(2);
      expect(res.err).not.toBe("");
    }
    expect(calls).toEqual([]);
  } finally {
    realSite = "done";
  }
});

test("extract --root is accepted as --selector", async () => {
  calls.length = 0;
  const res = await safari(["extract", "--tab", "439", "--root", "main"]);
  expect(res.code).toBe(0);
  expect(res.err).toContain("--selector");
  expect(calls).toEqual([{ tool: "extract", args: { tab: 439, selector: "main" } }]);
});

test("open --help lists --fresh and type --help lists --sender", async () => {
  const openHelp = await safariOut(["open", "--help"]);
  expect(openHelp.code).toBe(0);
  expect(openHelp.out).toContain("--fresh");
  const openShortHelp = await safariOut(["open", "-h"]);
  expect(openShortHelp).toEqual(openHelp);
  const typeHelp = await safariOut(["type", "--help"]);
  expect(typeHelp.code).toBe(0);
  expect(typeHelp.out).toContain("--sender");
});

// 11-29: --browser chooses the browser for one call, before or after the
// command; a --browser that names no browser is another flag's value.
test("--browser with a browser's name chooses it for the call, anywhere; any other --browser is left to the command", async () => {
  expect(await safariOut(["--browser", "webkit", "mode"])).toMatchObject({ code: 0, out: "webkit (at.aktan.browser-harness.webkit), from --browser or BROWSER_HARNESS_MODE" });
  expect(await safariOut(["mode", "--browser=safari"])).toMatchObject({ code: 0, out: "safari (com.apple.Safari), from --browser or BROWSER_HARNESS_MODE" });
  expect(await safariOut(["mode"])).toMatchObject({ code: 0, out: "webkit (at.aktan.browser-harness.webkit), the default" });
  const query = await safariOut(["guide", "--query", "--browser"]);
  expect(query.err).not.toContain("--browser takes");
});

// On 11-28 agents gave fetch and eval --out as shot takes it, and each
// failed "takes no --out".
test("--out on a read that takes --save is its file, from the current folder", async () => {
  calls.length = 0;
  const p = Bun.spawn([process.execPath, join(import.meta.dir, "browser.ts"), "fetch", "https://shop.example/api", "--tab", "7", "--out", "page.html"], {
    cwd: home,
    env: { ...process.env, HOME: home, BROWSER_HARNESS_HTTP: `http://127.0.0.1:${server.port}` },
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(await p.exited).toBe(0);
  expect(calls).toEqual([{ tool: "fetch", args: { tab: 7, url: "https://shop.example/api", save: join(realpathSync(home), "page.html") } }]);
});

test("--out on a command with no file to write is still refused", async () => {
  const res = await safari(["click", "3", "--tab", "7", "--out", "x.txt"]);
  expect(res.code).toBe(2);
  expect(res.err).toContain("takes no --out");
});

// id=$(browser open --id ...) is empty when that open failed; on 11-28 the
// next call went as tab 0 and failed on an unrelated rule.
test("an empty or missing --tab fails before any call, naming the open that gave no id", async () => {
  calls.length = 0;
  for (const argv of [["shot", "--out", "/tmp/x.png", "--tab", ""], ["shot", "--tab", "--out", "/tmp/x.png"], ["eval", "1", "--tab"]]) {
    const res = await safari(argv);
    expect(res.code).toBe(2);
    expect(res.err).toContain("--tab has no id after it");
  }
  const word = await safari(["eval", "1", "--tab", "abc"]);
  expect(word).toEqual({ code: 2, err: 'error: --tab takes a tab\'s id (a number), front or latest, not "abc"' });
  expect(calls).toEqual([]);
});

test("map --save with a file's path writes what map prints to that file", async () => {
  calls.length = 0;
  const file = join(home, "board.txt");
  const res = await safariOut(["map", "https://shop.example/", "--save", file]);
  expect(res).toMatchObject({ code: 0, out: `saved: ${file} (4 bytes)` });
  expect(readFileSync(file, "utf8")).toBe("done\n");
  expect(calls).toEqual([{ tool: "map", args: { urls: ["https://shop.example/"] } }]);
});

// Review, 11-29: a bare --save made the saved folder a file when it did not
// exist yet, and --json --out wrote nothing.
test("repl --save alone writes a new file in the saved folder, and --json --out writes the JSON to its file", async () => {
  const saved = join(home, ".local/share/browser-harness/saved");
  try {
    const bare = await safariOut(["repl", "--session", "flags-save", 'console.log("fixture output")', "--save"]);
    expect(bare).toMatchObject({ code: 0 });
    const [file] = readdirSync(saved);
    expect(readFileSync(join(saved, file), "utf8")).toBe("fixture output\n");
    const out = join(home, "result.json");
    const asJson = await safariOut(["repl", "--session", "flags-save", 'console.log("x")', "--json", "--out", out]);
    expect(asJson).toMatchObject({ code: 0 });
    expect(JSON.parse(readFileSync(out, "utf8"))).toMatchObject({ output: "x" });
  } finally {
    await safariOut(["repl", "--close", "flags-save"]);
  }
});

// Review, 11-29: an --out with no path saved nowhere or into the current
// folder, or took the next flag as its path; map read ./v1.2 as a file.
test("--out with no path, an empty one, or a flag in its place fails before any call", async () => {
  calls.length = 0;
  for (const argv of [["eval", "1", "--tab", "7", "--out"], ["eval", "--out", "--tab", "7", "1"], ["eval", "1", "--tab", "7", "--out", ""], ["repl", "--session", "flags-out", "1", "--out", "--close"]]) {
    expect(await safari(argv)).toEqual({ code: 2, err: "error: --out needs a file's path after it" });
  }
  expect(calls).toEqual([]);
});

test("map saves into a folder whose name has a dot or a closing slash, and into a file only with a text file's extension", async () => {
  calls.length = 0;
  const [versioned, domain] = [join(home, "v1.2"), join(home, "example.com")];
  await safariOut(["map", "https://shop.example/", "--save", versioned]);
  await safariOut(["map", "https://shop.example/", "--out", `${domain}/`]);
  expect(calls).toEqual([{ tool: "map", args: { urls: ["https://shop.example/"], save: versioned } }, { tool: "map", args: { urls: ["https://shop.example/"], save: domain } }]);
});

// 11-29: Ladybird opens local pages; a path to one, however a command takes
// its address, goes as the file's file:// address.
test("a local page's path goes as its file:// address to open, goto --url, map and shots", async () => {
  calls.length = 0;
  const page = join(home, "report.html");
  writeFileSync(page, "<h1>r</h1>");
  const address = `file://${page}`;
  await safari(["open", page, "--bg"]);
  await safari(["goto", "--url", page, "--tab", "7"]);
  await safari(["map", page]);
  expect(calls.map((c) => c.args.url ?? c.args.urls)).toEqual([address, address, [address]]);
});

test("boolean flags merge cleanly, shot accepts tab + path positionals, and non-flag values starting with -q or -- survive", async () => {
  calls.length = 0;
  expect((await safari(["open", "https://example.test/", "--background"])).code).toBe(0);
  expect((await safari(["eval", "document.title", "--tab", "7", "--page=false"])).code).toBe(0);
  const outPng = join(home, "shot.png");
  expect((await safariOut(["shot", "123", outPng])).code).toBe(0);
  expect((await safariOut(["type", "1", "--tab", "7", "--text", "-q"])).out).toContain("done");
  expect((await safari(["eval", "--expression", "--literal-value", "--tab", "7"])).code).toBe(0);
  expect(calls).toMatchObject([
    { tool: "open", args: { url: "https://example.test/", background: true } },
    { tool: "eval", args: { tab: 7, expression: "document.title", page: false } },
    { tool: "shot", args: { tab: 123, out: join(realpathSync(home), "shot.png") } },
    { tool: "type", args: { tab: 7, ref: "1", text: "-q", append: false } },
    { tool: "eval", args: { tab: 7, expression: "--literal-value" } },
  ]);
  expect(await safari(["shots", "https://example.test/", "--widths", "1440,abc"])).toMatchObject({ code: 2, err: expect.stringContaining("finite number") });
  expect(await safari(["imessage", "chats", "--limit", "Infinity"])).toMatchObject({ code: 2, err: expect.stringContaining("finite number") });
});
