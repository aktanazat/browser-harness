import { afterEach, expect, jest, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Invoke } from "../call.ts";
import { gmail, googleDocs, googleSheets, type GmailThreadSummary } from "./google.ts";
import { SiteKit } from "./kit.ts";
import { BROWSER_NAME } from "../front.ts";

// Safari as the gmail global sees it: the n-th tab opened lands on the Gmail
// inbox of account landing[n - 1]. In a live tab, an eval that sets a search
// hash runs that search on mailbox, one that reads the list gets the rows
// the search found, and any other answers with the print view of a thread
// holding messages, each as read in the page (google.ts).
const ID = "18c2f0a1b2c3d4e5";
const THREAD = "19a0c3d4e5f60718";
const OLDER = "19a0c3d4e5f60700";

type Message = { from: string; date: string; lines: string[]; body: string; attachments: { url: string; name: string; size: string }[] };

// A message in the fake mailbox: its thread's id, when it came (the time its
// id carries), whether it matches the search waited on (the owner's reply
// does not match from:them), when Gmail's search begins to list it, which
// can be after it came, and the time Gmail dates it at, which can be a
// moment after it came.
type Mail = { thread: string; at: number; hit: boolean; listed?: number; shown?: number };
// A list row as the page reads it: last is the id of its thread's newest message.
type ListRow = GmailThreadSummary & { last: string };

function safari(messages: Message[], landing: number[] = [0], mailbox: Mail[] = []) {
  const live = new Map<number, number>();
  let opened = 0;
  let unanswered = false;
  const requests: number[][] = [];
  // The list the tab shows: Gmail searches only for a hash it does not show,
  // and a hash already up keeps the rows it found.
  let view: { hash: string; rows: ListRow[] } = { hash: "#inbox", rows: [] };
  const send: Invoke = async (tool, args) => {
    if (tool === "open") {
      opened += 1;
      live.set(opened, landing[opened - 1] ?? 0);
      return { id: opened };
    }
    if (tool === "tab_metadata") {
      const ids = args.ids as number[];
      requests.push(ids);
      return ids.map((id) => {
        const account = live.get(id);
        return unanswered ? { requested: id, state: "unanswered" }
          : account === undefined ? { requested: id, state: "closed" }
          : { requested: id, state: "open", full: true, tab: { id, url: `https://mail.google.com/mail/u/${account}/#inbox`, title: "Inbox (2) - Gmail" } };
      });
    }
    const account = live.get(Number(args.tab));
    if (account === undefined) throw new Error("that tab is gone: it was closed at the end of your turn, after 20 minutes unused, or by the user");
    const expression = String(args.expression);
    const to = /location\.hash = ("[^"]*")/.exec(expression)?.[1];
    if (to) {
      const hash = JSON.parse(to) as string;
      if (hash === view.hash) return { result: false };
      view = { hash, rows: search(mailbox, decodeURIComponent(hash.replace(/\+/g, " "))) };
      return { result: true };
    }
    if (expression.includes("tr.zA")) return { result: { counter: null, empty: !view.rows.length, rows: view.rows } };
    return { result: { status: 200, url: `https://mail.google.com/mail/u/${account}/?view=pt&search=all&th=${ID}`, subject: "Your order", messages } };
  };
  return { mail: gmail(new SiteKit(send)), close: (tab: number) => live.delete(tab), unanswered: (value: boolean) => { unanswered = value; }, requests, opened: () => opened };
}

// Gmail's search as the probes of 2026-09-30 found it: a thread is listed
// when a message matching the search came after the after: bound; its row
// shows the newest such message's date to the minute, and carries the id of
// the thread's newest message, whatever that one matched.
function search(mailbox: Mail[], query: string): ListRow[] {
  const after = Number(/after:(\d+)/.exec(query)?.[1]) * 1000;
  const now = Date.now();
  const came = mailbox.filter((m) => m.at <= now);
  return [...new Set(came.map((m) => m.thread))].flatMap((thread) => {
    const mails = came.filter((m) => m.thread === thread);
    const hits = mails.filter((m) => m.hit && m.at >= after && (m.listed ?? m.at) <= now).map((m) => m.shown ?? m.at);
    if (!hits.length) return [];
    const newest = Math.max(...mails.map((m) => m.at));
    return [{ ...row(thread, Math.floor(Math.max(...hits) / 60_000) * 60_000), last: (BigInt(newest) << 20n).toString(16) }];
  });
}

