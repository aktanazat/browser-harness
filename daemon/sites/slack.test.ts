import { afterAll, beforeAll, expect, jest, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Invoke } from "../call.ts";
import { PACE_TOOL } from "../pace.ts";
import { HarnessError } from "../failures.ts";
import { draftOrSend, SiteKit } from "./kit.ts";
import { slack } from "./slack.ts";

// Safari as the slack global sees it: app.slack.com's store holds one
// signed-in workspace, its web API answers each method from methods, and
// files.slack.com answers each fetch of a file with the next of files.
// asked lists the methods called; fetched, each file fetch and when it came.
type Served = { status: number; type: string; retryAfter?: string; body: Buffer };

const TEAM = { teamId: "T1", name: "Acme", domain: "acme", url: "https://acme.slack.com/", userId: "U1", signedIn: true, lastActive: true };
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const DOWNLOAD = "https://files.slack.com/files-pri/T1-F1/download/image.png";
// A file as Slack's API lists it.
const FILE = { id: "F1", name: "image.png", mimetype: "image/png", size: PNG.length, url_private: "https://files.slack.com/files-pri/T1-F1/image.png", url_private_download: DOWNLOAD };

const dir = mkdtempSync(join(tmpdir(), "slack-test-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
// Requests are paced and a 429 is waited out, on one fake clock for every
// test: the daemon's pacer keeps its turns across clients (pace.ts), and
// the daemon's clock never goes back.
beforeAll(() => {
  jest.useFakeTimers();
});
afterAll(() => {
  jest.useRealTimers();
});

// A method's answer is an object, or a list answered one per call in turn.
// goneAfter names a method whose next call reaches Slack and then fails as
// the extension answers when the tab closed before the answer came back.
// failOnce names a method whose first call fails with that error.
function safari(methods: Record<string, object | object[]>, files: Served[], opts: { goneAfter?: string; failOnce?: { method: string; error: Error } } = {}) {
  const asked: string[] = [];
  // Each web-API call with the params the page would send, and whether it
  // went as a read the daemon may ask twice.
  const calls: { method: string; params: Record<string, unknown>; read: boolean }[] = [];
  const fetched: { url: string; at: number }[] = [];
  let tabs = 0;
  let goneAfter = opts.goneAfter;
  let failOnce = opts.failOnce;
  const send: Invoke = async (tool, args) => {
    if (tool === "open") return { id: ++tabs };
    if (tool === "pace") return PACE_TOOL.run(args);
    if (tool === "eval") {
      const method = [...String(args.expression).matchAll(/\/api\/([\w.]+)/g)].at(-1)?.[1];
      if (method === undefined) return { result: { lastActiveTeamId: TEAM.teamId, teams: [TEAM] } };
      asked.push(method);
      calls.push({ method, params: JSON.parse(/Object\.entries\((\{.*?\})\)\) body\.set/s.exec(String(args.expression))?.[1] ?? "{}"), read: args.read === true });
      const answers = methods[method];
      const answer = Array.isArray(answers) ? answers.shift() : answers;
      if (failOnce?.method === method) {
        const { error } = failOnce;
        failOnce = undefined;
        throw error;
      }
      if (goneAfter === method) {
        goneAfter = undefined;
        throw new Error("that tab is gone: the user or its own page closed it 0 s ago; find it with tabs, or open it again");
      }
      const raw = answer && "raw" in answer && typeof answer.raw === "string" ? answer.raw : undefined;
      return { result: { status: 200, retryAfter: null, text: raw ?? JSON.stringify({ ok: true, ...answer }), truncated: false } };
    }
    if (tool === "fetch") {
      fetched.push({ url: String(args.url), at: Date.now() });
      const f = files.shift();
      if (!f) throw new Error("no file left to serve");
      const headers = [["content-type", f.type], ...(f.retryAfter === undefined ? [] : [["retry-after", f.retryAfter]])];
      return { status: f.status, url: String(args.url), type: f.type, headers, data: f.body.toString("base64"), truncated: false };
    }
    throw new Error(`no ${tool} in this Safari`);
  };
  const kit = new SiteKit(send, undefined, dir);
  return { client: () => waited(slack(kit).getClient()), kit, asked, calls, fetched };
}

// A draft made, then approved by its draftId in the session's next run, as
// the owner's yes comes between two REPL calls.
async function approved<T>(kit: SiteKit, write: (approved?: string) => Promise<T>): Promise<T> {
  const draft = (await waited(write())) as { status: string; draftId: string };
  expect(draft.status).toBe("draft");
  kit.run++;
  return waited(write(draft.draftId));
}

// setImmediate runs once every promise job has, and the fake clock leaves it be.
const settled = () => {
  const { promise, resolve } = Promise.withResolvers<void>();
  setImmediate(resolve);
  return promise;
};

// Work on the fake clock, which moves on 250 ms at a time once Safari has
// answered all it was asked.
async function waited<T>(work: Promise<T>): Promise<T> {
  let done = false;
  const end = () => {
    done = true;
  };
  void work.then(end, end);
  while (!done) {
    await settled();
    jest.advanceTimersByTime(250);
  }
  return work;
}

test("a file history lists downloads from the address it carries, with no files.info call, at a path in the session's folder", async () => {
  const s = safari({ "conversations.history": { messages: [{ ts: "1.0", user: "U2", files: [FILE] }] } }, [{ status: 200, type: "image/png", body: PNG }]);
  const c = await s.client();
  const file = (await waited(c.history("D1"))).messages[0]?.files?.[0];
  if (!file) throw new Error("history listed no file");
  expect(await waited(c.download(file, "listed.png"))).toEqual({ path: join(dir, "listed.png"), size: PNG.length, type: "image/png" });
  expect(readFileSync(join(dir, "listed.png"))).toEqual(PNG);
  expect(s.fetched.map((f) => f.url)).toEqual([DOWNLOAD]);
  expect(s.asked).toEqual(["conversations.history"]);
});

// Until 12-09 a download refused a file Slack listed past 50 MB.
test("a file Slack lists past 50 MB is downloaded whole", async () => {
  const s = safari({ "files.info": { file: { ...FILE, size: 60_000_000 } } }, [{ status: 200, type: "image/png", body: PNG }]);
  const c = await s.client();
  const out = join(dir, "large.png");
  expect(await waited(c.download("F1", out))).toEqual({ path: out, size: PNG.length, type: "image/png" });
  expect(readFileSync(out)).toEqual(PNG);
});

// Until 12-09 a message's attachments (unfurls, bot cards) came back as a count.
test("history carries each message's attachments whole: title, text, fields, link", async () => {
  const card = { title: "Deploy 412", title_link: "https://ci.example/412", text: "web: passed\napi: failed", fields: [{ title: "Branch", value: "main" }], fallback: "Deploy 412 failed" };
  const s = safari({ "conversations.history": { messages: [{ ts: "1.0", bot_id: "B1", text: "", attachments: [card] }] } }, []);
  const c = await s.client();
  expect((await waited(c.history("C1"))).messages[0]).toMatchObject({ attachments: [card] });
});

test("an answer that is not JSON is told whole in the error, past 200 characters", async () => {
  const page = `<!DOCTYPE html><title>Slack is down</title>${"<p>maintenance</p>".repeat(30)}<footer>status.slack.com</footer>`;
  const s = safari({ "conversations.history": { raw: page } }, []);
  const c = await s.client();
  await expect(waited(c.history("C1"))).rejects.toThrow(`did not answer with JSON (HTTP 200): ${page}`);
});

// Until 12-09 a file past 50,000,000 bytes was refused; its bytes go from this process, not the bridge.
test("a file past 50 MB is drafted for upload whole", async () => {
  writeFileSync(join(dir, "large.bin"), Buffer.alloc(50_000_001, 1));
  const s = safari({}, []);
  const c = await s.client();
  expect(await waited(c.upload("C1", "large.bin"))).toMatchObject({ status: "draft", action: `upload ${join(dir, "large.bin")} (50000001 bytes) to C1` });
});

// On 10-07 a burst of Akyl's image downloads drew a 429. A page reads only
// a few of files.slack.com's headers, so its Retry-After may not come.
test.each([
  ["the seconds its Retry-After names", "1", 1_000],
  ["5 s, when no Retry-After comes", undefined, 5_000],
])("a file Slack answers with 429 is fetched again after %s", async (_, retryAfter, wait) => {
  const s = safari({ "files.info": { file: FILE } }, [{ status: 429, type: "text/plain", retryAfter, body: Buffer.from("ratelimited") }, { status: 200, type: "image/png", body: PNG }]);
  const c = await s.client();
  const out = join(dir, `after-${wait}.png`);
  await waited(c.download("F1", out));
  expect(readFileSync(out)).toEqual(PNG);
  const [first, second] = s.fetched.map((f) => f.at);
  expect(second - first).toBeGreaterThanOrEqual(wait);
  expect(second - first).toBeLessThan(wait + 1_000);
});

test("a web page in place of a file's bytes fails, and nothing is saved", async () => {
  const s = safari({ "files.info": { file: FILE } }, [{ status: 200, type: "text/html; charset=utf-8", body: Buffer.from("<!DOCTYPE html><title>Sign in | Slack</title>") }]);
  const c = await s.client();
  const out = join(dir, "signed-out.png");
  await expect(waited(c.download("F1", out))).rejects.toThrow("Slack answered a web page for file F1, not its image/png");
  expect(existsSync(out)).toBe(false);
});

// Edits and deletes act on the owner's own messages in his name: an
// unapproved call must change nothing and show what would be replaced.
const OLD = { "conversations.history": { messages: [{ ts: "7.0", user: "U1", text: "old text" }] } };

test("update without approval sends nothing and shows the text it would replace", async () => {
  const s = safari(OLD, []);
  const draft = await waited((await s.client()).update("D1", "7.0", "new text"));
  expect(draft).toMatchObject({ status: "draft", text: "new text", was: "old text" });
  expect(s.asked).toEqual(["conversations.history"]);
});

test("delete without approval sends nothing and shows the message it would remove", async () => {
  const s = safari(OLD, []);
  const draft = await waited((await s.client()).delete("D1", "7.0"));
  expect(draft).toMatchObject({ status: "draft", text: "old text" });
  expect(s.asked).toEqual(["conversations.history"]);
});

// An admin's delete of a member's message is permanent.
test("delete refuses a message someone else wrote, even approved, and deletes nothing", async () => {
  const s = safari({ "conversations.history": { messages: [{ ts: "7.0", user: "U2", text: "lgtm" }] } }, []);
  await expect(waited((await s.client()).delete("D1", "7.0", { approved: true }))).rejects.toThrow("message 7.0 in D1 is not the owner's");
  expect(s.asked).toEqual(["conversations.history"]);
});

// A file replace deletes files from Slack for good. Only the owner's file
// it took off the message goes, never a file someone else put there, and
// only once the message read back carries the new file.
const upload = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("OK") });
afterAll(() => upload.stop(true));
const withFiles = (files: object[]) => ({ messages: [{ ts: "7.0", user: "U1", text: "the report", files }] });
const POSTED = withFiles([{ id: "F_OLD", name: "report.html", user: "U1" }, { id: "F_THEIRS", name: "chart.png", user: "U2" }]);

