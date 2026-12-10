import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import type { Invoke } from "../call.ts";
import { PACE_TOOL } from "../pace.ts";
import { SiteKit } from "./kit.ts";
import { x } from "./x.ts";

const dir = mkdtempSync("/private/var/tmp/x-test-");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// x.com as the x global sees it: its one tab answers every request with
// body, status, and headers, and asked notes when each request reached X.
// Every session's kit takes its turns from the daemon's one pacer.
function site(body: object, reply: { status?: number; headers?: Record<string, string> } = {}, asked: number[] = []) {
  const send: Invoke = async (tool, args) => {
    if (tool === "open") return { id: 1 };
    if (tool === "pace") return PACE_TOOL.run(args);
    if (tool === "eval") {
      asked.push(Date.now());
      return { result: { status: reply.status ?? 200, headers: reply.headers ?? {}, body } };
    }
    throw new Error(`no ${tool} in this Safari`);
  };
  return x(new SiteKit(send, undefined, dir));
}

// A bookmarks page as X's Bookmarks operation answers it.
const bottom = (value: string) => ({ content: { entryType: "TimelineTimelineCursor", cursorType: "Bottom", value } });
const post = { content: { entryType: "TimelineTimelineItem", itemContent: { tweet_results: { result: { rest_id: "1", legacy: { full_text: "saved" } } } } } };
const answer = (...entries: object[]) => ({ data: { bookmark_timeline_v2: { timeline: { instructions: [{ type: "TimelineAddEntries", entries }] } } } });

// Until 12-09 a read without count answered 20 posts and a cursor; now it reads on itself.
test("a bookmarks read without count follows the cursor to the end, stopping where X repeats its own cursor", async () => {
  const argsSeen: (string | undefined)[] = [];
  const send: Invoke = async (tool, args) => {
    if (tool === "open") return { id: 1 };
    if (tool === "pace") return { at: Date.now() };
    if (tool !== "eval") throw new Error(`unexpected fixture tool ${tool}`);
    const { variables } = JSON.parse(String(args.expression).match(/return run\((.*)\);\}\)\(\)$/s)![1]);
    argsSeen.push(variables.cursor);
    return { result: { status: 200, body: variables.cursor ? answer(bottom("C1")) : answer(post, bottom("C1")) } };
  };
  const { getBookmarks } = x(new SiteKit(send));
  const all = await getBookmarks();
  expect(all.tweets.map(t => t.id)).toEqual(["1"]);
  expect(all.nextCursor).toBeUndefined();
  expect(argsSeen).toEqual([undefined, "C1"]);
});

test("a read without count takes every page, and a rate limit after the first page answers what was read with a cursor to go on", async () => {
  const item = (id: string) => ({ content: { ...post.content, itemContent: { tweet_results: { result: { rest_id: id, legacy: { full_text: id } } } } } });
  let limitAt = Infinity;
  let calls = 0;
  const send: Invoke = async (tool, args) => {
    if (tool === "open") return { id: 1 };
    if (tool === "pace") return PACE_TOOL.run(args);
    if (tool !== "eval") throw new Error(`unexpected fixture tool ${tool}`);
    const { variables } = JSON.parse(String(args.expression).match(/return run\((.*)\);\}\)\(\)$/s)![1]);
    if (++calls >= limitAt) return { result: { status: 429, headers: { "x-rate-limit-remaining": "0", "x-rate-limit-reset": String(Math.floor(Date.now() / 1000) + 900) }, body: {} } };
    const n = Number(variables.cursor ?? 0);
    return { result: { status: 200, body: answer(...Array.from({ length: 20 }, (_, i) => item(String(n * 20 + i + 1))), ...(n < 2 ? [bottom(String(n + 1))] : [])) } };
  };
  const whole = await x(new SiteKit(send, undefined, mkdtempSync(`${dir}/whole-`))).getBookmarks();
  expect(whole.tweets).toHaveLength(60);
  expect(whole.nextCursor).toBeUndefined();
  calls = 0;
  limitAt = 2;
  const part = await x(new SiteKit(send, undefined, mkdtempSync(`${dir}/part-`))).getUserTweets("123");
  expect(part.tweets).toHaveLength(20);
  expect(part.nextCursor).toBeDefined();
  expect(part.stopped).toContain("rate-limited");
});

