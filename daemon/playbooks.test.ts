import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as phone from "./phone.ts";
import * as client from "./rpc.ts";
import { invoke } from "./call.ts";
import { playbooksTool, sweepPlaybookLearning } from "./playbooks.ts";
import { loadRecording, saveRecording } from "./recordings.ts";
import { readPlaybookOutput, readPlaybookResult, replay } from "./replay.ts";

// User-visible risks: storing a failed/private run, typing into a changed
// field, crossing an approval gate, and silently bringing rediscovery back.
// Only the browser/Jev boundaries are doubled. Persistence and the caller's
// published tool routing are real. Each test owns its files and virtual time.
let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "playbooks-"));
  spyOn(phone, "dataFile").mockImplementation((name) => join(home, name));
  spyOn(client, "agentOf").mockResolvedValue(42);
});
afterEach(() => { mock.restore(); rmSync(home, { recursive: true, force: true }); });
const url = "https://catalog.example/";
const goal = "Search the catalog";
const field = { type: "search", autocomplete: "off", name: "q", id: "query", label: "Search" };
const fp = (role: string, tag: string, name = "Search") => ({ role, tag, name, near: "", path: "", index: 0, count: 1 });
const rec = (steps: unknown[] = [{ kind: "type", url, field, param: "q", target: fp("searchbox", "input") }, { kind: "click", url, target: fp("button", "button") }]) => ({ url, source: "agent", verified: true, goal, params: ["q"], before: { selector: "#search" }, verify: { selector: "#results" }, steps });
function fixture(options: { drift?: boolean; ambiguous?: boolean; secret?: boolean; submit?: boolean; searchForm?: { method: string; action: string; inputs: { name: string; id: string; type: string }[] }; before?: boolean; after?: boolean; failedAction?: boolean; failedRead?: boolean; challenge?: boolean; resultCount?: number; rows?: { before: string; after: string } } = {}) {
  let typed = ""; let clicked = 0; let searched = false;
  let openedAt: number | undefined;
  let token: string | undefined;
  let id = 7;
  let full = true;
  let unanswered = false;
  const calls: string[] = []; const modelCalls: string[] = [];
  const call = async (tool: string, a: Record<string, unknown>, model = false): Promise<unknown> => {
    calls.push(tool); if (model) modelCalls.push(tool);
    switch (tool) {
      case "open": if (model && a.background === true) { openedAt = Date.now(); token = randomUUID(); }
        searched = false; return { id, url, ...(options.challenge ? { challenge: { kind: "captcha", where: "page" } } : {}) };
      case "goto": searched = false; return { id, url };
      case "tab_metadata":
        if (unanswered) { unanswered = false; return [{ state: "unanswered" }]; }
        return [full ? { state: "owned", tab: id, ...(token ? { learning: { openedAt, token } } : {}) } : { state: "unowned" }];
      case "info": return { url };
      case "real_site": return undefined;
      case "news": return {};
      case "snapshot": if (options.failedRead) { options.failedRead = false; throw new Error("read interrupted"); } return { url, snapshot: '[1] searchbox "Search"\n[2] button "Search"' };
      case "eval": {
        const expression = String(a.expression);
        if (options.rows && expression.includes("const output =")) return { ok: true, result: { rows: [{ subject: searched ? options.rows.after : options.rows.before }], origin: new URL(url).origin, hash: searched ? `#search/${typed}` : "" } };
        if (expression.includes("({origin: location.origin, hash: location.hash})")) return { ok: true, result: { origin: new URL(url).origin, hash: searched ? `#search/${typed}` : "" } };
        if (expression.includes("document.querySelectorAll(")) return { ok: true, result: { count: options.resultCount ?? 1, text: `Found ${typed}` } };
        const input = expression.includes('sh.resolve("1")');
        const f = input ? { ...field, ...(options.secret ? { type: "password" } : {}) } : { type: options.submit ? "submit" : "button", autocomplete: "", name: "", id: "go", label: "Search" };
        return { ok: true, result: { ref: input ? "1" : "2", role: input ? "searchbox" : "button", name: expression.includes("getRootNode") ? "Search" : f.name, tag: input ? "input" : "button", field: f, type: f.type, autocomplete: f.autocomplete, submit: options.submit && !input, searchForm: options.searchForm ?? null, href: null } };
      }
      case "lookalikes": {
        const target = a.target as { role: string; tag: string; name: string };
        if (options.drift && target.tag === "button") return [];
        const c = { ...target, ref: target.tag === "input" ? "1" : "2", near: "private row content", path: "#private-account" };
        return options.ambiguous ? [c, { ...c, ref: "3" }] : [c];
      }
      case "type": typed = String(a.text); return { ok: !options.failedAction, kept: !options.failedAction };
      case "click": clicked++; searched = true; return { ok: true, effect: { added: 1 } };
      case "wait": return { found: a.selector === "#search" ? options.before !== false : options.after !== false };
      case "close": case "keep": openedAt = undefined; return { ok: true };
      default: throw new Error(`fixture does not implement ${tool}`);
    }
  };
  spyOn(client, "rpc").mockImplementation(call);
  return { call, calls, modelCalls, receipt: () => ({ token, openedAt }), reuse: (receipt: { token?: string; openedAt?: number }, next: number) => { ({ token, openedAt } = receipt); id = next; }, renumber: (next: number) => { id = next; }, released: (value = true) => { full = !value; }, unanswered: () => { unanswered = true; }, ageReceipt: () => { openedAt = Date.now() - 31 * 60_000; }, state: () => ({ typed, clicked }) };
}
const virtualClock = () => { let now = 0; return { now: () => now, sleep: async (ms: number) => { now += ms; } }; };
async function learn(resultSelector?: string) {
  await invoke("open", { url, background: true }, true);
  await invoke("playbooks", { do: "learn", tab: 7, goal, params: ["q"], before: { selector: "#search" } }, true);
  await invoke("type", { tab: 7, ref: 1, text: "private input value" }, true);
  await invoke("click", { tab: 7, ref: 2 }, true);
  return await invoke("playbooks", { do: "save", tab: 7, selector: "#results", ...(resultSelector ? { resultSelector } : {}) }, true) as { name: string; verified: boolean };
}