function replacing(readBack: object) {
  writeFileSync(join(dir, "report.html"), "<p>new</p>");
  return safari({ "conversations.history": [POSTED, POSTED, readBack], "files.getUploadURLExternal": { upload_url: `${upload.url}upload`, file_id: "F_NEW" } }, []);
}

test("an approved file replace deletes the owner's file it replaced and not another's", async () => {
  const s = replacing(withFiles([{ id: "F_NEW", name: "report.html", user: "U1" }]));
  const c = await s.client();
  const sent = await approved(s.kit, (ok) => c.update("C1", "7.0", null, { files: ["report.html"], approved: ok }));
  expect(sent).toMatchObject({ status: "sent", result: { files: ["F_NEW"], deleted: ["F_OLD"] } });
  expect(s.calls.filter((x) => x.method === "files.delete").map((x) => x.params.file)).toEqual(["F_OLD"]);
});

test("a file replace whose message does not show the new file deletes nothing", async () => {
  const s = replacing(withFiles([]));
  const c = await s.client();
  await expect(approved(s.kit, (ok) => c.update("C1", "7.0", null, { files: ["report.html"], approved: ok }))).rejects.toThrow("message 7.0 carries no files, without F_NEW");
  expect(s.calls.filter((x) => x.method === "files.delete")).toEqual([]);
});

