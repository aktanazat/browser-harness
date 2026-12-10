import { expect, test } from "bun:test";
import type { Invoke } from "../call.ts";
import { PACE_TOOL } from "../pace.ts";
import { SiteKit } from "./kit.ts";
import { notion } from "./notion.ts";
import { webSearch } from "./web-search.ts";

// Safari as the notion global sees it: app.notion.com's /api/v3 answers
// each endpoint from answers, given the body the page would post. Records
// come in the shape Notion sends them, { spaceId, value: { value, role } }.
type Rec = Record<string, unknown>;

const USER = "00000000-0000-4000-8000-000000000001";
const SPACE = "00000000-0000-4000-8000-0000000000a1";
const rec = (value: Rec) => ({ spaceId: SPACE, value: { value, role: "reader" } });
const SPACES = { [USER]: { notion_user: { [USER]: rec({ id: USER, name: "Owner" }) }, space: { [SPACE]: rec({ id: SPACE, name: "Example" }) } } };

function kitFor(answers: Record<string, (body: Rec) => object>, spaces: object) {
  const send: Invoke = async (tool, args) => {
    if (tool === "open") return { id: 1 };
    if (tool === "pace") return PACE_TOOL.run(args);
    if (tool !== "fetch") throw new Error(`no ${tool} in this Safari`);
    const endpoint = String(args.url).split("/api/v3/")[1] ?? "";
    const answer = answers[endpoint]?.(JSON.parse(String(args.body)) as Rec) ?? (endpoint === "getSpaces" ? spaces : undefined);
    if (!answer) throw new Error(`no ${endpoint} in this Notion`);
    return { status: 200, url: String(args.url), type: "application/json", text: JSON.stringify(answer), truncated: false };
  };
  return new SiteKit(send);
}

function safari(answers: Record<string, (body: Rec) => object>, spaces: object = SPACES) {
  return notion(kitFor(answers, spaces)).getClient();
}

type Page = Rec & { id: string; last_edited_time: number };
const page = (n: number, edited: string): Page => ({ id: `00000000-0000-4000-8000-00000000000${n}`, type: "page", alive: true, properties: { title: [[`Page ${n}`]] }, last_edited_time: Date.parse(edited) });

// Notion's search sorted by last edit: the newest pages, at most limit.
const edits = (pages: Page[]) => (body: Rec) => {
  const newest = pages.toSorted((a, b) => b.last_edited_time - a.last_edited_time).slice(0, Number(body.limit));
  return { results: newest.map((p) => ({ id: p.id })), recordMap: { block: Object.fromEntries(newest.map((p) => [p.id, rec(p)])) } };
};

test("one signed-in Notion search reads the accounts once, even when it needs both", async () => {
  const secondUser = "00000000-0000-4000-8000-000000000002";
  const secondSpace = "00000000-0000-4000-8000-0000000000a2";
  let accountReads = 0;
  const kit = kitFor({
    getSpaces: () => {
      accountReads++;
      return { ...SPACES, [secondUser]: {
        notion_user: { [secondUser]: rec({ id: secondUser, name: "Second account" }) },
        space: { [secondSpace]: rec({ id: secondSpace, name: "Second space" }) },
      } };
    },
    search: (body) => edits([page(body.spaceId === SPACE ? 1 : 2, "2026-03-02T09:00:00Z")])(body),
  }, {});
  expect(await webSearch(kit).search("fixture", { type: "notion", limit: 2 })).toMatchObject({
    signedIn: true, results: [{ title: "Page 1", site: "Example" }, { title: "Page 2", site: "Second space" }],
  });
  expect(accountReads).toBe(1);
});

test("Notion search reports the global limit when results span workspaces", async () => {
  const second = "00000000-0000-4000-8000-0000000000a2";
  const spaces = { [USER]: { ...SPACES[USER], space: { ...SPACES[USER].space, [second]: rec({ id: second, name: "Second" }) } } };
  const first = page(1, "2026-03-02T09:00:00Z");
  const other = page(2, "2026-03-02T10:00:00Z");
  const omitted = page(3, "2026-03-02T08:00:00Z");
  const n = await safari({ search: body => edits(body.spaceId === SPACE ? [first] : [other, omitted])(body) }, spaces);
  expect(await n.search("fixture", { limit: 2 })).toMatchObject({
    results: [{ id: first.id, spaceId: SPACE }, { id: other.id, spaceId: second }], hasMore: true,
  });
  expect(await n.search("fixture", { limit: 2, spaceId: SPACE })).toMatchObject({ results: [{ id: first.id }], hasMore: false });
});