// A thread row as search returns it, dated at.
function row(id: string, at: number): GmailThreadSummary {
  return { id, threadId: `thread-f:${BigInt(`0x${id}`)}`, from: "Apple", fromEmail: "appleid@id.apple.com", senders: [{ name: "Apple", email: "appleid@id.apple.com" }], subject: "Your Apple Account code", snippet: "Enter this code to continue.", date: new Date(at).toISOString(), unread: true };
}

function message(body: string, attachments: Message["attachments"] = []): Message {
  return { from: "DoorDash <no-reply@doordash.com>", date: "Sat, Sep 26, 2026 at 12:51 AM", lines: ["To: Aktan <aktanaazat@gmail.com>"], body, attachments };
}

test("a message body reads without the characters mail templates pad it with", async () => {
  const padding = "\u00ad\u034f \u2007\u00ad\u034f \u2007\u200c\u00a0\u200d\u2060\ufeff".repeat(3);
  const { mail } = safari([message(`<div style="display:none">${padding}</div><p>Your receipt\u200b is attached.</p><p>Total: $12.40</p>`)]);
  const thread = await mail.getThread(0, ID);
  expect(thread.messages[0].body).toBe("Your receipt is attached.\n\nTotal: $12.40");
});

test("a thread lists every message's attachments, each with the message it came in", async () => {
  const pdf = { url: `?ui=2&ik=abc123&view=att&th=${ID}&attid=0.1&disp=attd&safe=1&zw`, name: "contract.pdf", size: "289 KB" };
  const { mail } = safari([message("<p>Here it is.</p>"), message("<p>Signed.</p>", [pdf])]);
  const thread = await mail.getThread(0, ID);
  expect(thread.attachments).toEqual([{ ...thread.messages[1].attachments[0], message: 1 }]);
  expect(thread.attachments[0].name).toBe("contract.pdf");
});

test("a message that is only quoted text says so", async () => {
  const { mail } = safari([message("<p>Here it is.</p>"), message("<div>[Quoted text hidden]</div>")]);
  const thread = await mail.getThread(0, ID);
  expect(thread.messages.map((m) => m.quotedOnly)).toEqual([undefined, true]);
});

test("a Gmail tab gone since the last call gives way to a new one, checked for its account before a read", async () => {
  const { mail, close } = safari([message("<p>Hi</p>")], [0, 0, 1]);
  await mail.getThread(0, ID);
  close(1);
  expect((await mail.getThread(0, ID)).messages[0].body).toBe("Hi");
  // The third tab lands on /u/1/, as when account 0 signed out meanwhile.
  close(2);
  await expect(mail.getThread(0, ID)).rejects.toThrow(`no Google account at index 0 in ${BROWSER_NAME} (Gmail opened /u/1/ instead)`);
});

test("an unanswered Gmail page is not reopened and each lookup names only that page", async () => {
  const { mail, unanswered, requests, opened } = safari([message("<p>Hi</p>")]);
  await mail.getThread(0, ID);
  unanswered(true);
  await expect(mail.getThread(0, ID)).rejects.toThrow("the Gmail tab did not answer");
  expect(opened()).toBe(1);
  unanswered(false);
  expect((await mail.getThread(0, ID)).messages[0].body).toBe("Hi");
  expect(requests).toEqual([[1], [1], [1], [1]]);
});