// A retried postThread would post the top message and earlier replies again.
test("postThread that fails midway names the top message and the replies already posted", async () => {
  const s = safari({ "chat.postMessage": [{ ts: "9.0", channel: "D1" }, { ts: "9.1" }, { ok: false, error: "msg_too_long" }] }, []);
  const c = await s.client();
  await expect(approved(s.kit, (ok) => c.postThread("D1", "summary", ["details 1", "details 2"], { approved: ok }))).rejects.toThrow("postThread posted the top message 9.0 in D1 and 1 of 2 replies, then failed");
});

// Audit SH-25: called again after such a failure, postThread posted a
// second top message. Its next draft says what is left, and its send posts
// only that, under the top message already posted.
test("postThread called again after a failure part way posts only the remaining replies, under the same top message", async () => {
  const s = safari({ "chat.postMessage": [{ ts: "9.0", channel: "D1" }, { ts: "9.1" }, { ok: false, error: "msg_too_long" }, { ts: "9.2" }] }, []);
  const c = await s.client();
  const thread = (ok?: string) => c.postThread("D1", "summary", ["details 1", "details 2"], { approved: ok });
  await expect(approved(s.kit, thread)).rejects.toThrow("postThread posted the top message 9.0");
  s.kit.run++;
  const draft = await waited(thread());
  expect(draft.action).toBe("post the last 1 thread reply of 2 under message 9.0 in D1 (the top message and 1 thread reply were posted before a failure)");
  s.kit.run++;
  const sent = await waited(thread(draft.draftId));
  expect(sent).toMatchObject({ status: "sent", result: { ts: "9.0", channel: "D1", replies: ["9.1", "9.2"], resumed: true } });
  expect(s.calls.map((x) => [x.params.text, x.params.thread_ts])).toEqual([["summary", undefined], ["details 1", "9.0"], ["details 2", "9.0"], ["details 2", "9.0"]]);
});

