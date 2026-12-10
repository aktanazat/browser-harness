// Codes typed without the agent seeing them.

import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { FILL_TOOLS } from "./fill.ts";
import { WEBKIT } from "./front.ts";
import { nameIn } from "./guard.ts";
import { CODE_POLL_MS, codeTexts, handleKey, type CodeText, type CodeTexts } from "./imessage.ts";
import { rpc } from "./rpc.ts";
import { codeSenders } from "./site-guides.ts";
import { credentialSite } from "./vault.ts";
import { WAIT_MAX_MS } from "./tools.ts";

const CODE = "{{code}}";

// A type or real_input call that needs a code filled in. real_input's text
// may come as type (guard.ts).
export function secretType(tool: string, args: Record<string, unknown>): boolean {
  const coded = [args.text, args.type].some((t) => typeof t === "string" && t.includes(CODE));
  return nameIn(["type", "real_input"], tool) !== undefined && (args.secret !== undefined || coded);
}

// Types the code a's source gives with put, which types text as its tool does. model.
export async function typeSecret(a: Record<string, unknown>, model: boolean, put: (text: string, origin?: string) => Promise<unknown>, approved?: EnvironmentFill): Promise<unknown> {
  const source = a.secret;
  if (source === "passwords") {
    // The vault's key types the code into the page's code field itself.
    const r = await FILL_TOOLS.passwords.run({ do: "code", tab: a.tab });
    return r && typeof r === "object" ? { ...r, typed: "code" } : r;
  }
  if (source !== undefined && source !== "sms" && source !== "mail" && source !== "page" && source !== "env") throw new Error('secret must be "sms", "mail", "page", "env", or "passwords"');
  const text = typeof a.text === "string" ? a.text : "";
  if (source === "env") {
    if (!approved) throw new Error('secret "env" requires a direct local browser type call with a destination-scoped value');
    if (a.append === true) throw new Error('secret "env" replaces one field; it cannot append');
    const answer = await put(approved.value, approved.origin);
    return answer && typeof answer === "object" && "ok" in answer ? { ...answer, typed: `secret, ${approved.value.length} chars` } : answer;
  }
  if (!text.includes(CODE)) throw new Error(`put ${CODE} in text where the code goes`);
  const sent = source === "page" ? undefined : await sentCode(a, source);
  const code = sent?.code ?? await shownCode(a.from, a.from_selector, model);
  // however the page shows it again, the tab's answers have it cut from
  // here on (redact.ts)
  await rpc("keep_secret", { tab: a.tab, texts: [code] });
  const answer = await put(text.replaceAll(CODE, code));
  if (!answer || typeof answer !== "object" || !("ok" in answer)) return answer;
  if (sent && answer.ok !== false) markTyped(sent.key);
  return { ...answer, typed: `code, ${code.length} chars`, ...(sent ? { source: sent.source } : {}) };
}

export type EnvironmentFill = { origin: string; value: string };

// The codes text shows: a run of 4 to 8 digits standing alone, or of 6 to 8 capital letters and digits with both.
function codesIn(shown: string): string[] {
  const mixed = [...shown.matchAll(/(?<![\w.,:/-])(?=[A-Z\d]*\d)(?=[A-Z\d]*[A-Z])[A-Z\d]{6,8}(?![\w,:/-]|\.\w)/g)].filter((m) => {
    const lines = shown.slice(0, m.index).split("\n");
    const own = lines.pop() ?? "";
    return /\b(?:code|passcode|otp|pin)\b/i.test(own.trim() ? own : lines.findLast((l) => l.trim()) ?? "");
  });
  const all = [...new Set([...(shown.match(/(?<![\w.,:/-]|©\s?)\d{4,8}(?![\w,:/-]|\.\w)/g) ?? []), ...mixed.map((m) => m[0])])];
  const six = all.filter((c) => c.length === 6);
  return six.length ? six : all;
}

