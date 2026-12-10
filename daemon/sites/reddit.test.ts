import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import type { Invoke } from "../call.ts";
import { PACE_TOOL } from "../pace.ts";
import { SiteKit } from "./kit.ts";
import { reddit } from "./reddit.ts";

const dir = mkdtempSync("/private/var/tmp/reddit-test-");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

type Job = { kind: string; url?: string; cursor?: string };

// reddit.com as the reddit global sees it: its one tab answers each job
// (the page it holds, or a fragment it fetched) with answer's reply, and
// asked keeps every job it was given.
function site(answer: (job: Job) => object, asked: Job[] = []) {
  const send: Invoke = async (tool, args) => {
    if (tool === "open" || tool === "goto") return { id: 1 };
    if (tool === "pace") return PACE_TOOL.run(args);
    if (tool === "eval") {
      const job = JSON.parse(String(args.expression).match(/return run\((.*)\);\}\)\(\)$/s)![1]) as Job;
      asked.push(job);
      return { result: { status: 200, ...answer(job) } };
    }
    throw new Error(`no ${tool} in this Safari`);
  };
  return reddit(new SiteKit(send, undefined, dir));
}

const post = (id: string) => ({ id, url: `https://www.reddit.com/r/t/comments/${id}/`, subreddit: "t", title: "a post", author: "op", createdAt: "", score: 1, upvoteRatio: 1, comments: 9, type: "text", link: "", text: "" });
const comment = (id: string, depth = 0) => ({ id, depth, author: "a", createdAt: "", score: 1, url: "", text: id });

// Reddit folds replies behind "more replies" and pages top-level comments
// behind a separate fragment; a read with a small limit should spend its
// requests on more of the thread's own answers before folded replies.
test("getThread with a limit reads the next top-level comments before folded replies, stops at the limit, and says more remain", async () => {
  const asked: Job[] = [];
  const thread = await site((job) => {
    if (job.kind === "page") return { post: post("abc12"), comments: [comment("c1")], more: [{ src: "/folded", cursor: "f", top: false }, { src: "/top", cursor: "t", top: true }] };
    if (job.url === "/top") return { comments: [comment("c2"), comment("c3")], more: [] };
    return { comments: [comment("r1", 1)], more: [] };
  }, asked).getThread("https://www.reddit.com/r/t/comments/abc12/a_post/", { limit: 3 });
  expect(thread.comments.map((c) => c.id)).toEqual(["c1", "c2", "c3"]);
  expect(thread.more).toBe(true);
  expect(asked.map((j) => j.url ?? j.kind)).toEqual(["page", "/top"]);
});

// A fragment can draw the very pager it was asked with; asking it again
// would post to Reddit from the owner's tab once a second, forever.
test("getThread asks each more-comments pager once, even when a fragment draws it again", async () => {
  const asked: Job[] = [];
  const again = { src: "/folded", cursor: "f", top: false };
  const thread = await site((job) => (job.kind === "page" ? { post: post("abc12"), comments: [comment("c1")], more: [again] } : { comments: [], more: [again] }), asked).getThread("abc12");
  expect(thread.comments.map((c) => c.id)).toEqual(["c1"]);
  expect(asked.map((j) => j.url ?? j.kind)).toEqual(["page", "/folded"]);
});

// A removed post can redirect to another; its comments must not come back
// as the asked post's.
test("getThread fails when the page shows a different post than the one asked for", async () => {
  await expect(site(() => ({ post: post("zzz99"), comments: [], more: [] })).getThread("abc12")).rejects.toThrow("Reddit showed post zzz99 for abc12");
});