test("a Slack thread with unconfirmed reply delivery cannot be resumed blindly", async () => {
  const s = safari({ "chat.postMessage": [{ ts: "9.0", channel: "D1" }, {}, { ts: "9.2" }] }, []);
  const client = await s.client();
  const thread = (ok?: string) => client.postThread("D1", "summary", ["first", "second"], { approved: ok });
  await expect(approved(s.kit, thread)).rejects.toMatchObject({ code: "effect_unknown", effect: "possibly_effected", message: expect.stringContaining("reply 1") });
  await expect(waited(thread())).rejects.toMatchObject({ code: "effect_unknown" });
  expect(s.calls.filter((x) => x.method === "chat.postMessage").map((x) => x.params.text)).toEqual(["summary", "first"]);
});

test("Slack confirms a reply by its message identity before drafting the remaining replies", async () => {
  const replyLog: { ts: string; client_msg_id: unknown }[] = [];
  const s = safari({ "chat.postMessage": [{ ts: "9.0", channel: "D1" }, {}, { ts: "9.2" }], "conversations.replies": { messages: replyLog } }, []);
  const client = await s.client();
  const thread = (ok?: string) => client.postThread("D1", "summary", ["first", "second"], { approved: ok });
  await expect(approved(s.kit, thread)).rejects.toMatchObject({ code: "effect_unknown" });
  replyLog.push({ ts: "9.1", client_msg_id: s.calls.at(-1)?.params.client_msg_id });
  const sent = await approved(s.kit, thread);
  expect(sent).toMatchObject({ status: "sent", result: { replies: ["9.1", "9.2"], resumed: true } });
  expect(s.calls.filter((x) => x.method === "chat.postMessage").map((x) => x.params.text)).toEqual(["summary", "first", "second"]);
});

test("Slack allows a retry after it definitely refused the thread because the workspace was signed out", async () => {
  const s = safari({ "chat.postMessage": [{ ok: false, error: "invalid_auth" }, { ts: "9.0", channel: "D1" }] }, []);
  const client = await s.client();
  const thread = (ok?: string) => client.postThread("D1", "summary", [], { approved: ok });
  await expect(approved(s.kit, thread)).rejects.toThrow("invalid_auth");
  expect(await approved(s.kit, thread)).toMatchObject({ status: "sent", result: { ts: "9.0" } });
});