test("Notion search with a limit says hasMore when the service fills the ask without a total", async () => {
  const n = await safari({ search: body => {
    const hits = Array.from({ length: Number(body.limit) }, (_, i) => ({ id: `fixture-page-${i}` }));
    return { results: hits };
  } });
  expect(await n.search("fixture", { limit: 100 })).toMatchObject({ hasMore: true });
});

// Until 12-09 search gave 20 (at most 100), recent 50 pages of the last day (at most 500), queryDatabase 100 rows (at most 500).
const many = (count: number) => Array.from({ length: count }, (_, i) => ({ ...page(0, new Date(Date.UTC(2025, 0, 1) + i * 86_400_000).toISOString()), id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}` }));

test("Notion search and recent without a limit answer every match, over all time", async () => {
  const pages = many(600);
  const n = await safari({ search: edits(pages) });
  const found = await n.search("fixture");
  expect([found.results.length, found.hasMore]).toEqual([600, false]);
  const recent = await n.recent();
  expect([recent.pages.length, recent.hasMore]).toEqual([600, false]);
  expect(recent.pages.at(-1)?.lastEditedTime).toBe("2025-01-01T00:00:00.000Z");
});

test("queryDatabase without a limit answers every row, past 500", async () => {
  const db = "00000000-0000-4000-8000-0000000000d1";
  const collection = "00000000-0000-4000-8000-0000000000c1";
  const rows = many(700).map((p) => ({ ...p, parent_table: "collection", parent_id: collection }));
  const n = await safari({
    syncRecordValues: () => ({ recordMap: { block: { [db]: rec({ id: db, type: "collection_view_page", collection_id: collection, view_ids: ["00000000-0000-4000-8000-0000000000f1"], space_id: SPACE }) } } }),
    queryCollection: (body) => {
      const limit = Number(((body.loader as Rec).reducers as { results: { limit: number } }).results.limit);
      const shown = rows.slice(0, limit);
      return {
        result: { type: "reducer", reducerResults: { results: { type: "results", blockIds: shown.map((r) => r.id), hasMore: rows.length > limit } } },
        recordMap: { block: Object.fromEntries(shown.map((r) => [r.id, rec(r)])), collection: { [collection]: rec({ id: collection, name: [["Tasks"]], schema: {} }) } },
      };
    },
  });
  const read = await n.queryDatabase(db);
  expect([read.rows.length, read.hasMore]).toEqual([700, false]);
  const some = await n.queryDatabase(db, { limit: 650 });
  expect([some.rows.length, some.hasMore]).toEqual([650, true]);
});

// Notion filters edits by the day only: pages edited earlier on since's
// day, or the day before, come back too, and must not be listed.
test("recent lists only the pages edited after since, newest first", async () => {
  const n = await safari({ search: edits([page(1, "2026-03-02T09:00:00Z"), page(2, "2026-03-02T11:30:00Z"), page(3, "2026-03-01T23:00:00Z"), page(4, "2026-03-02T10:15:00Z"), page(5, "2026-03-02T07:59:00Z")]) });
  const { pages, hasMore } = await n.recent({ since: "2026-03-02T08:00:00Z" });
  expect(pages.map((p) => [p.title, p.lastEditedTime])).toEqual([
    ["Page 2", "2026-03-02T11:30:00.000Z"],
    ["Page 4", "2026-03-02T10:15:00.000Z"],
    ["Page 1", "2026-03-02T09:00:00.000Z"],
  ]);
  expect(hasMore).toBe(false);
});

// A list cut short by limit must not read as every edit since.
test("recent says hasMore when more pages were edited after since than limit", async () => {
  const n = await safari({ search: edits([page(1, "2026-03-02T09:00:00Z"), page(2, "2026-03-02T11:30:00Z"), page(3, "2026-03-02T10:15:00Z")]) });
  const { pages, hasMore } = await n.recent({ since: "2026-03-02T08:00:00Z", limit: 2 });
  expect(pages.map((p) => p.title)).toEqual(["Page 2", "Page 3"]);
  expect(hasMore).toBe(true);
});

test("Markdown fetches visible descendants and table cells, not the contents of linked blocks", async () => {
  const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const block = (n: number, type: string, title: string, children: number[] = [], extra: Rec = {}) => ({
    id: id(n), type, properties: { title: [[title]], ...extra }, content: children.map(id),
  });
  const hidden = [100, 101, 102].map((n) => block(n, "text", "Not printed"));
  const blocks = [
    block(1, "page", "Root", [2, 3, 4, 5, 6]), block(2, "page", "Linked page", [100, 101]),
    block(3, "collection_view", "", [102]), block(4, "alias", "", [101]),
    block(5, "toggle", "Details", [7]), { ...block(6, "table", "", [8]), format: { table_block_column_order: [id(90)] } },
    block(7, "text", "Visible details"), block(8, "table_row", "", [], { [id(90)]: [["Visible cell"]] }), ...hidden,
  ];
  const asked: string[] = [];
  const n = await safari({ syncRecordValues: (body) => {
    const batch = (body.requests as { pointer: { id: string } }[]).map(({ pointer }) => pointer.id);
    asked.push(...batch);
    return { recordMap: { block: Object.fromEntries(blocks.filter((b) => batch.includes(b.id)).map((b) => [b.id, rec(b)])) } };
  } });
  const markdown = await n.blockToMarkdown(id(1), { maxBlocks: 8 });
  expect(markdown).toContain("[Linked page]");
  expect(markdown).toContain("Visible details");
  expect(markdown).toContain("| Visible cell |");
  expect(markdown).not.toContain("stopped");
  expect(asked).toEqual(Array.from({ length: 8 }, (_, index) => id(index + 1)));
});

// Until 12-09 a page's Markdown stopped at 500 blocks unless maxBlocks was set.
test("Markdown without maxBlocks reads every block of a page, past 500", async () => {
  const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const children = Array.from({ length: 600 }, (_, i) => i + 2);
  const blocks = [{ id: id(1), type: "page", properties: { title: [["Root"]] }, content: children.map(id) },
    ...children.map((n) => ({ id: id(n), type: "text", properties: { title: [[`Paragraph ${n}`]] }, content: [] }))];
  const n = await safari({ syncRecordValues: (body) => {
    const batch = (body.requests as { pointer: { id: string } }[]).map(({ pointer }) => pointer.id);
    return { recordMap: { block: Object.fromEntries(blocks.filter((b) => batch.includes(b.id)).map((b) => [b.id, rec(b)])) } };
  } });
  const markdown = await n.blockToMarkdown(id(1));
  expect(markdown).toContain("Paragraph 601");
  expect(markdown).not.toContain("stopped");
});

// A database page read through getPage has no rows and no properties; its
// rows key their columns by schema ids, and people by user id.
test("queryDatabase gives each row's properties by column name, people by name", async () => {
  const db = "00000000-0000-4000-8000-0000000000d1";
  const collection = "00000000-0000-4000-8000-0000000000c1";
  const assignee = "00000000-0000-4000-8000-000000000002";
  const row = {
    id: "00000000-0000-4000-8000-0000000000e1",
    type: "page",
    alive: true,
    parent_table: "collection",
    parent_id: collection,
    last_edited_time: Date.parse("2026-03-02T10:00:00Z"),
    last_edited_by_id: USER,
    properties: { title: [["Write the launch post"]], "a!b": [["In progress"]], "c?d": [["‣", [["u", assignee]]]], "e%f": [["‣", [["d", { type: "date", start_date: "2026-03-09" }]]]] },
  };
  const schema = { title: { name: "Task", type: "title" }, "a!b": { name: "Status", type: "status" }, "c?d": { name: "Assignee", type: "person" }, "e%f": { name: "Due", type: "date" }, "g&h": { name: "Edited by", type: "last_edited_by" } };
  const n = await safari({
    syncRecordValues: (body) => {
      const pointers = (body.requests as { pointer: { table: string; id: string } }[]).map((r) => r.pointer);
      if (pointers[0]?.table === "block") return { recordMap: { block: { [db]: rec({ id: db, type: "collection_view_page", collection_id: collection, view_ids: ["00000000-0000-4000-8000-0000000000f1"], space_id: SPACE }) } } };
      const people: Record<string, Rec> = { [USER]: { id: USER, name: "Owner" }, [assignee]: { id: assignee, given_name: "Ada", family_name: "Lovelace" } };
      return { recordMap: { notion_user: Object.fromEntries(pointers.map((p) => [p.id, rec(people[p.id] ?? {})])) } };
    },
    queryCollection: () => ({
      result: { type: "reducer", reducerResults: { results: { type: "results", blockIds: [row.id], hasMore: false } } },
      recordMap: { block: { [row.id]: rec(row) }, collection: { [collection]: rec({ id: collection, name: [["Tasks"]], schema }) } },
    }),
  });
  const { name, rows } = await n.queryDatabase(db);
  expect(name).toBe("Tasks");
  expect(rows.map((r) => [r.title, r.properties])).toEqual([["Write the launch post", { Status: "In progress", Assignee: "Ada Lovelace", Due: "2026-03-09", "Edited by": "Owner" }]]);
});
