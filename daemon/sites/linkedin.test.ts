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