function replyBrowser() {
  const base = "https://mail.google.com/mail/u/0/";
  const widget = "https://ogs.google.com/u/0/widget/account?hl=en";
  const state = {
    from: "owner@example.test",
    recipients: { to: ["team@example.test"], cc: ["copy@example.test"], bcc: ["blind@example.test"] },
    afterType: undefined as (() => void) | undefined,
    fileReady: true,
    freshReceipt: true,
    writes: [] as string[],
    closed: [] as number[],
  };
  let nextTab = 1;
  const looks = new Map<string, number>();
  const pages = new Map<number, { url: URL; reply: boolean; button: ReturnType<typeof node>; body: ReturnType<typeof node>; editor: ReturnType<typeof node> }>();
  function node() {
    const attrs = new Map();
    return {
      getClientRects: () => [1],
      setAttribute: (name: string, value: string) => attrs.set(name, value),
      getAttribute: (name: string) => attrs.get(name),
    };
  }
  const send: Invoke = async (tool, args) => {
    if (tool === "open") {
      if (args.url === widget) return { id: 1 };
      const id = ++nextTab;
      pages.set(id, { url: new URL(String(args.url)), reply: false, editor: node(), body: node(), button: node() });
      return { id };
    }
    if (tool === "fetch") return { status: 200, url: widget, text: "<div>owner@example.test</div>" };
    if (tool === "tab_metadata") return (args.ids as number[]).map((id) => {
      const page = pages.get(id);
      return page ? { requested: id, state: "open", full: true, tab: { id, url: page.url.href, title: "Inbox - Gmail" } }
        : { requested: id, state: "closed" };
    });
    const tab = Number(args.tab);
    if (tool === "close") {
      state.closed.push(tab);
      pages.delete(tab);
      return {};
    }
    const expression = String(args.expression);
    if (tool === "eval" && tab === 1) return { result: widget };
    const page = pages.get(tab);
    if (!page) throw new Error("fixture tab is gone");
    if (tool === "wait") {
      if (typeof args.look === "string") {
        looks.set(args.look, tab);
        return { found: true };
      }
      if (args.text === "Message sent") return { found: args.after === undefined || (looks.get(String(args.after)) === tab && state.freshReceipt && state.writes.includes("send")) };
      return { found: !String(args.selector).includes("Attachment:") || state.fileReady };
    }
    if (tool === "type") {
      state.writes.push("body");
      state.afterType?.();
      return {};
    }
    if (tool === "upload") {
      const mark = page.editor.getAttribute("data-sh-reply");
      if (args.ref !== `[data-sh-reply="${mark}"] input[type="file"][name="Filedata"]`) throw new Error("upload did not target the opened reply editor");
      state.writes.push("upload");
      return { files: ["fixture.txt"] };
    }
    if (tool === "keep") { state.writes.push("keep"); return { ok: true }; }
    if (tool === "click") {
      if (args.ref === ".ams") page.reply = true;
      else state.writes.push("send");
      return {};
    }
    if (tool !== "eval") throw new Error(`unexpected fixture tool ${tool}`);
    if (expression.includes("view=pt")) {
      return { result: { status: 200, url: `${base}?view=pt&th=${ID}`, subject: "Lunch", messages: [
        { from: "Owner <owner@example.test>", date: "Sat, Sep 26, 2026 at 12:51 AM", lines: ["To: team@example.test"], body: "<p>Lunch?</p>", attachments: [] },
      ] } };
    }
    if (expression.startsWith("location.hash = ")) {
      page.url.hash = JSON.parse(expression.slice("location.hash = ".length));
      return {};
    }
    const editor = {
      ...page.editor,
      querySelector: (selector: string) => selector === "tr.bzf div[name]" ? {} : null,
      querySelectorAll: (selector: string) => {
        const kind = /^tr\.bzf div\[name='(to|cc|bcc)'\] div\[data-hovercard-id\]$/.exec(selector)?.[1] as keyof typeof state.recipients | undefined;
        return kind ? state.recipients[kind].map(email => ({ getAttribute: () => email })) : [];
      },
    };
    const read = new Function("window", "location", "document", `return ${expression}`);
    return { result: read({}, page.url, { querySelectorAll: (selector: string) => {
      if (selector.startsWith("#gb")) return [{ getAttribute: () => "Google Account: Owner (owner@example.test)" }];
      if (selector.startsWith("input[name")) return [{ value: state.from }];
      if (!page.reply) return [];
      const target = selector.includes('aria-label="Message Body"') ? page.body : selector.includes('data-tooltip^="Send"') ? page.button : undefined;
      const mark = /\[data-sh-reply='([^']+)'\]/.exec(selector)?.[1];
      return target && (!mark || target.getAttribute("data-sh-reply") === mark) ? [{ ...target, closest: () => editor }] : [];
    } }) };
  };
  const kit = new SiteKit(send);
  return { mail: gmail(kit), state, kit };
}