// The one code tab from shows. Any other count is an error that says only
// how many, never which.
async function shownCode(from: unknown, selector: unknown, model: boolean): Promise<string> {
  if (typeof from !== "number") throw new Error('secret "page" needs from: the tab that shows the code, such as the opened email');
  if (selector !== undefined && (typeof selector !== "string" || !selector.trim())) throw new Error("from_selector must be a nonempty CSS selector for one email or message");
  const page = await rpc("extract", { tab: from, save: false, ...(selector === undefined ? {} : { selector, strict_selector: true }) }, model);
  const codes = codesIn(page && typeof page === "object" && "text" in page && typeof page.text === "string" ? page.text : "");
  if (codes.length !== 1) throw new Error(`tab ${from} shows ${codes.length} codes, not one; open the email with the code in that tab, or use from_selector to select one email or message in the thread, then call type again`);
  return codes[0];
}

// ---------- codes the site sent ----------

// Gmail waits 10 s on a text, as a code texted at once needs no Gmail tab,
// which takes 10 s to open (the median of the week to 11-11).
const MAIL_AFTER_MS = 10_000;
// A code often lands before the call, sent for before the field was found.
const BEFORE_MS = 90_000;
// Gmail is searched every 2 s, as waitForMail does: about 0.6 s a search.
const LOOK_MS = 2_000;

// A code the site may have sent. key names the message it came in, never
// the code.
type Sent = { code: string; at: number; key: string; source: string };

async function codeHost(tab: unknown): Promise<string | undefined> {
  const page = await rpc("info", { tab });
  const url = page && typeof page === "object" && "url" in page && typeof page.url === "string" ? URL.parse(page.url) : null;
  return url && /^https?:$/.test(url.protocol) ? url.hostname : undefined;
}

// sender as a call gives it: the number or short code a code is texted
// from, or the address or domain it is mailed from.
function senderOf(v: unknown): string | undefined {
  if (v === undefined) return undefined;
  const s = (typeof v === "number" ? String(v) : typeof v === "string" ? v : "").trim().toLowerCase();
  if (/^\+?[\d\s().-]+$/.test(s) && s.replace(/\D/g, "").length >= 3) return s;
  if (/^(?:[\w.+-]+@)?[a-z\d-]+(?:\.[a-z\d-]+)+$/.test(s)) return s;
  throw new Error("sender must be the number or short code the code is texted from, or the address or domain it is mailed from");
}

const byPhone = (sender: string) => !/[a-z@]/.test(sender);

function mailDomain(address: string): string {
  const at = address.lastIndexOf("@");
  return at === -1 ? "" : address.slice(at + 1).toLowerCase();
}

function fromSender(from: string, sender: string): boolean {
  const f = from.toLowerCase();
  if (byPhone(sender)) return handleKey(f) === handleKey(sender);
  if (sender.includes("@")) return f === sender;
  const domain = mailDomain(f);
  return domain === sender || (domain.endsWith(`.${sender}`) && credentialSite(domain).domain === credentialSite(sender).domain);
}

function textNaming(domain: string, brand: string | undefined): (text: string) => boolean {
  const hostnames = /(?<![\w.-])[\w-]+(?:\.[\w-]+)+(?![\w-]|\.\w)/gi;
  return (text) => {
    for (const [raw] of text.matchAll(hostnames)) {
      const host = raw.toLowerCase();
      if (host === domain || (host.endsWith(`.${domain}`) && credentialSite(host).domain === domain)) return true;
    }
    if (brand === undefined) return false;
    const words = text.replace(hostnames, " ").toLowerCase().match(/[a-z\d]+/g) ?? [];
    return words.some((word, i) => {
      const two = word + (words[i + 1] ?? "");
      return word === brand || two === brand || two + (words[i + 2] ?? "") === brand;
    });
  };
}

function fromTexts(texts: CodeText[], host: string | undefined, named: ((text: string) => boolean) | undefined, listed: string[], sender: string | undefined, typed: Set<string>, skipped: Set<string>): Sent[] {
  return texts.flatMap((t) => {
    const key = `text:${t.rowid}`;
    const source = `text from ${t.from}`;
    if (sender !== undefined && !fromSender(t.handle, sender)) return [];
    if (typed.has(key)) {
      skipped.add(`a code typed before (${source})`);
      return [];
    }
    if (t.bound !== undefined && t.bound !== host) {
      skipped.add(`a code for ${t.bound} (${source})`);
      return [];
    }
    if (t.bound === undefined && sender === undefined && !named?.(t.text) && !listed.some((n) => fromSender(t.handle, n))) {
      skipped.add(`a code that does not name ${host ?? "the page's site"} (${source})`);
      return [];
    }
    return [{ code: t.code, at: t.at, key, source }];
  });
}