test("an opted-in verified run stores only named parameters and replays with one advisory choice and no agent-written browser actions", async () => {
  const p = fixture(); const saved = await learn();
  const disk = readFileSync(join(home, "recordings", `${saved.name}.json`), "utf8");
  expect(saved.verified).toBe(true);
  expect(disk).not.toContain("private input value");
  expect(disk).not.toContain("private row content");
  expect(disk).not.toContain("private-account");
  expect(statSync(join(home, "recordings", `${saved.name}.json`)).mode & 0o777).toBe(0o600);
  p.calls.length = 0; p.modelCalls.length = 0;
  const choices: unknown[] = [];
  const result = await playbooksTool({ do: "run", goal, url, vars: { q: "new current value" } }, p.call, async (criteria, state) => {
    choices.push({ criteria, state }); return { code: 0, stdout: "p1\t0.95", stderr: "" };
  });
  expect(result).toMatchObject({ ok: true, verified: true, matched: true });
  expect(p.state()).toEqual({ typed: "new current value", clicked: 2 });
  expect(JSON.stringify(choices)).not.toContain("new current value");
  expect(choices).toHaveLength(1);
  expect(p.modelCalls).toEqual([]);
});

test("a failed read does not poison an opted-in example before its first action", async () => {
  fixture({ failedRead: true });
  await invoke("open", { url, background: true }, true);
  await invoke("playbooks", { do: "learn", tab: 7, goal, params: ["q"], before: { selector: "#search" } }, true);
  await expect(invoke("snapshot", { tab: 7 }, true)).rejects.toThrow("read interrupted");
  await invoke("type", { tab: 7, ref: 1, text: "pears" }, true);
  await invoke("click", { tab: 7, ref: 2 }, true);
  expect(await invoke("playbooks", { do: "save", tab: 7, selector: "#results" }, true)).toMatchObject({ verified: true });
});

test("a learned lookup returns the current page's result without saving the example result", async () => {
  const p = fixture(); const saved = await learn("#results");
  const disk = readFileSync(join(home, "recordings", `${saved.name}.json`), "utf8");
  expect(disk).not.toContain("Found private input value");
  const result = await playbooksTool({ do: "run", goal, url, vars: { q: "pears" } }, p.call, async () => ({ code: 0, stdout: "p1\t0.95", stderr: "" }));
  expect(result).toMatchObject({ ok: true, verified: true, value: "Found pears" });
});