// On 11-04 chained postMessage calls put a "thread reply" at the top level
// when the top message's ts was read from the wrong field.
test("postThread posts every reply in the thread of the top message it just posted", async () => {
  const s = safari({ "chat.postMessage": { ts: "9.0", channel: "D1" } }, []);
  const c = await s.client();
  const sent = await approved(s.kit, (ok) => c.postThread("D1", "summary", ["details 1", "details 2"], { approved: ok }));
  expect(sent.status).toBe("sent");
  expect(s.calls.map((x) => x.params.thread_ts)).toEqual([undefined, "9.0", "9.0"]);
});

// Audit SH-21 and E-10: approval was a flag the model set. It sent on a
// first call no one saw, sent other text to another channel than the
// draft's, and could be set in the same script that drafted.
test("approved: true sends nothing; approval takes the draft's id", async () => {
  const s = safari({ "chat.postMessage": { ts: "1.0", channel: "C1" } }, []);
  const c = await s.client();
  await expect(waited(c.postMessage("C1", "never shown", { approved: true }))).rejects.toThrow("nothing was sent: approved takes the draftId");
  await expect(waited(c.postMessage("C1", "never shown", { approved: "0123456789ab" }))).rejects.toThrow("nothing was sent: no draft 0123456789ab");
  expect(s.asked).toEqual([]);
});

test("a draft's id approves only that draft's text, channel and sender, once, and not in the run that made it", async () => {
  const s = safari({ "chat.postMessage": { ts: "1.0", channel: "C1" } }, []);
  const c = await s.client();
  const draft = await waited(c.postMessage("C1", "the text the owner saw"));
  expect(draft).toMatchObject({ status: "draft", to: "C1", from: "Acme (acme.slack.com, T1), as U1", text: "the text the owner saw" });
  await expect(waited(c.postMessage("C1", "the text the owner saw", { approved: draft.draftId }))).rejects.toThrow("made in this same run");
  s.kit.run++;
  await expect(waited(c.postMessage("C1", "other text", { approved: draft.draftId }))).rejects.toThrow("nothing was sent: this post in C1 is not draft");
  await expect(waited(c.postMessage("C2", "the text the owner saw", { approved: draft.draftId }))).rejects.toThrow("nothing was sent: this post in C2 is not draft");
  expect(s.asked).toEqual([]);
  expect(await waited(c.postMessage("C1", "the text the owner saw", { approved: draft.draftId }))).toMatchObject({ status: "sent", draftId: draft.draftId, result: { ts: "1.0" } });
  await expect(waited(c.postMessage("C1", "the text the owner saw", { approved: draft.draftId }))).rejects.toThrow("approved once already");
  expect(s.calls).toEqual([{ method: "chat.postMessage", params: { channel: "C1", text: "the text the owner saw" }, read: false }]);
});

test("Slack will not publish if the workspace's session now belongs to another user", async () => {
  let owner = "U2";
  let storedUser = "U1";
  const shared: string[] = [];
  const send: Invoke = async (tool, args) => {
    if (tool === "open") return { id: 1 };
    if (tool === "pace") return { at: Date.now() };
    if (tool !== "eval") throw new Error(`unexpected fixture tool ${tool}`);
    const config = { lastActiveTeamId: "T1", teams: { T1: { id: "T1", name: "Acme", domain: "acme", user_id: storedUser, token: "synthetic" } } };
    const run = new Function("localStorage", "fetch", `return ${String(args.expression)}`);
    const fetchFixture = (url: string, init: { body: FormData }) => {
      if (url.endsWith("/auth.test")) return Response.json({ ok: true, team_id: "T1", user_id: owner });
      shared.push(String(init.body.get("text")));
      if (shared.at(-1) === "top") owner = storedUser = "U2";
      return Response.json({ ok: true, ts: `${shared.length}.0`, channel: "C1" });
    };
    return { result: await run({ getItem: () => JSON.stringify(config) }, fetchFixture) };
  };
  const kit = new SiteKit(send, undefined, dir);
  const client = await slack(kit).getClient();
  const draft = await client.postMessage("C1", "hello");
  kit.run++;
  await expect(client.postMessage("C1", "hello", { approved: draft.draftId })).rejects.toMatchObject({ effect: "none", message: expect.stringContaining("approved Slack sender") });
  expect(shared).toEqual([]);

  owner = "U1";
  const current = await client.postMessage("C1", "hello");
  kit.run++;
  expect(await client.postMessage("C1", "hello", { approved: current.draftId })).toMatchObject({ status: "sent" });
  expect(shared).toEqual(["hello"]);

  const draftThread = await client.postThread("C1", "top", ["reply"]);
  kit.run++;
  await expect(client.postThread("C1", "top", ["reply"], { approved: draftThread.draftId })).rejects.toThrow(/restore the approved Slack account/);
  const replacement = await slack(kit).getClient();
  await expect(replacement.postThread("C1", "top", ["reply"])).rejects.toThrow(/different Slack sender already started this thread/);
  expect(shared).toEqual(["hello", "top"]);

  owner = storedUser = "U1";
  const resumed = await client.postThread("C1", "top", ["reply"]);
  kit.run++;
  expect(await client.postThread("C1", "top", ["reply"], { approved: resumed.draftId })).toMatchObject({ status: "sent", result: { resumed: true } });
  expect(shared).toEqual(["hello", "top", "reply"]);
});