// Until 12-09 the DM inbox was its first load only, and notifications one page of 20.
test("the DM inbox follows each older inbox page, and notifications read every page", async () => {
  const paths: string[] = [];
  const conversation = (id: string) => ({ [id]: { conversation_id: id, type: "ONE_TO_ONE", sort_timestamp: id } });
  const note = (id: string) => ({ content: { item: { content: { notification: { id } } } } });
  const send: Invoke = async (tool, args) => {
    if (tool === "open") return { id: 1 };
    if (tool === "pace") return { at: Date.now() };
    if (tool !== "eval") throw new Error(`unexpected fixture tool ${tool}`);
    const job = JSON.parse(String(args.expression).match(/return run\((.*)\);\}\)\(\)$/s)![1]) as { path: string; query: Record<string, string> };
    paths.push(`${job.path}${job.query.max_id ? `?max_id=${job.query.max_id}` : job.query.cursor ? `?cursor=${job.query.cursor}` : ""}`);
    if (job.path.endsWith("inbox_initial_state.json")) return { result: { status: 200, body: { inbox_initial_state: { conversations: conversation("3"), inbox_timelines: { trusted: { status: "HAS_MORE", min_entry_id: "30" } } } } } };
    if (job.path.endsWith("inbox_timeline/trusted.json")) return { result: { status: 200, body: { inbox_timeline: job.query.max_id === "30" ? { status: "HAS_MORE", min_entry_id: "20", conversations: conversation("2") } : { status: "AT_END", min_entry_id: "10", conversations: conversation("1") } } } };
    const page = Number(job.query.cursor ?? 0);
    return { result: { status: 200, body: { globalObjects: { notifications: { [`n${page}`]: { id: `n${page}` } } }, timeline: { instructions: [{ addEntries: { entries: [note(`n${page}`), ...(page < 2 ? [{ content: { operation: { cursor: { cursorType: "Bottom", value: String(page + 1) } } } }] : [])] } }] } } } };
  };
  const site = x(new SiteKit(send, undefined, mkdtempSync(`${dir}/dm-`)));
  expect((await site.getDmInbox()).conversations.map((c) => c.id)).toEqual(["3", "2", "1"]);
  expect((await site.getNotifications()).notifications.map((n) => n.id)).toEqual(["n0", "n1", "n2"]);
  expect(paths).toEqual([
    "/i/api/1.1/dm/inbox_initial_state.json", "/i/api/1.1/dm/inbox_timeline/trusted.json?max_id=30", "/i/api/1.1/dm/inbox_timeline/trusted.json?max_id=20",
    "/i/api/2/notifications/all.json", "/i/api/2/notifications/all.json?cursor=1", "/i/api/2/notifications/all.json?cursor=2",
  ]);
});

test("X resumes within an overfilled timeline and refuses when the consumed posts changed", async () => {
  const item = (id: string) => ({ content: { ...post.content, itemContent: { tweet_results: { result: { rest_id: id, legacy: { full_text: id } } } } } });
  let initial = [item("1"), item("2"), item("3"), item("4")];
  const requests: { count: number; cursor?: string }[] = [];
  const send: Invoke = async (tool, args) => {
    if (tool === "open") return { id: 1 };
    if (tool === "pace") return { at: Date.now() };
    if (tool !== "eval") throw new Error(`unexpected fixture tool ${tool}`);
    const variables = JSON.parse(String(args.expression).match(/return run\((.*)\);\}\)\(\)$/s)![1]).variables;
    requests.push(variables);
    return { result: { status: 200, body: variables.cursor ? answer(item("5")) : answer(...initial, bottom("NEXT")) } };
  };
  const { getTimeline: read, getBookmarks } = x(new SiteKit(send));
  const first = await read({ count: 2 });
  expect(first.tweets.map(t => t.id)).toEqual(["1", "2"]);
  expect(first.nextCursor).toBeDefined();
  const second = await read({ count: 1, cursor: first.nextCursor });
  const third = await read({ count: 5, cursor: second.nextCursor });
  const last = await read({ count: 2, cursor: third.nextCursor });
  expect([second, third, last].map(p => p.tweets.map(t => t.id))).toEqual([["3"], ["4"], ["5"]]);
  await expect(getBookmarks({ cursor: third.nextCursor })).rejects.toThrow(/start the read again/);
  expect(requests.map(({ count, cursor }) => [count, cursor ?? null])).toEqual([[2, null], [2, null], [2, null], [2, "NEXT"]]);
  expect(last.nextCursor).toBeUndefined();
  initial = [item("9"), ...initial.slice(1)];
  await expect(read({ count: 1, cursor: first.nextCursor })).rejects.toThrow(/start the read again/);
});

// Each agent's x global is its own session's, and X counts them as one
// account: two sessions' requests still go a turn apart.
test("two sessions reading X at once reach it a turn apart", async () => {
  const asked: number[] = [];
  await Promise.all([site(answer(post), {}, asked).getTimeline(), site(answer(post), {}, asked).getTimeline()]);
  expect(asked).toHaveLength(2);
  expect(asked[1] - asked[0]).toBeGreaterThanOrEqual(900);
});

