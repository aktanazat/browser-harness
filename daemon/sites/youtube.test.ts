import { expect, test } from "bun:test";
import type { Invoke } from "../call.ts";
import { SiteKit } from "./kit.ts";
import { youtube } from "./youtube.ts";

function comments(ids: string[], next?: string) {
  const items: object[] = ids.map(id => ({ commentThreadRenderer: { commentViewModel: { commentViewModel: { commentKey: id } } } }));
  if (next) items.push({ continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token: next } } } });
  return {
    onResponseReceivedEndpoints: [{ appendContinuationItemsAction: { continuationItems: items } }],
    frameworkUpdates: { entityBatchUpdate: { mutations: ids.map(id => ({ entityKey: id, payload: { commentEntityPayload: { properties: { commentId: id } } } })) } },
  };
}

test("a YouTube comment continuation reads skipped comments before moving to the next server page", async () => {
  const tokens: string[] = [];
  const invoke: Invoke = async (tool, args) => {
    if (tool === "open") return { id: 1 };
    if (tool !== "eval") throw new Error(`unexpected fixture tool ${tool}`);
    const run = new Function("ytcfg", "fetch", `return ${String(args.expression)}`);
    const fetchFixture = (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      if (body.videoId) {
        const section = { itemSectionRenderer: { sectionIdentifier: "comment-item-section", contents: [{ continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token: "first" } } } }] } };
        return Response.json({ contents: { twoColumnWatchNextResults: { results: { results: { contents: [section] } } } } });
      }
      tokens.push(body.continuation);
      if (body.continuation === "first") return Response.json(comments(["c1", "c2", "c3"], "next"));
      if (body.continuation === "next") return Response.json(comments(["c4"]));
      throw new Error("unexpected fixture continuation");
    };
    return { result: await run({ get: () => "synthetic" }, fetchFixture) };
  };
  const read = youtube(new SiteKit(invoke));
  const video = "fixture-123";
  const first = await read.getComments(video, { limit: 2 });
  expect(first.comments.map(row => row.id)).toEqual(["c1", "c2"]);
  expect(first.continuation).toBeDefined();
  const last = await read.getComments(video, { limit: 2, continuation: first.continuation });
  expect(last.comments.map(row => row.id)).toEqual(["c3", "c4"]);
  expect(last.continuation).toBeUndefined();
  await expect(read.getComments("fixture-456", { continuation: first.continuation })).rejects.toThrow(/start the read again/);
  expect(tokens).toEqual(["first", "first", "next"]);
  const aligned = await read.getComments(video, { limit: 3 });
  expect(aligned.continuation).toBeDefined();
  await expect(read.getComments("fixture-456", { continuation: aligned.continuation })).rejects.toThrow(/start the read again/);
});

// Until 12-09 a read without limit stopped at 20 comments.
test("a YouTube comment read without limit takes every comment across pages", async () => {
  const invoke: Invoke = async (tool, args) => {
    if (tool === "open") return { id: 1 };
    if (tool !== "eval") throw new Error(`unexpected fixture tool ${tool}`);
    const run = new Function("ytcfg", "fetch", `return ${String(args.expression)}`);
    const fetchFixture = (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      if (body.videoId) {
        const section = { itemSectionRenderer: { sectionIdentifier: "comment-item-section", contents: [{ continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token: "first" } } } }] } };
        return Response.json({ contents: { twoColumnWatchNextResults: { results: { results: { contents: [section] } } } } });
      }
      const ids = (from: number) => Array.from({ length: 15 }, (_, i) => `c${from + i}`);
      return Response.json(body.continuation === "first" ? comments(ids(1), "next") : comments(ids(16)));
    };
    return { result: await run({ get: () => "synthetic" }, fetchFixture) };
  };
  const all = await youtube(new SiteKit(invoke)).getComments("fixture-789");
  expect(all.comments.map(row => row.id)).toEqual(Array.from({ length: 30 }, (_, i) => `c${i + 1}`));
  expect(all.continuation).toBeUndefined();
});

// Until 12-09 a search without limit answered the first 10 videos and dropped the rest.
test("a YouTube search without limit reads every result page", async () => {
  const videos = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ videoRenderer: { videoId: `v${from + i}` } }));
  const invoke: Invoke = async (tool, args) => {
    if (tool === "open") return { id: 1 };
    if (tool !== "eval") throw new Error(`unexpected fixture tool ${tool}`);
    const run = new Function("ytcfg", "fetch", `return ${String(args.expression)}`);
    const fetchFixture = (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      if (body.continuation === undefined) {
        const sections = [{ itemSectionRenderer: { contents: videos(0, 8) } }, { continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token: "more" } } } }];
        return Response.json({ contents: { twoColumnSearchResultsRenderer: { primaryContents: { sectionListRenderer: { contents: sections } } } } });
      }
      return Response.json({ onResponseReceivedCommands: [{ appendContinuationItemsAction: { continuationItems: [{ itemSectionRenderer: { contents: videos(8, 7) } }] } }] });
    };
    return { result: await run({ get: () => "synthetic" }, fetchFixture) };
  };
  const read = youtube(new SiteKit(invoke));
  expect((await read.search("fixture")).map((hit) => hit.videoId)).toEqual(Array.from({ length: 15 }, (_, i) => `v${i}`));
  expect(await read.search("fixture", { limit: 3 })).toHaveLength(3);
});