test("an ambiguous result stops a learned lookup without claiming success", async () => {
  const options = { resultCount: 1 }; const p = fixture(options); const saved = await learn("#results");
  options.resultCount = 2;
  expect(await replay({ name: saved.name, vars: { q: "pears" } }, p.call)).toMatchObject({ ok: false, error: expect.stringContaining("exactly one element") });
});

test("a failed end check stores no playbook", async () => {
  fixture({ after: false });
  await expect(learn()).rejects.toThrow("the run is not verified");
  expect(await playbooksTool({ do: "list" })).toEqual({ playbooks: [], warnings: [] });
});
test("a failed action cannot be laundered by a later passing end check", async () => {
  fixture({ failedAction: true });
  await expect(learn()).rejects.toThrow("an action failed");
  expect(await playbooksTool({ do: "list" })).toEqual({ playbooks: [], warnings: [] });
});
test("learning cannot observe an owner tab even when it has a numeric id", async () => {
  const p = fixture();
  await expect(playbooksTool({ do: "learn", tab: 99, goal, params: [], before: { selector: "#search" } }, p.call)).rejects.toThrow("learn only a background tab this agent opened");
  expect(p.calls).toEqual(["tab_metadata"]);
});
test("a stored unverified agent run is rejected before replay opens anything", async () => {
  const p = fixture(); const name = saveRecording(rec());
  const path = join(home, "recordings", `${name}.json`);
  writeFileSync(path, JSON.stringify({ ...loadRecording(name), verified: false }));
  await expect(replay({ name, vars: { q: "shoes" } }, p.call)).rejects.toThrow("not verified");
  expect(p.calls).toEqual([]);
});
test("an agent recording carrying a value is refused at storage", () => {
  expect(() => saveRecording(rec([{ kind: "type", url, field, param: "q", target: fp("searchbox", "input"), value: "secret" }]))).toThrow("unsafe or unsupported data");
});
test("learning a secret field stores neither its value nor surrounding content and preserves its handoff", async () => {
  fixture({ secret: true });
  const saved = await learn();
  const recording = loadRecording(saved.name);
  expect(recording.steps[0]).toMatchObject({ gate: "sign-in or secret", field: { type: "password" }, param: "q" });
  expect(JSON.stringify(recording)).not.toContain("private input value");
});
test("a missing parameter fails before any tab opens", async () => {
  const p = fixture(); const name = saveRecording(rec());
  await expect(replay({ name }, p.call)).rejects.toThrow("missing playbook parameter q");
  expect(p.calls).toEqual([]);
});
test("drift stops before the changed button is clicked", async () => {
  const p = fixture({ drift: true }); const name = saveRecording(rec());
  expect(await replay({ name, vars: { q: "shoes" } }, p.call, virtualClock())).toMatchObject({ ok: false, failedAt: 2, error: expect.stringContaining("nothing on the page looks like button") });
  expect(p.state().clicked).toBe(0);
});
test("ambiguous live targets receive no parameter value", async () => {
  const p = fixture({ ambiguous: true }); const name = saveRecording(rec());
  expect(await replay({ name, vars: { q: "shoes" } }, p.call, virtualClock())).toMatchObject({ ok: false, failedAt: 1 });
  expect(p.state().typed).toBe("");
});
test("a changed secret field receives no parameter value", async () => {
  const p = fixture({ secret: true }); const name = saveRecording(rec());
  expect(await replay({ name, vars: { q: "shoes" } }, p.call)).toMatchObject({ ok: false, error: expect.stringContaining("field changed") });
  expect(p.state().typed).toBe("");
});
test.each(["Send", "Buy", "Delete", "Stop", "Settings", "Sign in"])("a %s boundary stops without executing its action even if approved is supplied", async (label) => {
  const p = fixture(); const name = saveRecording({ ...rec([{ kind: "click", url, target: fp("button", "button", label) }]), params: [] });
  expect(await replay({ name, approved: true }, p.call)).toMatchObject({ ok: false, failedAt: 1, gate: expect.any(String) });
  expect(p.state().clicked).toBe(0);
});
test("a button that becomes a submit control stops at an owner gate", async () => {
  const p = fixture({ submit: true }); const name = saveRecording({ ...rec([{ kind: "click", url, target: fp("button", "button") }]), params: [] });
  expect(await replay({ name }, p.call)).toMatchObject({ ok: false, gate: "send or submit" });
  expect(p.state().clicked).toBe(0);
});
test("a bound GET search submit replays, but changing the form to POST stops before clicking", async () => {
  const options = { submit: true, searchForm: { method: "get", action: url, inputs: [{ name: "q", id: "query", type: "search" }] } };
  const p = fixture(options);
  const saved = await learn();
  expect(loadRecording(saved.name).steps[1]).not.toHaveProperty("gate");
  expect(await replay({ name: saved.name, vars: { q: "pears" } }, p.call)).toMatchObject({ ok: true, verified: true });
  const clicked = p.state().clicked;
  options.searchForm.method = "post";
  expect(await replay({ name: saved.name, vars: { q: "pears" } }, p.call)).toMatchObject({ ok: false, failedAt: 2, gate: "send or submit" });
  expect(p.state().clicked).toBe(clicked);
});