test("a reply to an outgoing message shows the editor's To, Cc and Bcc, with no typing or sending", async () => {
  const { mail, state } = replyBrowser();
  const draft = await mail.reply(0, ID, { body: "yes" });
  expect(draft).toMatchObject({ status: "draft", from: "owner@example.test", to: "team@example.test", text: "Cc: copy@example.test\nBcc: blind@example.test\n\nyes" });
  expect(state.writes).toEqual([]);
  expect(state.closed).toEqual([2]);
});

test("Gmail confirms the approved sender on the compose tab before uploading or sending", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gmail-sender-"));
  try {
    const file = join(dir, "fixture.txt");
    await Bun.write(file, "Synthetic attachment");
    const writes: string[] = [];
    let active: string | undefined = "alternate@example.test";
    let switchOnUpload = false;
    let page = "https://mail.google.com/mail/u/0/?view=cm&fs=1";
    let from = "approved@example.test";
    let listed = 0;
    const send: Invoke = async (tool, args) => {
      if (tool === "open") return { id: String(args.url).startsWith("https://ogs.google.com") ? 1 : 2 };
      if (tool === "fetch") {
        listed++;
        return { status: 200, url: String(args.url), text: "<div>approved@example.test</div>" };
      }
      if (tool === "eval") {
        if (Number(args.tab) === 1) return { result: "https://ogs.google.com/u/0/widget/account?hl=en" };
        const globals = args.page === true ? Array.from({ length: 11 }, (_, i) => i === 10 ? active : undefined) : undefined;
        const read = new Function("window", "location", "document", `return ${String(args.expression)}`);
        return { result: read({ GLOBALS: globals }, new URL(page), { querySelectorAll: (sel: string) => sel.includes('name="from"') ? [{ value: from }] : [] }) };
      }
      if (tool === "wait") return { found: true };
      if (tool === "upload") {
        writes.push("upload");
        if (switchOnUpload) page = "https://mail.google.com/mail/u/1/?view=cm&fs=1";
        return { files: ["fixture.txt"] };
      }
      if (tool === "click") {
        writes.push("send");
        return { ok: true };
      }
      throw new Error(`unexpected fixture tool ${tool}`);
    };
    const kit = new SiteKit(send);
    const mail = gmail(kit);
    const opts = { to: "recipient@example.test", subject: "Synthetic message", files: [file] };
    const wrong = await mail.send(opts);
    expect(wrong).toMatchObject({ status: "draft", from: "approved@example.test" });
    kit.run++;
    await expect(mail.send({ ...opts, approved: wrong.draftId })).rejects.toThrow(/could not verify the approved Gmail sender/);
    expect(writes).toEqual([]);
    active = undefined;
    kit.run++;
    await expect(mail.send({ ...opts, approved: wrong.draftId })).rejects.toThrow(/could not verify the approved Gmail sender/);
    expect(listed).toBeGreaterThan(1);
    active = "approved@example.test";
    from = "alias@example.test";
    kit.run++;
    await expect(mail.send({ ...opts, approved: wrong.draftId })).rejects.toThrow(/could not verify the approved Gmail sender/);
    from = "approved@example.test";
    page = "https://mail.google.com/mail/u/1/?view=cm&fs=1";
    kit.run++;
    await expect(mail.send({ ...opts, approved: wrong.draftId })).rejects.toThrow(/could not verify the approved Gmail sender/);
    expect(writes).toEqual([]);
    page = "https://mail.google.com/mail/u/0/?view=cm&fs=1";
    switchOnUpload = true;
    kit.run++;
    await expect(mail.send({ ...opts, approved: wrong.draftId })).rejects.toThrow(/could not verify the approved Gmail sender/);
    expect(writes.splice(0)).toEqual(["upload"]);
    switchOnUpload = false;
    page = "https://mail.google.com/mail/u/0/?view=cm&fs=1";
    const correct = await mail.send(opts);
    kit.run++;
    expect(await mail.send({ ...opts, approved: correct.draftId })).toMatchObject({ result: { sent: true, tab: 2 } });
    expect(writes).toEqual(["upload", "send"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Gmail refuses a changed sender or recipient before sending or uploading", async () => {
  const { mail, state, kit } = replyBrowser();
  const opts = { body: "yes" };
  const draft = await mail.reply(0, ID, opts);
  kit.run++;
  state.from = "alias@example.test";
  await expect(mail.reply(0, ID, { ...opts, approved: draft.draftId })).rejects.toThrow(/could not verify the approved Gmail sender/);
  state.from = "owner@example.test";
  state.recipients.cc = ["changed@example.test"];
  await expect(mail.reply(0, ID, { ...opts, approved: draft.draftId })).rejects.toThrow(/recipient.*differs/);
  expect(state.writes).toEqual([]);

  state.recipients.cc = ["copy@example.test"];
  state.afterType = () => { state.recipients.bcc = ["changed@example.test"]; };
  await expect(mail.reply(0, ID, { ...opts, approved: draft.draftId })).rejects.toThrow(/changed the approved reply/);
  expect(state.writes).toEqual(["body"]);
  expect(state.closed).toEqual([2, 3, 4]);

  state.afterType = undefined;
  const approved = await mail.reply(0, ID, opts);
  kit.run++;
  expect(await mail.reply(0, ID, { ...opts, approved: approved.draftId })).toMatchObject({ result: { sent: true } });
  expect(state.writes).toEqual(["body", "body", "send"]);
});

test("an old Gmail toast does not confirm a reply or let the same approval send again", async () => {
  const { mail, state, kit } = replyBrowser();
  const opts = { body: "Yes, thanks." };
  state.freshReceipt = false;
  const draft = await mail.reply(0, ID, opts);
  kit.run++;
  await expect(mail.reply(0, ID, { ...opts, approved: draft.draftId })).rejects.toMatchObject({ effect: "possibly_effected" });
  expect(state.writes).toEqual(["body", "send"]);
  expect(state.closed).toEqual([2]);
  kit.run++;
  await expect(mail.reply(0, ID, { ...opts, approved: draft.draftId })).rejects.toThrow("approved once already");
  expect(state.writes).toEqual(["body", "send"]);
});

test("an approved openReplyComposer fills the verified editor but never presses Send", async () => {
  const { mail, kit, state } = replyBrowser();
  const opts = { body: "yes" };
  const draft = await mail.openReplyComposer(0, ID, opts);
  kit.run++;
  expect(await mail.openReplyComposer(0, ID, { ...opts, approved: draft.draftId })).toMatchObject({ result: { tab: 3 } });
  expect(state.writes).toEqual(["body", "keep"]);
  expect(state.closed).toEqual([2]);
});

test("Gmail keeps an explicitly approved new composer for the owner without showing it or pressing Send", async () => {
  const { mail, state, kit } = replyBrowser();
  const options = { account: 0, to: "team@example.test", subject: "Hello", body: "Draft only" };
  const draft = await mail.openComposer(options);
  expect(draft.status).toBe("draft");
  expect(state.writes).toEqual([]);
  kit.run++;
  expect(await mail.openComposer({ ...options, approved: draft.draftId })).toMatchObject({ result: { note: expect.stringContaining("Kept pages") } });
  expect(state.writes).toEqual(["keep"]);
});

test("Gmail leaves a reply open for inspection if its attachment never finishes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gmail-reply-file-"));
  try {
    const file = join(dir, "fixture.txt");
    await Bun.write(file, "synthetic file");
    const { mail, kit, state } = replyBrowser();
    const opts = { body: "yes", files: [file] };
    const draft = await mail.reply(0, ID, opts);
    state.fileReady = false;
    kit.run++;
    await expect(mail.reply(0, ID, { ...opts, approved: draft.draftId })).rejects.toThrow("the tab is open for the owner");
    expect(state.writes).toEqual(["body", "upload"]);
    expect(state.closed).toEqual([2]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

afterEach(() => {
  jest.useRealTimers();
});

test("repeating a Gmail search discloses that Gmail reused the old result page", async () => {
  const at = Date.now() - 10_000;
  const messages: Mail[] = [{ thread: OLDER, at, hit: true }];
  const q = `from:alerts@example.test after:${Math.floor(at / 1000) - 1}`;
  const { mail } = safari([], [0], messages);
  const original = await mail.search(0, q);
  expect(original.results.map(r => r.id)).toEqual([OLDER]);
  expect(original.possiblyCached).toBeUndefined();
  messages.push({ thread: THREAD, at: at + 500, hit: true });
  const repeated = await mail.search(0, q);
  expect(repeated.results.map(r => r.id)).toEqual([OLDER]);
  expect(repeated.possiblyCached).toBe(true);
});

// Until 12-09 a search without limit answered 50 threads.
test("a Gmail search without limit answers every matching thread, past 50", async () => {
  const at = Date.now() - 10_000;
  const ids = Array.from({ length: 60 }, (_, i) => `19a0c3d4e5f6${(0x1000 + i).toString(16)}`);
  const { mail } = safari([], [0], ids.map((thread) => ({ thread, at, hit: true })));
  const q = `from:apple.com after:${Math.floor(at / 1000) - 1}`;
  const found = await mail.search(0, q);
  expect(found.results).toHaveLength(60);
  expect(found.hasMore).toBe(false);
  expect((await mail.search(0, q, { limit: 5 })).results).toHaveLength(5);
});

test("Docs and Sheets resolve the requested email and refuse an unverified account", async () => {
  const ogs = "https://ogs.google.com/u/0/widget/account?hl=en";
  const reads: string[] = [];
  let view = "";
  let active = "work@example.test";
  const send: Invoke = async (tool, args) => {
    const url = String(args.url);
    if (tool === "open" || tool === "goto") {
      if (url === ogs) return { id: 1 };
      view = url;
      return { id: 2 };
    }
    if (tool === "wait") return { found: !!active && args.selector === '#gb a[href^="https://accounts.google.com/SignOutOptions"]' };
    if (tool === "eval") {
      if (Number(args.tab) === 1) return { result: ogs };
      if (args.expression === "location.href") return { result: view };
      const read = new Function("location", "document", `return ${String(args.expression)}`);
      return { result: read(new URL(view), { querySelectorAll: (selector: string) => active && selector === '#gb a[href^="https://accounts.google.com/SignOutOptions"]' ? [{ getAttribute: () => `Google Account: Work (${active})` }] : [] }) };
    }
    if (tool === "fetch" && url === ogs) return { status: 200, url, text: '<div>main@example.test</div><a data-au="2" data-email="work@example.test">Work<br>work@example.test</a>' };
    if (tool === "fetch") {
      reads.push(url);
      return { status: 200, url, text: "amount,total\n" };
    }
    if (tool === "download") {
      reads.push(url);
      await Bun.write(String(args.out), "The requested text");
      return { path: args.out };
    }
    throw new Error(`unexpected fixture tool ${tool}`);
  };
  const kit = new SiteKit(send);
  const file = "ABCDEFGHIJKLMNOPQRSTUV";
  const docs = googleDocs(kit);
  const sheets = googleSheets(kit);
  expect(await docs.getDocumentText(file, { account: "work@example.test" })).toBe("The requested text");
  expect(await sheets.readSheet(file, { account: "work@example.test" })).toEqual([["amount", "total"]]);
  expect(reads.map(url => new URL(url).pathname)).toEqual([`/document/u/2/d/${file}/export`, `/spreadsheets/u/2/d/${file}/gviz/tq`]);
  active = "different@example.test";
  await expect(docs.getDocumentText(file, { account: 2 })).rejects.toThrow(/requested Google account/);
  await expect(sheets.readSheet(file, { account: "work@example.test" })).rejects.toThrow(/requested Google account/);
  active = "";
  await expect(docs.getDocumentText(file, { account: 2 })).rejects.toThrow(/requested Google account/);
  await expect(docs.getDocumentText("https://drive.google.com/open?id=x/../../../edited")).rejects.toThrow(/valid file id/);
  await expect(docs.getDocumentText(file, { account: -1 })).rejects.toThrow(/account/);
  expect(reads).toHaveLength(2);
});

// setImmediate runs once every promise job has, and the fake clock leaves it be.
const settled = () => {
  const { promise, resolve } = Promise.withResolvers<void>();
  setImmediate(resolve);
  return promise;
};

// A wait on the fake clock, which moves on 250 ms at a time once the page
// has answered all it was asked.
async function waited<T>(wait: Promise<T>): Promise<T> {
  let done = false;
  const end = () => {
    done = true;
  };
  void wait.then(end, end);
  while (!done) {
    await settled();
    jest.advanceTimersByTime(250);
  }
  return wait;
}

test("a wait for mail returns the thread that comes in while it waits, dated to the ms, and the since to pass next", async () => {
  jest.useFakeTimers();
  const at = Date.now() + 3_000;
  const { mail } = safari([], [0], [{ thread: THREAD, at, hit: true }]);
  expect(await waited(mail.waitForMail(0, "from:apple.com"))).toEqual({ status: "received", results: [row(THREAD, at)], since: at });
});

test("without since, mail from the minute before the call counts: a code often lands before the call", async () => {
  jest.useFakeTimers();
  const at = Date.now() - 20_000;
  const { mail } = safari([], [0], [{ thread: THREAD, at, hit: true }]);
  expect(await waited(mail.waitForMail(0, "from:apple.com"))).toMatchObject({ status: "received", results: [row(THREAD, at)] });
});

test("mail from before since never comes back, though Gmail's search still lists it", async () => {
  jest.useFakeTimers();
  const since = Date.now() - 10_000;
  const at = Date.now() + 3_000;
  const { mail } = safari([], [0], [{ thread: OLDER, at: since - 1, hit: true }, { thread: THREAD, at, hit: true }]);
  expect(await waited(mail.waitForMail(0, "from:apple.com", { since }))).toMatchObject({ status: "received", results: [row(THREAD, at)] });
});

test("the owner's reply in a thread a wait returned does not bring the thread back", async () => {
  jest.useFakeTimers();
  const at = Date.now() + 2_000;
  const { mail } = safari([], [0], [{ thread: THREAD, at, hit: true }, { thread: THREAD, at: at + 90_000, hit: false }]);
  const first = await waited(mail.waitForMail(0, "from:bob@example.com"));
  expect(first).toMatchObject({ status: "received", results: [row(THREAD, at)] });
  jest.advanceTimersByTime(90_000);
  expect(await waited(mail.waitForMail(0, "from:bob@example.com", { since: first.since, ms: 5_000 }))).toMatchObject({ status: "timeout" });
});

test("a wait that times out hands back its since, so mail Gmail lists only after the timeout still comes back", async () => {
  jest.useFakeTimers();
  const start = Date.now();
  // It came during the first wait; Gmail's search listed it once that wait was over.
  const late = { thread: THREAD, at: start + 1_000, hit: true, listed: start + 8_000 };
  const { mail } = safari([], [0], [late]);
  const first = await waited(mail.waitForMail(0, "from:apple.com", { ms: 5_000 }));
  expect(first.status).toBe("timeout");
  expect(await waited(mail.waitForMail(0, "from:apple.com", { since: first.since }))).toMatchObject({ status: "received", results: [row(THREAD, late.at)] });
});

// Until 12-09 a wait's ms was cut to 30 s whatever the caller asked.
test("a wait for mail waits as long as the caller asks, past 30 s", async () => {
  jest.useFakeTimers();
  const at = Date.now() + 40_000;
  const { mail } = safari([], [0], [{ thread: THREAD, at, hit: true }]);
  expect(await waited(mail.waitForMail(0, "from:apple.com", { ms: 60_000 }))).toMatchObject({ status: "received", results: [row(THREAD, at)] });
});

test("a code Gmail dates in the minute after it came keeps its exact time, so a code resent within that minute comes back", async () => {
  jest.useFakeTimers();
  const since = Date.now();
  // Gmail dated one message of 50 in the minute after its id's (2026-09-30):
  // this code comes just before a minute begins and is dated just after.
  const minute = Math.ceil((since + 1_000) / 60_000) * 60_000;
  const code = { thread: OLDER, at: minute - 200, hit: true, shown: minute + 100 };
  const resent = { thread: THREAD, at: minute + 20_000, hit: true };
  const { mail } = safari([], [0], [code, resent]);
  jest.advanceTimersByTime(minute - since);
  const first = await waited(mail.waitForMail(0, "from:apple.com", { since }));
  expect(first).toMatchObject({ status: "received", results: [row(OLDER, code.at)] });
  jest.advanceTimersByTime(20_000);
  expect(await waited(mail.waitForMail(0, "from:apple.com", { since: first.since }))).toMatchObject({ status: "received", results: [row(THREAD, resent.at)] });
});
