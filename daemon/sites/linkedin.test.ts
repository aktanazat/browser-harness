import { expect, test } from "bun:test";
import type { Invoke } from "../call.ts";
import { SiteKit } from "./kit.ts";
import { linkedin } from "./linkedin.ts";

test("LinkedIn rechecks who will send and does not resend an unconfirmed message", async () => {
  const wrote: { mailboxUrn: string }[] = [];
  let dispatchedAs = "other";
  let reply: object = {};
  const invoke: Invoke = async (tool, args) => {
    if (tool === "open") return { id: 1 };
    if (tool === "pace") return { at: Date.now() };
    if (tool !== "eval") throw new Error(`unexpected fixture tool ${tool}`);
    const expression = String(args.expression);
    const job = JSON.parse(expression.match(/return run\((.*)\);\}\)\(\)$/s)![1]);
    const run = new Function("document", "fetch", `return ${expression}`);
    const fetchFixture = (url: string, init?: RequestInit) => {
      if (url.endsWith("/me")) {
        const id = job.method === "POST" ? dispatchedAs : "owner";
        const profile = { included: [{ $type: "com.linkedin.voyager.identity.shared.MiniProfile", entityUrn: `urn:li:fs_miniProfile:${id}`, firstName: "Owner" }] };
        const response = Response.json(profile);
        Object.defineProperty(response, "url", { value: url });
        return response;
      }
      if (init?.method !== "POST") throw new Error(`unexpected fixture request ${url}`);
      wrote.push(JSON.parse(String(init.body)));
      return Response.json(reply);
    };
    return { result: await run({ cookie: "JSESSIONID=synthetic" }, fetchFixture) };
  };
  const kit = new SiteKit(invoke);
  const site = linkedin(kit);
  const message = (approved?: string) => site.sendMessage({ conversationId: "2-fixture", text: "hello", approved });
  const draft = await message();
  expect(draft).toMatchObject({ from: "Owner (owner)" });
  kit.run++;
  await expect(message(draft.draftId)).rejects.toMatchObject({ effect: "none", message: expect.stringContaining("approved LinkedIn sender") });
  expect(wrote).toEqual([]);

  dispatchedAs = "owner";
  const uncertain = await message();
  kit.run++;
  await expect(message(uncertain.draftId)).rejects.toMatchObject({ code: "effect_unknown" });
  kit.run++;
  await expect(message(uncertain.draftId)).rejects.toThrow(/approved once already/);
  expect(wrote).toMatchObject([{ mailboxUrn: "urn:li:fsd_profile:owner" }]);

  reply = { data: { value: { backendUrn: "urn:li:messagingMessage:message_7" } } };
  const confirmed = await message();
  kit.run++;
  expect(await message(confirmed.draftId)).toMatchObject({ status: "sent", result: { conversationId: "2-fixture", messageId: "message_7" } });
  expect(wrote).toHaveLength(2);
});

test.each(["people", "companies"] as const)("LinkedIn %s search offers the next page after a short result page", async kind => {
  const offsets: number[] = [];
  const invoke: Invoke = async (tool, args) => {
    if (tool === "open") return { id: 1 };
    if (tool === "pace") return { at: Date.now() };
    if (tool !== "eval") throw new Error(`unexpected fixture tool ${tool}`);
    const { path, method } = JSON.parse(String(args.expression).match(/return run\((.*)\);\}\)\(\)$/s)![1]);
    const url = new URL(path, "https://www.linkedin.com");
    if (method !== "GET" || url.pathname !== "/search/dash/clusters") throw new Error("unexpected fixture request");
    const start = Number(url.searchParams.get("start"));
    const id = start === 0 ? "first" : "last";
    offsets.push(start);
    const urn = `urn:li:${kind === "people" ? "fsd_profile" : "fsd_company"}:${id}`;
    return { result: { status: 200, url: url.href, body: {
      data: { paging: { start, count: 10, total: start < 100 ? 11 : 1000 }, elements: start < 100 ? [{ items: [{ itemUnion: { "*entityResult": urn } }] }] : [] },
      included: [{ entityUrn: urn, title: { text: id } }],
    } } };
  };
  const site = linkedin(new SiteKit(invoke));
  const search = kind === "people" ? site.searchPeople : site.searchCompanies;
  const initial = await search("Example");
  expect(initial).toMatchObject({ results: [{ id: "first" }], nextStart: 10, total: 11 });
  const last = await search("Example", { start: initial.nextStart });
  expect(last).toMatchObject({ results: [{ id: "last" }], total: 11 });
  expect(last).not.toHaveProperty("nextStart");
  const empty = await search("Example", { start: 100 });
  expect(empty.results).toEqual([]);
  expect(empty).not.toHaveProperty("nextStart");
  expect(offsets).toEqual([0, 10, 100]);
});