type MailWatch = { looked(): boolean; failed(): string | undefined; stop(): Promise<void> };

type MailPart = {
  mimeType?: string; filename?: string; headers?: { name: string; value: string }[];
  body?: { data?: string }; parts?: MailPart[];
};
const mailHeader = (part: MailPart | undefined, name: string) => part?.headers?.find((header) => header.name.toLowerCase() === name)?.value ?? "";

function gmailBody(part: MailPart | undefined, htmlToText: (html: string) => string): string {
  if (!part || part.filename || /^\s*attachment\b/i.test(mailHeader(part, "content-disposition"))) return "";
  if (part.parts) {
    if (part.mimeType === "multipart/alternative") {
      const plain = gmailBody(part.parts.find((p) => p.mimeType === "text/plain" && p.body?.data), htmlToText);
      if (plain.trim()) return plain;
      return part.parts.map((p) => gmailBody(p, htmlToText)).find((t) => t.trim()) || "";
    }
    return part.parts.map((p) => gmailBody(p, htmlToText)).filter(Boolean).join("\n");
  }
  const data = part.body?.data;
  if (!data || (part.mimeType !== "text/plain" && part.mimeType !== "text/html")) return "";
  const text = Buffer.from(data, "base64url").toString("utf8");
  return part.mimeType === "text/html" ? htmlToText(text) : text;
}