// On 10-29 X answered a search with x-rate-limit-limit 50 and its reset in
// epoch seconds, 15 minutes out; mem-xposts had matched "429" in the text.
test("a search X answers with 429 fails with rate_limited at the reset X named, and another session's search waits for it without asking X", async () => {
  const reset = Math.floor(Date.now() / 1000) + 900;
  const asked: number[] = [];
  const limited = { status: 429, headers: { "x-rate-limit-remaining": "0", "x-rate-limit-reset": String(reset) } };
  const named = { code: "rate_limited", detail: { host: "x.com", resetAt: reset * 1000 } };
  await expect(site({ errors: [{ message: "Rate limit exceeded", code: 88 }] }, limited, asked).search("osha")).rejects.toMatchObject(named);
  await expect(site(answer(post), {}, asked).search("osha")).rejects.toMatchObject(named);
  expect(asked).toHaveLength(1);
});

// On 10-31 search answered 404 to one transaction key in eight, on every
// use of that key, and the session kept the key, so every search after the
// first failed too.
test("a read X answers 404 with a kept transaction key is asked once more with a new key, which later reads keep; a second 404 and a write are not asked again", async () => {
  const keys: (string | null)[] = [];
  const statuses = [200, 404, 200, 200, 404, 404, 404];
  const send: Invoke = async (tool, args) => {
    if (tool === "open") return { id: 1 };
    if (tool === "pace") return args.bucket === "UserByRestId" ? { at: Date.now() } : PACE_TOOL.run(args);
    if (tool === "eval") {
      if (String(args.expression).startsWith("decodeURIComponent")) return { result: "12" };
      const job = JSON.parse(String(args.expression).match(/return run\((.*)\);\}\)\(\)$/s)![1]) as { name?: string; tx: { animationKey: string } | null };
      if (job.name === "UserByRestId") return { result: { status: 200, body: { data: { user: { result: { rest_id: "12", core: { screen_name: "fixture" } } } } } } };
      keys.push(job.tx?.animationKey ?? null);
      return { result: { status: statuses.shift(), headers: {}, body: answer(post), ...(job.tx ? {} : { tx: { keyBytes: [1], animationKey: `key${keys.length}` } }) } };
    }
    throw new Error(`no ${tool} in this Safari`);
  };
  const kit = new SiteKit(send, undefined, dir);
  const site = x(kit);
  expect((await site.getTimeline()).tweets).toHaveLength(1);
  expect((await site.getTimeline()).tweets).toHaveLength(1);
  await site.getTimeline();
  expect(keys).toEqual([null, "key1", null, "key3"]);
  await expect(site.getTimeline()).rejects.toThrow("HTTP 404");
  expect(keys).toHaveLength(6);
  const like = await site.like("1234567");
  kit.run++;
  await expect(site.like("1234567", { approved: like.draftId })).rejects.toThrow("HTTP 404");
  expect(keys).toHaveLength(7);
}, 15_000);

test("X rechecks its sender at dispatch and does not resend a DM with an unproven outcome", async () => {
  const posts: string[] = [];
  let actor = "12";
  let confirmation: object = {};
  const send: Invoke = async (tool, args) => {
    if (tool === "open") return { id: 1 };
    if (tool === "pace") return { at: Date.now() };
    if (tool !== "eval") throw new Error(`unexpected fixture tool ${tool}`);
    const expression = String(args.expression);
    if (expression.startsWith("decodeURIComponent")) return { result: "12" };
    const job = JSON.parse(expression.match(/return run\((.*)\);\}\)\(\)$/s)![1]);
    if (job.name === "UserByRestId") {
      return { result: { status: 200, body: { data: { user: { result: { rest_id: "12", core: { screen_name: "fixture" } } } } }, tx: { keyBytes: [1], animationKey: "fixture" } } };
    }
    const fixtureFetch = (url: string, init?: RequestInit) => {
      if (init?.method !== "POST") return new Response("");
      posts.push(url);
      return Response.json(confirmation);
    };
    const run = new Function("document", "fetch", `return ${expression}`);
    return { result: await run({ cookie: `twid=u%3D${actor}; ct0=synthetic`, scripts: [] }, fixtureFetch) };
  };
  const kit = new SiteKit(send, undefined, dir);
  const site = x(kit);
  const dm = (approved?: string) => site.sendDm("12-34", "hello", { approved });
  const draft = await dm();
  expect(draft).toMatchObject({ from: "@fixture (12)" });
  kit.run++;
  actor = "34";
  await expect(dm(draft.draftId)).rejects.toMatchObject({ effect: "none", message: expect.stringContaining("signed-in X account changed") });
  expect(posts).toEqual([]);

  actor = "12";
  const unconfirmed = await dm();
  kit.run++;
  await expect(dm(unconfirmed.draftId)).rejects.toMatchObject({ code: "effect_unknown" });
  kit.run++;
  await expect(dm(unconfirmed.draftId)).rejects.toThrow(/approved once already/);
  expect(posts).toHaveLength(1);

  confirmation = { entries: [{ message: { id: "901" } }] };
  const confirmed = await dm();
  kit.run++;
  expect(await dm(confirmed.draftId)).toMatchObject({ status: "sent", result: { messageId: "901" } });
  expect(posts).toHaveLength(2);
});