test("a delayed search cannot publish or return the previous result rows", async () => {
  const options = { rows: { before: "old result", after: "old result" }, submit: true, searchForm: { method: "get", action: url, inputs: [{ name: "q", id: "query", type: "search" }] } };
  const p = fixture(options);
  const output = { rows: ".item", fields: { subject: ".subject" } };
  const applied = { param: "q", in: "hash", prefix: "search/" };
  await invoke("open", { url, background: true }, true);
  await invoke("playbooks", { do: "learn", tab: 7, goal, params: ["q"], before: { selector: "#search" }, output }, true);
  await invoke("type", { tab: 7, ref: 1, text: "pears" }, true);
  await invoke("click", { tab: 7, ref: 2 }, true);
  const save = { do: "save", tab: 7, selector: "#results", output, applied, example: { q: "pears" } };
  await expect(invoke("playbooks", save, true)).rejects.toThrow("result rows did not change");
  expect(await playbooksTool({ do: "list" })).toEqual({ playbooks: [], warnings: [] });
  options.rows.after = "new result";
  const saved = await invoke("playbooks", save, true) as { name: string };
  expect(readFileSync(join(home, "recordings", `${saved.name}.json`), "utf8")).not.toContain("new result");
  expect(await replay({ name: saved.name, vars: { q: "apples" } }, p.call)).toMatchObject({ ok: true, verified: true, rows: [{ subject: "new result" }] });
  options.rows.after = "old result";
  const stale = await replay({ name: saved.name, vars: { q: "plums" } }, p.call);
  expect(stale).toMatchObject({ ok: false, error: expect.stringContaining("result rows did not change") });
  expect(stale).not.toHaveProperty("verified");
});
test("a missing start condition leaves all actions untouched", async () => {
  const p = fixture({ before: false }); const name = saveRecording(rec());
  expect(await replay({ name, vars: { q: "shoes" } }, p.call)).toMatchObject({ ok: false, failedAt: 0 });
  expect(p.state()).toEqual({ typed: "", clicked: 0 });
});
test("a missing end condition never reports a verified result", async () => {
  const p = fixture({ after: false }); const name = saveRecording(rec());
  expect(await replay({ name, vars: { q: "shoes" } }, p.call)).toMatchObject({ ok: false, failedAt: 3 });
});
test("a playbook that meets a bot check returns its open tab to solve the check in, without asking for an unsupported retry", async () => {
  const p = fixture({ challenge: true }); const name = saveRecording(rec());
  const blocked = await playbooksTool({ do: "run", name, vars: { q: "shoes" }, tab: 41 }, p.call) as { error: string };
  expect(blocked).toMatchObject({ ok: false, tab: 7, challenge: { kind: "captcha" } });
  expect(blocked.error).toContain("solve the check in the tab (real_input), then replay again");
  expect(blocked.error).not.toContain("retry with tab");
  expect(p.calls).toEqual(["open"]);
  expect(p.state()).toEqual({ typed: "", clicked: 0 });
});
test.each([
  { code: 0, stdout: "none\t0.95", stderr: "" },
  { code: 1, stdout: "", stderr: "unavailable" },
  { code: 2, stdout: "", stderr: "wrong model" },
  { code: 0, stdout: "unknown\t0.99", stderr: "" },
  { code: 0, stdout: "p1\t0.46", stderr: "" },
])("an abstaining or failed Jev answer starts no replay: %j", async (answer) => {
  const p = fixture(); saveRecording(rec());
  expect(await playbooksTool({ do: "run", url, goal, vars: { q: "shoes" } }, p.call, async () => answer)).toMatchObject({ ok: false, abstained: true, reason: expect.any(String) });
  expect(p.calls).toEqual([]);
});