// Until 12-09 a thread without limit stopped at 50 comments with no way to read on, and a search at 25 posts.
test("getThread and search without limit read every comment and every post", async () => {
  const comments = (from: number) => Array.from({ length: 30 }, (_, i) => comment(`c${from + i}`));
  const thread = await site((job) => job.kind === "page"
    ? { post: post("abc12"), comments: comments(0), more: [{ src: "/top", cursor: "t", top: true }] }
    : { comments: comments(30), more: [] }).getThread("abc12");
  expect(thread.comments).toHaveLength(60);
  expect(thread.more).toBe(false);
  const rows = (from: number, n: number) => Array.from({ length: n }, (_, i) => post(`p${from + i}`));
  const found = await site((job) => job.url?.includes("cursor=next") ? { results: rows(30, 10) } : { results: rows(0, 30), next: "/svc/shreddit/search/?cursor=next" }).search("machine");
  expect(found.results).toHaveLength(40);
  expect(found.nextCursor).toBeUndefined();
});

// Past its last page Reddit can answer the same results with a cursor
// again, and a loop that reads until limit would ask forever.
test("search stops paging when a page brings no new posts and gives no cursor", async () => {
  const asked: Job[] = [];
  const hit = { id: "p1", url: "", subreddit: "t", title: "", author: "", createdAt: "", score: 1, comments: 1 };
  const found = await site(() => ({ results: [hit], next: "/svc/shreddit/search/?cursor=again" }), asked).search("claude", { limit: 25 });
  expect(found.results.map((r) => r.id)).toEqual(["p1"]);
  expect(found.nextCursor).toBeUndefined();
  expect(asked).toHaveLength(2);
});

// The cursor is fetched from the owner's signed-in tab.
test.each(["/etc", "https://other.example/svc/shreddit/search/?cursor=C1", "//other.example/svc/shreddit/search/?cursor=C1", "/svc/shreddit/r/x/comments/"])("search refuses a cursor outside the Reddit search endpoint: %s", async (cursor) => {
  const asked: Job[] = [];
  await expect(site(() => ({}), asked).search("claude", { cursor })).rejects.toThrow();
  expect(asked).toHaveLength(0);
});

test("search consumes the rest of an overfilled Reddit page before asking for the next page", async () => {
  const asked: Job[] = [];
  const row = (id: string) => ({ ...post(id), link: "" });
  const read = site((job) => job.url?.includes("cursor=next")
    ? { results: [row("4")] }
    : { results: [row("1"), row("2"), row("3")], next: "/svc/shreddit/search/?cursor=next" }, asked);
  const first = await read.search("machine", { limit: 2 });
  expect(first.results.map(r => r.id)).toEqual(["1", "2"]);
  expect(first.nextCursor).toBeDefined();
  const last = await read.search("machine", { cursor: first.nextCursor, limit: 2 });
  expect(last.results.map(r => r.id)).toEqual(["3", "4"]);
  expect(last.nextCursor).toBeUndefined();
  await expect(read.search("different", { cursor: first.nextCursor, limit: 2 })).rejects.toThrow(/start the read again/);
  expect(asked.map(job => new URL(job.url!).searchParams.get("cursor"))).toEqual([null, null, "next"]);
});

test("a smaller resumed Reddit page can advance after it runs out of unread rows", async () => {
  const rows = [post("1"), post("2"), post("3")];
  const read = site(job => job.url?.includes("cursor=next")
    ? { results: [post("4")] }
    : { results: rows, next: "/svc/shreddit/search/?cursor=next" });
  const first = await read.search("machine", { limit: 2 });
  rows.pop();
  const aligned = await read.search("machine", { limit: 2 });
  expect(aligned.nextCursor).toBeDefined();
  await expect(read.search("different", { cursor: aligned.nextCursor })).rejects.toThrow(/start the read again/);
  const tail = await read.search("machine", { cursor: first.nextCursor, limit: 2 });
  expect(tail.results.map(r => r.id)).toEqual(["4"]);
  expect(tail.nextCursor).toBeUndefined();
});

test("a Reddit result page cannot send the next request to another origin", async () => {
  const asked: Job[] = [];
  const read = site(() => ({ results: [post("1")], next: "https://other.example/svc/shreddit/search/?cursor=C1" }), asked);
  await expect(read.search("fixture", { limit: 2 })).rejects.toThrow(/not a cursor from reddit\.search/);
  expect(asked.map(job => new URL(job.url!).origin)).toEqual(["https://www.reddit.com"]);
});