async function watchWorkspaceMail(from: string, since: number) {
  const [{ gws }, { htmlToText }] = await Promise.all([import("./sites/web-search.ts"), import("./sites/google.ts")]);
  const seen = new Set<string>();
  const controller = new AbortController();
  return {
    async look() {
      const request = (method: string, params: Record<string, unknown>) =>
        gws("Gmail", ["gmail", "users", "messages", method], { userId: "me", ...params }, undefined, controller.signal)
          .catch((e: unknown) => {
            const detail = e instanceof Error ? e.message : String(e);
            throw new Error(`the personal Gmail account could not be read through the Google Workspace client: ${detail}`);
          });
      const messages: { key: string; at: number; email: string; text: string }[] = [];
      const senderQuery = /[\s"]/.test(from) ? JSON.stringify(from) : from;
      let pageToken: string | undefined;
      for (;;) {
        const list = await request("list", { q: `from:${senderQuery} after:${Math.floor(since / 1000) - 60}`, ...(pageToken ? { pageToken } : {}) }) as {
          messages?: { id: string }[]; nextPageToken?: string;
        };
        for (const { id } of list.messages ?? []) {
          if (seen.has(id)) continue;
          const message = await request("get", { id, format: "full", fields: "internalDate,payload" }) as { internalDate?: string; payload?: MailPart };
          const at = Number(message.internalDate);
          if (!Number.isFinite(at) || at <= since || at > Date.now() + 60_000) {
            seen.add(id);
            continue;
          }
          seen.add(id);
          const header = mailHeader(message.payload, "from");
          const email = (/<([^<>]+)>\s*$/.exec(header)?.[1] ?? header).trim().toLowerCase();
          if (!/^[^\s<>@]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(email)) continue;
          messages.push({ key: `gws:mail:${id}`, at, email, text: `${mailHeader(message.payload, "subject")}\n${gmailBody(message.payload, htmlToText)}` });
        }
        if (!list.nextPageToken) break;
        pageToken = list.nextPageToken;
      }
      return messages;
    },
    stop: () => controller.abort(),
  };
}

// Looks in Gmail every 2 s for mail from the page's domain, or from sender when given, that came after since, and adds the code.
async function watchMail(mailHost: string | undefined, sender: string | undefined, account: unknown, since: number, typed: Set<string>, skipped: Set<string>, found: Sent[]): Promise<MailWatch> {
  const box = typeof account === "number" || typeof account === "string" ? account : 0;
  const from = sender ?? mailHost;
  if (!from || byPhone(from)) return { looked: () => false, failed: () => undefined, stop: async () => {} };
  const workspace = WEBKIT && (box === 0 || box === "0") ? await watchWorkspaceMail(from, since) : undefined;
  const browser = workspace ? undefined : await Promise.all([import("./sites/google.ts"), import("./sites/kit.ts")]).then(([{ gmail }, { SiteKit }]) => {
    const kit = new SiteKit((tool, args) => rpc(tool, args));
    return { mail: gmail(kit), kit };
  });
  const query = `from:${from}`;
  let looks = 0;
  let stopped = false;
  let failed: string | undefined;
  let wake = () => {};

  function read({ key, at, email, text }: { key: string; at: number; email: string; text: string }): void {
    const source = `mail from ${email}`;
    if (typed.has(key)) {
      skipped.add(`a code typed before (${source})`);
      return;
    }
    const domain = mailDomain(email);
    if (sender === undefined ? credentialSite(domain).domain !== mailHost : !fromSender(email, sender)) {
      skipped.add(`${source}, not from ${sender ?? mailHost}`);
      return;
    }
    const codes = codesIn(text);
    if (codes.length !== 1) {
      skipped.add(`${source}, which shows ${codes.length} codes, not one`);
      return;
    }
    found.push({ code: codes[0], at, key, source });
  }

  const run = (async () => {
    let after = since;
    while (!stopped) {
      if (workspace) {
        const messages = await workspace.look();
        looks++;
        for (const message of messages) if (!stopped) read(message);
      } else if (browser) {
        const got = await browser.mail.waitForMail(box, query, { since: after, ms: 0 });
        looks++;
        if (got.status === "received") {
          after = got.since;
          for (const t of got.results) {
            if (stopped) break;
            const thread = await browser.mail.getThread(box, t.id);
            const last = thread.messages.at(-1);
            if (last && !stopped) read({ key: `mail:${box}:${t.threadId}:${t.date}`, at: Date.parse(t.date) || Date.now(), email: last.from.email, text: `${thread.subject}\n${last.body}` });
          }
        }
      }
      if (stopped) break;
      const nap = Promise.withResolvers<void>();
      const timer = setTimeout(nap.resolve, LOOK_MS);
      wake = () => {
        clearTimeout(timer);
        nap.resolve();
      };
      await nap.promise;
    }
  })().catch((e: unknown) => {
    if (!stopped) failed = e instanceof Error ? e.message : String(e);
  });

  return {
    looked: () => looks > 0,
    failed: () => failed,
    // A look still out finishes first: a call in a tab closed under it would open another (kit.ts).
    stop() {
      stopped = true;
      wake();
      if (workspace) {
        workspace.stop();
        return run;
      }
      const closed = run.then(() => browser?.kit.close()).then(() => {});
      return looks > 0 || failed !== undefined ? closed : Promise.resolve();
    },
  };
}

// Each wait that ended with no code, by tab and host: how far back it
// looked, and when it ended.
const unfinished = new Map<string, { since: number; ended: number }>();

// The code the page's site sent for a, by text unless source is "mail",
// and by mail unless it is "sms" or sender is a number: the newest.
async function sentCode(a: Record<string, unknown>, source: "sms" | "mail" | undefined): Promise<Sent> {
  const sender = senderOf(a.sender);
  const host = await codeHost(a.tab);
  const site = host === undefined ? undefined : credentialSite(host);
  const named = site === undefined ? undefined : textNaming(site.domain, site.brand);
  const listed = host === undefined ? [] : codeSenders(host);
  const start = Date.now();
  // A call after a miss, as missed() tells the caller to make, keeps
  // waiting: it looks back as far as the missed wait did, which by default
  // (WAIT_MAX_MS) lasts longer than BEFORE_MS.
  const wait = `${String(a.tab)} ${host ?? ""}`;
  const earlier = unfinished.get(wait);
  const since = earlier !== undefined && start - earlier.ended <= BEFORE_MS ? earlier.since : start - BEFORE_MS;
  unfinished.delete(wait);
  // How long a sent code may take to come: the caller's codeMs, else the longest one call waits.
  const waitMs = a.codeMs === undefined ? WAIT_MAX_MS : Number(a.codeMs);
  if (!Number.isFinite(waitMs) || waitMs < 0) throw new Error("codeMs must be 0 or more milliseconds");
  const typed = typedKeys();
  const skipped = new Set<string>();
  const problems: string[] = [];
  const found: Sent[] = [];
  let texts: CodeTexts | undefined;
  const byMail = source === "mail" || (source === undefined && !(sender !== undefined && byPhone(sender)));
  if (source === "mail" && host === undefined && sender === undefined) throw new Error(`tab ${String(a.tab)} has no web address to match mail to; call type again with sender: the address or domain the code is mailed from`);
  const mailable = byMail && (host !== undefined || sender !== undefined);
  if (source !== "mail") {
    try {
      texts = codeTexts({
        since,
        format: (handle) => {
          if (!host || !(sender === undefined ? listed.some((number) => fromSender(handle, number)) : byPhone(sender) && fromSender(handle, sender))) return undefined;
          return site?.domain === "google.com" ? "google" : "presented";
        },
      });
    } catch (e) {
      if (!mailable) throw e;
      problems.push(e instanceof Error ? e.message : String(e));
    }
  }
  const mailFrom = !texts || source === "mail" || (sender !== undefined && !byPhone(sender)) ? start : start + MAIL_AFTER_MS;
  let mail: MailWatch | undefined;
  try {
    for (;;) {
      if (texts) found.push(...fromTexts(texts.read(), host, named, listed, sender, typed, skipped));
      found.sort((x, y) => x.at - y.at);
      const best = found.at(-1);
      if (best) return best;
      if (mailable && !mail && Date.now() >= mailFrom) mail = await watchMail(site?.domain, sender, a.account, since, typed, skipped, found);
      const failed = mail?.failed();
      if (failed !== undefined && !texts) throw new Error(`Gmail could not be read: ${failed}${problems.length ? `; ${problems.join("; ")}` : ""}`);
      if (Date.now() >= start + waitMs) {
        unfinished.set(wait, { since, ended: Date.now() });
        throw new Error(missed(host, sender, texts !== undefined, mail, skipped, problems, waitMs));
      }
      await Bun.sleep(CODE_POLL_MS);
    }
  } finally {
    texts?.close();
    await mail?.stop();
  }
}

// What a wait that found no code says: where it looked, what it passed
// over and why, and what to do, never a code.
function missed(host: string | undefined, sender: string | undefined, byText: boolean, mail: MailWatch | undefined, skipped: Set<string>, problems: string[], waitMs: number): string {
  const where = [...(byText ? ["by text"] : []), ...(mail ? ["in Gmail"] : [])].join(" or ");
  const unnamed = [...(byText ? ["texts without its name"] : []), ...(mail ? ["mails from another domain"] : [])].join(" or ");
  const failed = mail?.failed();
  return [
    `no code ${host ? `for ${host} ` : ""}came ${where} in ${waitMs / 1000} s`,
    ...(skipped.size ? [`passed over ${[...skipped].join("; ")}`] : []),
    ...(failed !== undefined ? [`Gmail could not be read: ${failed}`] : mail && !mail.looked() ? ['Gmail had not loaded by then; secret "mail" opens it at once'] : []),
    ...problems,
    "call type again to keep waiting (codeMs sets how long); have the site send a new code only if it says this one expired or never sent it",
    ...(sender === undefined && unnamed ? [`a site that ${unnamed} needs sender: the number or domain its guide or page gives`] : []),
  ].join("; ");
}

// The messages whose codes were typed, so each is typed once.
const TYPED = join(homedir(), ".local/share/browser-harness/codes-typed");
const TYPED_MS = 3_600_000;

function typedLines(): string[] {
  try {
    return readFileSync(TYPED, "utf8").split("\n").filter(Boolean);
  } catch (e) {
    if (e instanceof Error && "code" in e && e.code === "ENOENT") return [];
    throw e;
  }
}

const fresh = (line: string) => Number(line.slice(0, line.indexOf(" "))) > Date.now() - TYPED_MS;

function typedKeys(): Set<string> {
  return new Set(typedLines().filter(fresh).map((line) => line.slice(line.indexOf(" ") + 1)));
}

function markTyped(key: string): void {
  const line = `${Date.now()} ${key}\n`;
  mkdirSync(dirname(TYPED), { recursive: true });
  const lines = typedLines();
  if (lines.length < 200) appendFileSync(TYPED, line);
  else writeFileSync(TYPED, [...lines.filter(fresh), ""].join("\n") + line);
}
