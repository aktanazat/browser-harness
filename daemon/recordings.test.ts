import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as phone from "./phone.ts";
import { playbooksTool } from "./playbooks.ts";
import { listPlaybooks, loadRecording, outputOf, saveRecording } from "./recordings.ts";

// Each test saves into a folder of its own.
function scratch(): string {
  const home = mkdtempSync(join(tmpdir(), "recordings-"));
  spyOn(phone, "dataFile").mockImplementation((name) => join(home, name));
  return join(home, "recordings");
}

afterEach(() => mock.restore());

const saved = (dir: string, name: string): unknown => JSON.parse(readFileSync(join(dir, `${name}.json`), "utf8"));

// A verified agent run on url, as playbooks.ts saves one.
const run = (url: string, goal = "Search products") => ({
  url, source: "agent", verified: true, goal, params: ["query"],
  before: { selector: "#search" }, verify: { selector: "#results" },
  steps: [{ kind: "type", url, param: "query",
    field: { type: "search", autocomplete: "", name: "q", id: "", label: "Search" },
    target: { role: "searchbox", name: "Search", tag: "input", near: "", path: "", index: 0, count: 1 } }],
});

// Two runs learned in the same minute on one site must both survive, and
// only he may read them, even in a folder made looser before.
test("recordings begun in the same minute survive without overwriting, and only the user can read them", () => {
  const dir = scratch();
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  const startedAt = new Date(2026, 8, 28, 14, 12, 30).getTime();
  const first = saveRecording({ ...run("https://www.example.com/a", "Search first"), startedAt });
  const second = saveRecording({ ...run("https://www.example.com/b", "Search second"), startedAt });
  expect([saved(dir, first), saved(dir, second)]).toMatchObject([{ goal: "Search first" }, { goal: "Search second" }]);
  expect(statSync(dir).mode & 0o777).toBe(0o700);
  expect(statSync(join(dir, `${first}.json`)).mode & 0o777).toBe(0o600);
});

test("what is not a recording is refused and nothing is written", () => {
  const dir = scratch();
  expect(() => saveRecording({ title: "no url", steps: [] })).toThrow("not a recording: it needs a url and steps");
  expect(() => statSync(dir)).toThrow();
});

test("a changed tool keeps its prior revision and rejects example text in the next publication", () => {
  const dir = scratch();
  const record = run("https://catalog.example/");
  const first = saveRecording(record);
  const second = saveRecording({ ...record, goal: "Find products" }, first);
  expect(() => saveRecording({ ...record, before: { selector: "#wrong-start" } }, second)).toThrow("verified start condition");
  expect(() => saveRecording({ ...record, verify: { selector: "#wrong-end" } }, second)).toThrow("verified end condition");
  expect(listPlaybooks().playbooks).toMatchObject([{ name: second, revision: 2, revisions: [
    { name: second, revision: 2, current: true },
    { name: first, revision: 1, current: false },
  ] }]);
  expect(loadRecording(first)).toMatchObject({ goal: "Search products", version: { revision: 1 } });
  expect(() => saveRecording({ ...record, goal: "Search pears" }, second, { query: "pears" })).toThrow("example value appeared");
  expect(readdirSync(dir)).toHaveLength(2);
});

test("a corrupt recording is reported without hiding healthy playbooks or blocking their updates", async () => {
  const dir = scratch();
  const healthy = run("https://catalog.example/");
  const one = saveRecording(healthy);
  const two = saveRecording(healthy, one);
  const other = run("https://shop.example/");
  const damaged = saveRecording(other);
  const corrupt = join(dir, `${damaged}.json`);
  writeFileSync(corrupt, '{"never-display":"private example"');
  expect(await playbooksTool({ do: "list" })).toMatchObject({
    playbooks: [{ name: two, revisions: [{ name: two }, { name: one }] }],
    warnings: [{ name: damaged, message: "This recording could not be read." }],
  });
  const three = saveRecording(healthy, two);
  expect(loadRecording(three)).toMatchObject({ version: { previous: two, revision: 3 } });
  expect(() => loadRecording(damaged)).toThrow(`could not read recording ${damaged}`);
  expect(readFileSync(corrupt, "utf8")).toBe('{"never-display":"private example"');
  const damagedRevision = join(dir, `${one}-r4.json`);
  writeFileSync(damagedRevision, "{");
  expect(await playbooksTool({ do: "list" })).toMatchObject({ playbooks: [{ name: three, currentRevision: null,
    revisions: [{ name: three, current: false }, { name: two, current: false }, { name: one, current: false }] }] });
  const matched = await playbooksTool({ do: "run", url: healthy.url, goal: healthy.goal, vars: { query: "fixture" } },
    async (tool) => { throw new Error(`unexpected browser call: ${tool}`); },
    async () => { throw new Error("a damaged playbook must not reach the matcher"); });
  expect(matched).toMatchObject({ ok: false, reason: expect.stringContaining("damaged recording") });
  expect(() => saveRecording(healthy, three)).toThrow("repair the unreadable recording");
  expect(readFileSync(damagedRevision, "utf8")).toBe("{");
});

test("a playbook's output takes every public field it names, past 20", () => {
  const fields = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`column${i}`, `td:nth-child(${i + 1})`]));
  expect(outputOf({ rows: "table.results tr", fields })).toEqual({ rows: "table.results tr", fields });
});