// On 11-16 an upload's first request, a read, got no answer and the daemon
// said nothing was sent (effect none), yet the draft was spent; the agent
// then posted through Slack's composer, which no draft guards.
const UNANSWERED = () => new HarnessError("command_failed", "Load failed: a request got no answer", { effect: "none" });

test("an approved upload whose first request got no answer can be approved again", async () => {
  writeFileSync(join(dir, "report.html"), "<p>new</p>");
  const s = safari({ "files.getUploadURLExternal": { upload_url: `${upload.url}upload`, file_id: "F_NEW" }, "files.completeUploadExternal": { files: [{ id: "F_NEW" }] } }, [], { failOnce: { method: "files.getUploadURLExternal", error: UNANSWERED() } });
  const c = await s.client();
  const draft = await waited(c.upload("C1", "report.html"));
  s.kit.run++;
  await expect(waited(c.upload("C1", "report.html", { approved: draft.draftId }))).rejects.toThrow("can be approved again");
  s.kit.run++;
  expect(await waited(c.upload("C1", "report.html", { approved: draft.draftId }))).toMatchObject({ status: "sent", result: { file: "F_NEW" } });
});

// A write whose answer was lost may have gone through: the daemon calls it
// possibly effected (failures.ts), and its draft stays spent.
test("an approved post whose answer was lost is not approved again", async () => {
  const s = safari({ "chat.postMessage": { ts: "1.0", channel: "C1" } }, [], { failOnce: { method: "chat.postMessage", error: new HarnessError("effect_unknown", "Load failed") } });
  const c = await s.client();
  const draft = await waited(c.postMessage("C1", "hello"));
  s.kit.run++;
  await expect(waited(c.postMessage("C1", "hello", { approved: draft.draftId }))).rejects.toThrow("Load failed");
  s.kit.run++;
  await expect(waited(c.postMessage("C1", "hello", { approved: draft.draftId }))).rejects.toThrow("approved once already");
});

test("a file replace whose second file failed after the first one's bytes went up is not approved again", async () => {
  writeFileSync(join(dir, "a.html"), "<p>a</p>");
  writeFileSync(join(dir, "b.html"), "<p>b</p>");
  const s = safari({ "conversations.history": POSTED, "files.getUploadURLExternal": [{ upload_url: `${upload.url}upload`, file_id: "F_A" }, { upload_url: "http://127.0.0.1:1/upload", file_id: "F_B" }] }, []);
  const c = await s.client();
  const update = (ok?: string) => c.update("C1", "7.0", null, { files: ["a.html", "b.html"], approved: ok });
  await expect(approved(s.kit, update)).rejects.toThrow("could not reach 127.0.0.1:1");
  s.kit.run++;
  await expect(waited(update(s.kit.drafts.keys().next().value))).rejects.toThrow("approved once already");
});