test("routine model calls write no playbook inventory, even with old lock files", async () => {
  const p = fixture();
  const identities = spyOn(client, "agentOf").mockResolvedValue(42);
  const data = spyOn(phone, "dataFile").mockImplementation((name) => join(home, name));
  const dir = join(home, "playbook-learning");
  mkdirSync(dir);
  writeFileSync(join(dir, "42-tabs.json.flock"), "");
  await invoke("open", { url, background: true }, true);
  await invoke("snapshot", { tab: 7 }, true);
  await invoke("keep", { tab: 7 }, true);
  await invoke("open", { url, background: true }, true);
  await invoke("close", { tab: 7 }, true);
  expect(p.calls).toEqual(["open", "snapshot", "keep", "open", "close"]);
  expect(identities).not.toHaveBeenCalled();
  expect(data.mock.calls).toEqual(Array.from({ length: 3 }, () => ["playbook-learning"]));
  expect(readdirSync(dir)).toEqual(["42-tabs.json.flock"]);
});

test("learning requires a verified ownership receipt rather than a legacy tab list, however long ago the tab was opened", async () => {
  const p = fixture();
  const dir = join(home, "playbook-learning");
  mkdirSync(dir);
  writeFileSync(join(dir, "42-tabs.json"), JSON.stringify({ 7: Date.now() }));
  const request = { do: "learn", tab: 7, goal, params: ["q"], before: { selector: "#search" } };
  await invoke("open", { url }, true);
  await expect(playbooksTool(request, p.call)).rejects.toThrow("background tab");
  await invoke("open", { url, background: true }, true);
  p.ageReceipt();
  await expect(playbooksTool(request, p.call)).resolves.toMatchObject({ ok: true, learning: true });
  await expect(playbooksTool({ do: "cancel", tab: 7 }, p.call)).resolves.toEqual({ ok: true, cancelled: true });
  await invoke("open", { url, background: true }, true);
  p.released();
  await expect(playbooksTool(request, p.call)).rejects.toThrow("background tab");
  expect(readdirSync(dir).filter((name) => name.endsWith(".json"))).toEqual(["42-tabs.json"]);
});

test("the daemon's start removes the learning files of agents that have exited, and keeps a running agent's", async () => {
  const exited = Bun.spawn(["true"]);
  await exited.exited;
  const dir = join(home, "playbook-learning");
  mkdirSync(dir);
  for (const name of [`${exited.pid}-tabs.json`, `${exited.pid}-7.json`, `${exited.pid}-7.json.lock`, `${exited.pid}-7.json.flock`, `${process.pid}-tabs.json`]) writeFileSync(join(dir, name), "{}");
  sweepPlaybookLearning();
  expect(readdirSync(dir)).toEqual([`${process.pid}-tabs.json`]);
});

// A child process of the agent, run with the test's home. It prints the
// owner it resolves first; the test then answers as that owner.
async function agentProcess(code: string) {
  const child = Bun.spawn([process.execPath, "-e", code], { cwd: import.meta.dir, env: { ...process.env, HOME: home }, stdout: "pipe", stderr: "pipe" });
  const reader = child.stdout.getReader();
  let out = "";
  while (!out.endsWith("\n")) {
    const { done, value } = await reader.read();
    if (done) throw new Error(`the agent's process ended before it said its owner: ${await new Response(child.stderr).text()}`);
    out += new TextDecoder().decode(value);
  }
  spyOn(client, "agentOf").mockResolvedValue(Number(out));
  spyOn(phone, "dataFile").mockImplementation((name) => join(home, ".local", "share", "browser-harness", name));
  return child;
}

test("a caller killed while learning a tab leaves the tab usable", async () => {
  const child = await agentProcess(`
    import { writeFileSync, mkdirSync } from "node:fs";
    import { agentOf } from "./rpc.ts";
    import { dataFile } from "./phone.ts";
    import { learnAgentAction } from "./playbooks.ts";
    const owner = await agentOf();
    mkdirSync(dataFile("playbook-learning"), { recursive: true });
    writeFileSync(dataFile(\`playbook-learning/\${owner}-7.json\`), JSON.stringify({ tab: 7, url: "${url}", goal: "g", params: [], before: {}, startedAt: Date.now(), steps: [] }));
    await learnAgentAction("snapshot", { tab: 7 }, () => { console.log(owner); return new Promise(() => {}); },
      async () => [{ state: "owned", tab: 7 }]);
  `);
  const receipt = async () => [{ state: "owned", tab: 7 }];
  await expect(playbooksTool({ do: "cancel", tab: 7 }, receipt)).rejects.toThrow("already being learned");
  child.kill("SIGKILL");
  await child.exited;
  expect(await playbooksTool({ do: "cancel", tab: 7 }, receipt)).toEqual({ ok: true, cancelled: true });
});