// Audit SH-24: the extension says a tab is gone after the request left it
// too, and the kit sent a post again in a new tab: two posts.
test("an approved post whose tab vanished after the request ran is not sent again", async () => {
  const s = safari({ "chat.postMessage": { ts: "1.0", channel: "C1" } }, [], { goneAfter: "chat.postMessage" });
  const c = await s.client();
  const failed = await approved(s.kit, (ok) => c.postMessage("C1", "hello", { approved: ok })).then(() => undefined, (e: unknown) => e);
  expect(failed).toMatchObject({ code: "effect_unknown", message: expect.stringContaining("may have gone through; it was not sent again") });
  expect(s.asked).toEqual(["chat.postMessage"]);
});

test("a read whose tab vanished is still asked again in a new tab", async () => {
  const s = safari({ "conversations.history": { messages: [{ ts: "1.0", user: "U2", text: "hi" }] } }, [], { goneAfter: "conversations.history" });
  const c = await s.client();
  expect((await waited(c.history("C1"))).messages).toHaveLength(1);
  expect(s.asked).toEqual(["conversations.history", "conversations.history"]);
});

// A read whose answer was lost may be asked again at once; a post may not
// (mission.ts holds a lost post's retry). On 11-04 a lost messageAt answer
// blocked the same read for four calls (MineSessionD-7).
test("web-API reads go out as reads the daemon may repeat, and a post does not", async () => {
  const s = safari({ "conversations.history": { messages: [{ ts: "1.0", text: "hi" }] }, "chat.postMessage": { ts: "2.0", channel: "C1" } }, []);
  const c = await s.client();
  await waited(c.messageAt("C1", "1.0"));
  await approved(s.kit, (ok) => c.postMessage("C1", "hello", { approved: ok }));
  expect(s.calls.map(({ method, read }) => ({ method, read }))).toEqual([{ method: "conversations.history", read: true }, { method: "chat.postMessage", read: false }]);
});

// On 11-04 every first Slack call of a turn failed: the kit's tab had
// closed as the turn ended, and the daemon opened it again fresh as a new
// tab and refused the eval there. The kit's parked page holds nothing, so
// the call runs once more in that tab.
test("a call whose tab was opened again fresh after the turn ended runs there", async () => {
  const evalTabs: unknown[] = [];
  let stale = true;
  const send: Invoke = async (tool, args) => {
    if (tool === "open") return { id: 1 };
    if (tool === "pace") return PACE_TOOL.run(args);
    if (tool !== "eval") throw new Error(`no ${tool} in this Safari`);
    evalTabs.push(args.tab);
    if (args.tab === 1 && stale) {
      stale = false;
      throw new Error("tab 1 had closed as its agent's turn ended at Nov 4 at 9:04 AM; it is open again on https://app.slack.com/safari-repl, loaded fresh as tab 2, so its refs and anything typed there are gone: an eval that only reads can run there again; else snapshot it, then act");
    }
    return { result: { lastActiveTeamId: TEAM.teamId, teams: [TEAM] } };
  };
  const kit = slack(new SiteKit(send, undefined, dir));
  expect(await waited(kit.listWorkspaces())).toEqual([TEAM]);
  await waited(kit.listWorkspaces());
  expect(evalTabs).toEqual([1, 2, 2]);
});

// On 11-17 getClient("openfunnel") found no workspace, though Safari held
// one named "OpenFunnel" (its domain is another word).
test("getClient finds a workspace by its name, case aside", async () => {
  const named = { ...TEAM, teamId: "T2", name: "OpenFunnel", domain: "openfunnel-hq", url: "https://openfunnel-hq.slack.com/" };
  const send: Invoke = async (tool, args) => {
    if (tool === "open") return { id: 1 };
    if (tool === "pace") return PACE_TOOL.run(args);
    if (tool !== "eval") throw new Error(`no ${tool} in this Safari`);
    return { result: { lastActiveTeamId: TEAM.teamId, teams: [TEAM, named] } };
  };
  const kit = slack(new SiteKit(send, undefined, dir));
  expect(await waited(kit.getClient("openfunnel"))).toBeDefined();
  await expect(waited(kit.getClient("nobody"))).rejects.toThrow('no workspace "nobody"');
});

// On 11-16 a Slack upload refused before it left (CORS, effect none) used
// its approved draft up, and the retry needed a new draft and the owner's
// yes again. One that may have gone out, or whose earlier step went
// through (Gmail's Send clicked, then a wait that met a restarting
// daemon), still sends once.
test("an approved send that failed before anything left can go again with the same draft; one that may have gone out cannot", async () => {
  const kit = new SiteKit(async () => ({}), undefined, dir);
  let fail: HarnessError | undefined = new HarnessError("command_failed", "Load failed (CORS)", { effect: "none" });
  let clicks = false;
  const post = (approved?: string) => draftOrSend(kit, { site: "slack", action: "post", to: "C1", text: "hello", approved, send: async () => {
    if (clicks) await kit.invoke("click", { tab: 1, ref: "1" });
    if (fail) throw fail;
    return "ok";
  } });
  const draft = (await post()) as { draftId: string };
  kit.run++;
  await expect(post(draft.draftId)).rejects.toThrow("Load failed (CORS)");
  fail = undefined;
  expect(await post(draft.draftId)).toMatchObject({ status: "sent", result: "ok" });
  for (const [failure, click] of [[new HarnessError("effect_unknown", "the tab closed while the post was out"), false], [new HarnessError("unavailable", "the daemon is restarting; try again in 2 s", { effect: "none" }), true]] as const) {
    const next = (await post()) as { draftId: string };
    kit.run++;
    fail = failure;
    clicks = click;
    await expect(post(next.draftId)).rejects.toThrow(failure.message);
    fail = undefined;
    await expect(post(next.draftId)).rejects.toThrow("approved once already");
  }
});

test("Slack scan exposes channel and thread continuations without dropping a reply on the next page", async () => {
  const s = safari({
    "conversations.history": [
      { messages: [{ ts: "9.0", text: "Parent", reply_count: 2 }], response_metadata: { next_cursor: "fixture-history" } },
      { messages: [{ ts: "8.0", text: "Earlier top message" }] },
    ],
    "conversations.replies": [
      { messages: [{ ts: "9.0", text: "Parent" }, { ts: "9.1", text: "First reply" }], response_metadata: { next_cursor: "fixture-thread" } },
      { messages: [{ ts: "9.0", text: "Parent" }, { ts: "9.2", text: "Next reply" }] },
    ],
  }, []);
  const client = await s.client();
  const scan = await waited(client.scan("C1"));
  const historyCursor = scan.nextCursor!;
  const cursor = scan.threads[0].nextCursor!;
  expect(scan).toMatchObject({ messages: [{ ts: "9.0" }, { ts: "9.1" }], hasMore: true, threads: [{ ts: "9.0" }] });
  expect(typeof historyCursor).toBe("string");
  expect(typeof cursor).toBe("string");
  await expect(waited(client.replies("C1", "9.9", { cursor }))).rejects.toThrow("continuation no longer identifies");
  await expect(waited(client.scan("C2", { cursor: historyCursor }))).rejects.toThrow("continuation no longer identifies");
  const options = { cursor, oldest: "9.0", latest: "10.0" };
  expect(await waited(client.replies("C1", "9.0", options))).toMatchObject({ messages: [{ ts: "9.2" }], hasMore: false, nextCursor: null });
  expect(await waited(client.scan("C1", { cursor: historyCursor }))).toMatchObject({ messages: [{ ts: "8.0" }], hasMore: false, nextCursor: null, threads: [] });
  expect(s.calls.map(({ params }) => params.cursor)).toEqual([undefined, undefined, "fixture-thread", "fixture-history"]);
  expect(s.calls[2].params).not.toHaveProperty("oldest");
  expect(s.calls[2].params).not.toHaveProperty("latest");
  await expect(waited(client.history("C1", { cursor: "fixture-history" }))).rejects.toThrow("use the nextCursor returned by this Slack reader");
});

test("Slack scan reports replies that Slack shortened even when it supplied no continuation", async () => {
  const s = safari({
    "conversations.history": { messages: [{ ts: "9.0", text: "Parent", reply_count: 2 }] },
    "conversations.replies": { messages: [{ ts: "9.0", text: "Parent" }], has_more: true },
  }, []);
  const client = await s.client();
  expect(await waited(client.scan("C1"))).toMatchObject({
    messages: [{ ts: "9.0" }], hasMore: true, nextCursor: null, threads: [{ ts: "9.0", nextCursor: null }],
  });
});