test("one opted-in recording follows a browser-renumbered tab and drops after keep", async () => {
  const p = fixture();
  const request = { do: "learn", tab: 7, goal, params: ["q"], before: { selector: "#search" } };
  await invoke("open", { url, background: true }, true);
  await playbooksTool(request, p.call);
  p.renumber(8);
  await expect(playbooksTool({ ...request, tab: 8 }, p.call)).rejects.toThrow("already has a learn session");
  await invoke("type", { tab: 8, ref: 1, text: "pears" }, true);
  await invoke("click", { tab: 8, ref: 2 }, true);
  expect(await playbooksTool({ do: "save", tab: 8, selector: "#results" }, p.call)).toMatchObject({ verified: true });
  await playbooksTool({ ...request, tab: 8 }, p.call);
  await invoke("keep", { tab: 8 }, true);
  expect(readdirSync(join(home, "playbook-learning")).filter((name) => name.endsWith(".json"))).toEqual([]);
});

test("an unanswered ownership check prevents an unrecorded action during learning", async () => {
  const p = fixture();
  await invoke("open", { url, background: true }, true);
  await playbooksTool({ do: "learn", tab: 7, goal, params: ["q"], before: { selector: "#search" } }, p.call);
  await invoke("type", { tab: 7, ref: 1, text: "pears" }, true);
  p.unanswered();
  await expect(invoke("click", { tab: 7, ref: 2 }, true)).rejects.toThrow("cannot verify");
  expect(p.state().clicked).toBe(0);
  await invoke("click", { tab: 7, ref: 2 }, true);
  expect(await playbooksTool({ do: "save", tab: 7, selector: "#results" }, p.call)).toMatchObject({ verified: true, steps: 2 });
});

test("a new open cannot take a renumbered recording, and another task cannot cancel it", async () => {
  const p = fixture();
  const request = { do: "learn", tab: 7, goal, params: ["q"], before: { selector: "#search" } };
  await invoke("open", { url, background: true }, true);
  const first = p.receipt();
  await playbooksTool(request, p.call);
  p.released();
  await playbooksTool({ do: "cancel", tab: 7 }, p.call);
  p.released(false);
  await invoke("open", { url, background: true }, true);
  await playbooksTool(request, p.call);
  p.reuse(first, 8);
  await invoke("type", { tab: 8, ref: 1, text: "pears" }, true);
  await invoke("click", { tab: 8, ref: 2 }, true);
  expect(await playbooksTool({ do: "save", tab: 8, selector: "#results" }, p.call)).toMatchObject({ verified: true, steps: 2 });
});

test("closing from the CLI releases learning before the next ordinary read", async () => {
  const p = fixture();
  await invoke("open", { url, background: true }, true);
  await playbooksTool({ do: "learn", tab: 7, goal, params: ["q"], before: { selector: "#search" } }, p.call);
  await invoke("close", { tab: 7 });
  p.calls.length = 0;
  await invoke("snapshot", { tab: 8 }, true);
  expect(p.calls).toEqual(["snapshot"]);
});

// Until 12-09 a result past 20,000 characters, or rows past 200, a field past 2,000 or 100,000 in all, were refused.
test("a playbook's result and rows come back whole, however many and however long", async () => {
  const long = "word ".repeat(5_000).trim();
  const rows = Array.from({ length: 250 }, (_, i) => ({ subject: `${i} ${long}` }));
  const call = async (_tool: string, args: Record<string, unknown>) => ({
    ok: true,
    result: String(args.expression).includes("const output =") ? { rows, origin: "https://shop.example" } : { count: 1, text: long },
  });
  expect(await readPlaybookResult(call, 1, "#total")).toBe(long);
  expect(await readPlaybookOutput(call, 1, { rows: ".item", fields: { subject: ".subject" } }, { origin: "https://shop.example" })).toEqual(rows);
});
