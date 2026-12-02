// Messages: read chats, history, and search from ~/Library/Messages/chat.db
// (read-only), wait for sign-in codes, look up contacts, and send texts and
// files through the Messages app. Reading needs Full Disk Access for the
// process that runs this, so these tools run in the caller (terminal, MCP
// server) rather than in the launchd daemon, which macOS denies. Sending needs
// the caller to be allowed to control Messages, and returns a draft first.

import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Tool } from "./tools.ts";
import { HarnessError } from "./failures.ts";

const execFileAsync = promisify(execFile);
const HOME = homedir();
const CHAT_DB = join(HOME, "Library", "Messages", "chat.db");
const ADDRESS_BOOK = join(HOME, "Library", "Application Support", "AddressBook");

const ATTACHMENTS = join(import.meta.dir, "..", "scripts", "attachments");
// chat.db dates are nanoseconds since 2001-01-01.
const APPLE_EPOCH_MS = Date.UTC(2001, 0, 1);
const toDate = (ns: number) => new Date(APPLE_EPOCH_MS + Math.floor(ns / 1e6)).toISOString();
const toAppleNs = (ms: number) => (ms - APPLE_EPOCH_MS) * 1e6;

// Messages keep what counts as a real message: no tapbacks, no group events.
const REAL = "m.item_type = 0 AND NOT (m.associated_message_type BETWEEN 2000 AND 3999)";

export function openChatDb(): Database {
  try {
    return new Database(CHAT_DB, { readonly: true });
  } catch (e) {
    throw new Error(`cannot read Messages (${String(e instanceof Error ? e.message : e)}); the app running this needs Full Disk Access in System Settings > Privacy & Security`);
  }
}

// Newer macOS stores many messages only in attributedBody, an NSArchiver
// typedstream: "NSString", a few marker bytes, '+', a length, then UTF-8.
function decodeBody(blob: Uint8Array | null): string {
  if (!blob) return "";
  const buf = Buffer.from(blob);
  const at = buf.indexOf("NSString");
  if (at < 0) return "";
  let i = buf.indexOf(0x2b, at + 8);
  if (i < 0) return "";
  i++;
  let len = buf[i++];
  if (len === 0x81) { len = buf.readUInt16LE(i); i += 2; }
  else if (len === 0x82) { len = buf.readUInt32LE(i); i += 4; }
  return buf.subarray(i, i + len).toString("utf8");
}

// U+FFFC marks where an attachment sits in the text.
function messageText(text: string | null, body: Uint8Array | null): string {
  return (text ?? decodeBody(body)).replace(/\ufffc/g, "").trim();
}

// ---------- contacts ----------

type Contact = { name: string; phones: string[]; emails: string[] };

export function handleKey(handle: string): string {
  if (handle.includes("@")) return handle.trim().toLowerCase();
  const digits = handle.replace(/\D/g, "");
  return digits.length > 10 ? digits.slice(-10) : digits;
}

export function addressBooks(): string[] {
  const dbs = [join(ADDRESS_BOOK, "AddressBook-v22.abcddb")];
  const sources = join(ADDRESS_BOOK, "Sources");
  if (existsSync(sources)) for (const s of readdirSync(sources)) dbs.push(join(sources, s, "AddressBook-v22.abcddb"));
  return dbs.filter((p) => existsSync(p));
}

function byContact(rows: Iterable<{ owner: number; v: string }>): Map<number, string[]> {
  const grouped = new Map<number, string[]>();
  for (const { owner, v } of rows) {
    const values = grouped.get(owner);
    if (values) values.push(v);
    else grouped.set(owner, [v]);
  }
  return grouped;
}

function loadContacts(): Contact[] {
  const out: Contact[] = [];
  for (const path of addressBooks()) {
    const db = new Database(path, { readonly: true });
    try {
      const people = db.query(
        "SELECT Z_PK id, ZFIRSTNAME f, ZMIDDLENAME m, ZLASTNAME l, ZNICKNAME n, ZORGANIZATION o FROM ZABCDRECORD WHERE COALESCE(ZFIRSTNAME, ZLASTNAME, ZNICKNAME, ZORGANIZATION) IS NOT NULL",
      ).all() as { id: number; f: string | null; m: string | null; l: string | null; n: string | null; o: string | null }[];
      const phones = byContact(db.query<{ owner: number; v: string }, []>("SELECT ZOWNER owner, ZFULLNUMBER v FROM ZABCDPHONENUMBER WHERE ZFULLNUMBER IS NOT NULL").iterate());
      const emails = byContact(db.query<{ owner: number; v: string }, []>("SELECT ZOWNER owner, ZADDRESS v FROM ZABCDEMAILADDRESS WHERE ZADDRESS IS NOT NULL").iterate());
      for (const p of people) {
        const full = [p.f, p.m, p.l].filter(Boolean).join(" ");
        const name = [full || p.o || "", p.n && p.n !== full ? `(${p.n})` : ""].filter(Boolean).join(" ");
        out.push({ name, phones: phones.get(p.id) ?? [], emails: emails.get(p.id) ?? [] });
      }
    } finally {
      db.close();
    }
  }
  return out;
}

function nameIndex(contacts: Contact[]): Map<string, string> {
  const index = new Map<string, string>();
  for (const { name, phones, emails } of contacts) {
    for (const phone of phones) index.set(handleKey(phone), name);
    for (const email of emails) index.set(handleKey(email), name);
  }
  return index;
}

export function contactMatches(contact: Contact, query: string): boolean {
  const lower = query.trim().toLowerCase();
  if (!lower) return false;
  if (contact.name.toLowerCase().includes(lower)) return true;
  const tokens = lower.split(/\s+/).filter(Boolean);
  if (tokens.length < 2) return false;
  const words = contact.name.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return tokens.every((t) => words.some((w) => w.startsWith(t) || w.includes(t)));
}

export function contacts(opts: { name: string }): Contact[] {
  const q = String(opts.name ?? "").trim();
  if (!q) throw new Error("contacts needs name");
  return loadContacts().filter((c) => contactMatches(c, q)).slice(0, 20);
}

// ---------- chats ----------

type ChatRow = { id: number; guid: string; ident: string; dn: string | null; svc: string; style: number };
type ChatInfo = { chat: string; name: string; service: string; group: boolean; participants: string[] };

function participants(db: Database, chatId: number): string[] {
  return (db.query("SELECT h.id FROM chat_handle_join j JOIN handle h ON h.ROWID = j.handle_id WHERE j.chat_id = ?").all(chatId) as { id: string }[]).map((r) => r.id);
}

// A link that opens each conversation in Messages: sms:<handle> for one
// person, sms://open?addresses=... with every participant for a group.
export function chatLinks(guids: string[]): Map<string, string> {
  const db = openChatDb();
  try {
    const links = new Map<string, string>();
    const find = db.query(`SELECT ${CHAT_COLS} FROM chat c WHERE c.guid = ?`);
    for (const guid of new Set(guids)) {
      const c = find.get(guid) as ChatRow | null;
      if (!c) continue;
      const handles = participants(db, c.id);
      links.set(guid, c.style === 43 || handles.length > 1 ? `sms://open?addresses=${handles.map(encodeURIComponent).join(",")}` : `sms:${encodeURIComponent(handles[0] ?? c.ident)}`);
    }
    return links;
  } finally {
    db.close();
  }
}

function describe(db: Database, c: ChatRow, names: Map<string, string>): ChatInfo {
  const handles = participants(db, c.id);
  const label = (h: string) => names.get(handleKey(h)) ?? h;
  return {
    chat: c.guid,
    name: c.dn || (handles.length ? handles.map(label).join(", ") : label(c.ident)),
    service: c.svc,
    group: c.style === 43,
    participants: handles.map(label),
  };
}

const CHAT_COLS = "c.ROWID id, c.guid, c.chat_identifier ident, c.display_name dn, c.service_name svc, c.style";

// A chat by guid, handle, group name, or contact name. A person's direct chat
// wins over group chats they are in; if that person has several direct chats
// (different numbers), the most recent one is theirs. Anything else ambiguous
// is an error listing the candidates. `direct` leaves groups out unless named
// by guid.
function resolveChat(db: Database, q: string, names: Map<string, string>, direct = false, book: Contact[] = []): ChatRow {
  const needle = String(q ?? "").trim();
  if (!needle) throw new Error("give a chat: its id from imessage_chats, a phone number, an email, or a contact name");
  const exact = db.query(`SELECT ${CHAT_COLS} FROM chat c WHERE c.guid = ?`).get(needle) as ChatRow | null;
  if (exact) return exact;
  const key = handleKey(needle);
  const lower = needle.toLowerCase();
  const all = (db.query(`SELECT ${CHAT_COLS}, (SELECT MAX(message_date) FROM chat_message_join j WHERE j.chat_id = c.ROWID) d FROM chat c ORDER BY d DESC`).all() as (ChatRow & { d: number | null })[])
    .filter((c) => !direct || c.style !== 43);
  const who = (c: ChatRow) => [c.ident, ...participants(db, c.id)];
  const isPerson = (c: ChatRow) => who(c).some((h) => (key.length >= 7 && handleKey(h) === key) || (names.get(handleKey(h)) ?? "").toLowerCase().includes(lower));
  const tiers = [
    all.filter((c) => c.dn?.toLowerCase() === lower),
    all.filter((c) => c.style !== 43 && isPerson(c)),
    all.filter((c) => c.dn?.toLowerCase().includes(lower)),
    all.filter((c) => c.style === 43 && isPerson(c)),
  ];
  const matches = tiers.find((t) => t.length) ?? [];
  const label = (c: ChatRow) => describe(db, c, names).name;
  if (!matches.length && book.length) {
    const matchedContacts = book.filter((c) => contactMatches(c, needle));
    const contactKeys = new Set<string>();
    for (const c of matchedContacts) {
      for (const h of [...c.phones, ...c.emails]) {
        const hk = handleKey(h);
        if (h.includes("@") || hk.length >= 7) contactKeys.add(hk);
      }
    }
    if (contactKeys.size) {
      const byHandle = (c: ChatRow) => who(c).some((h) => contactKeys.has(handleKey(h)));
      const directHits = all.filter((c) => c.style !== 43 && byHandle(c));
      const groupHits = all.filter((c) => c.style === 43 && byHandle(c));
      const found = directHits.length ? directHits : groupHits;
      if (found.length) {
        const distinctNames = new Set(matchedContacts.map((c) => c.name.trim().toLowerCase()));
        if (found.length === 1 || (found[0].style !== 43 && (distinctNames.size === 1 || found.every((c) => label(c) === label(found[0]))))) {
          return found[0];
        }
        const list = found.slice(0, 8).map((c) => `${label(c)} (${c.guid})`).join("; ");
        throw new Error(`"${needle}" matches ${found.length} chats; pass one chat id: ${list}`);
      }
    }
  }
  if (!matches.length) throw new Error(`no chat matches "${needle}"`);
  if (matches.length === 1 || (matches[0].style !== 43 && matches.every((c) => label(c) === label(matches[0])))) return matches[0];
  const list = matches.slice(0, 8).map((c) => `${label(c)} (${c.guid})`).join("; ");
  throw new Error(`"${needle}" matches ${matches.length} chats; pass one chat id: ${list}`);
}

export function chats(opts: { limit?: number } = {}) {
  const limit = Math.min(Math.max(Number(opts.limit ?? 20), 1), 100);
  const db = openChatDb();
  try {
    const names = nameIndex(loadContacts());
    const rows = db.query(`
      WITH last AS (SELECT chat_id, MAX(message_date) d, message_id FROM chat_message_join GROUP BY chat_id ORDER BY d DESC LIMIT ?)
      SELECT ${CHAT_COLS}, m.date, m.text, m.attributedBody body, m.is_from_me me,
        (SELECT COUNT(*) FROM chat_message_join j JOIN message u ON u.ROWID = j.message_id
          WHERE j.chat_id = c.ROWID AND u.is_read = 0 AND u.is_from_me = 0 AND u.item_type = 0 AND u.error = 0) unread
      FROM last JOIN chat c ON c.ROWID = last.chat_id JOIN message m ON m.ROWID = last.message_id
      ORDER BY last.d DESC`).all(limit) as (ChatRow & { date: number; text: string | null; body: Uint8Array | null; me: number; unread: number })[];
    return rows.map((r) => ({
      ...describe(db, r, names),
      unread: r.unread,
      last: { at: toDate(r.date), fromMe: r.me === 1, text: messageText(r.text, r.body).slice(0, 200) },
    }));
  } finally {
    db.close();
  }
}

type MsgRow = { rowid: number; date: number; me: number; text: string | null; body: Uint8Array | null; att: number; handle: string | null };
type ThreadRow = MsgRow & { guid: string; reply: string | null };

function sender(me: number, handle: string | null, names: Map<string, string>): string {
  return me === 1 ? "me" : handle ? names.get(handleKey(handle)) ?? handle : "unknown";
}

function toMessage(r: MsgRow, names: Map<string, string>) {
  return {
    rowid: r.rowid,
    at: toDate(r.date),
    from: sender(r.me, r.handle, names),
    text: messageText(r.text, r.body),
    ...(r.att ? { attachment: true } : {}),
  };
}

const MSG_COLS = "m.ROWID rowid, m.date, m.is_from_me me, m.text, m.attributedBody body, m.cache_has_attachments att, h.id handle";

// Older macOS has no reply (before 11) or emoji-reaction (before 15) columns.
type ThreadCols = { select: string; emoji: string };
function threadCols(db: Database): ThreadCols {
  const has = new Set(db.query<{ name: string }, []>("PRAGMA table_info(message)").all().map((c) => c.name));
  return {
    select: `${MSG_COLS}, m.guid, ${has.has("thread_originator_guid") ? "m.thread_originator_guid" : "NULL"} reply`,
    emoji: has.has("associated_message_emoji") ? "m.associated_message_emoji" : "NULL",
  };
}

// Tapback rows point at one part of a message as "p:<part>/<guid>",
// "bp:<guid>" or the bare guid, which is always 36 characters; types
// 2000-2007 add one, the same type plus 1000 takes it back. Dates can't
// bound the lookup: another device's clock can date a tapback before its message.
const REACTIONS = ["loved", "liked", "disliked", "laughed", "emphasized", "questioned", "emoji", "sticker"];

type Reaction = { from: string; reaction: string };
type ReplyTo = { rowid: number; from: string; text: string } | { unavailable: true };

// What each reply answers and who reacted how, for messages read together.
function threadContext(db: Database, cols: ThreadCols, rows: ThreadRow[], names: Map<string, string>) {
  const replies = new Map<number, ReplyTo>();
  const reactions = new Map<number, Reaction[]>();
  if (!rows.length) return { replies, reactions };
  const original = db.query(`SELECT ${MSG_COLS} FROM message m LEFT JOIN handle h ON h.ROWID = m.handle_id WHERE m.guid = ?`);
  for (const r of rows) {
    if (!r.reply) continue;
    const o = original.get(r.reply) as MsgRow | null;
    replies.set(r.rowid, o ? { rowid: o.rowid, from: sender(o.me, o.handle, names), text: messageText(o.text, o.body).slice(0, 200) } : { unavailable: true });
  }
  const targets = new Map(rows.map((r) => [r.guid, r.rowid]));
  const tapbacks = db.query(`
    SELECT m.associated_message_guid target, substr(m.associated_message_guid, -36) guid, m.associated_message_type type, ${cols.emoji} emoji, m.is_from_me me, h.id handle
    FROM message m LEFT JOIN handle h ON h.ROWID = m.handle_id
    WHERE m.associated_message_guid IS NOT NULL AND m.associated_message_type BETWEEN 2000 AND 3007
      AND substr(m.associated_message_guid, -36) IN (${Array(targets.size).fill("?").join(",")})
    ORDER BY m.date`).all(...targets.keys()) as { target: string; guid: string; type: number; emoji: string | null; me: number; handle: string | null }[];
  const live = new Map<number, Map<string, Reaction>>();
  for (const t of tapbacks) {
    const rowid = targets.get(t.guid);
    const kind = t.type % 1000;
    if (rowid === undefined || kind > 7) continue;
    const from = sender(t.me, t.handle, names);
    const reaction = kind === 6 && t.emoji ? t.emoji : REACTIONS[kind];
    const key = `${t.target}\n${from}\n${kind === 6 ? `emoji:${t.emoji ?? ""}` : kind}`;
    const onMessage = live.get(rowid) ?? new Map<string, Reaction>();
    if (t.type < 3000) onMessage.set(key, { from, reaction });
    else onMessage.delete(key);
    live.set(rowid, onMessage);
  }
  for (const [rowid, onMessage] of live) {
    const standing = new Map([...onMessage.values()].map((r) => [`${r.from}\n${r.reaction}`, r]));
    if (standing.size) reactions.set(rowid, [...standing.values()]);
  }
  return { replies, reactions };
}

function withContext(db: Database, cols: ThreadCols, rows: ThreadRow[], names: Map<string, string>) {
  const { replies, reactions } = threadContext(db, cols, rows, names);
  const files = messageFiles(db, rows.map((r) => r.rowid));
  return (rowid: number) => ({
    ...(replies.has(rowid) ? { replyTo: replies.get(rowid) } : {}),
    ...(reactions.has(rowid) ? { reactions: reactions.get(rowid) } : {}),
    ...(files.has(rowid) ? { files: files.get(rowid) } : {}),
  });
}

export function history(opts: { chat: string; limit?: number; since?: number }) {
  const limit = Math.min(Math.max(Number(opts.limit ?? 30), 1), 200);
  const db = openChatDb();
  try {
    const book = loadContacts();
    const names = nameIndex(book);
    const c = resolveChat(db, opts.chat, names, false, book);
    const cols = threadCols(db);
    const rows = db.query(`
      SELECT ${cols.select} FROM chat_message_join j JOIN message m ON m.ROWID = j.message_id LEFT JOIN handle h ON h.ROWID = m.handle_id
      WHERE j.chat_id = ? AND m.ROWID > ? AND ${REAL} ORDER BY m.date DESC LIMIT ?`).all(c.id, Number(opts.since ?? 0), limit) as ThreadRow[];
    const extra = withContext(db, cols, rows, names);
    return { ...describe(db, c, names), messages: rows.reverse().map((r) => ({ ...toMessage(r, names), ...extra(r.rowid) })) };
  } finally {
    db.close();
  }
}

export function search(opts: { text?: string; from?: string; chat?: string; days?: number; limit?: number }) {
  const text = String(opts.text ?? "").trim().toLowerCase();
  const from = String(opts.from ?? "").trim();
  if (!text && !from) throw new Error("search needs text and/or from");
  const limit = Math.min(Math.max(Number(opts.limit ?? 30), 1), 200);
  const since = toAppleNs(Date.now() - Number(opts.days ?? 90) * 86_400_000);
  const db = openChatDb();
  try {
    const book = loadContacts();
    const names = nameIndex(book);
    // chat keeps one conversation's texts: on 10-07 and 10-12 agents named
    // one by number to search it, four times, and each call failed
    const only = opts.chat === undefined ? undefined : resolveChat(db, opts.chat, names, false, book).id;
    // `from` is a handle or a contact name; a name covers all of that contact's handles.
    const fromKeys = new Set<string>();
    if (from) {
      const lower = from.toLowerCase();
      for (const c of book) if (c.name.toLowerCase().includes(lower)) for (const h of [...c.phones, ...c.emails]) fromKeys.add(handleKey(h));
      if (handleKey(from).length >= 7 || from.includes("@")) fromKeys.add(handleKey(from));
      if (!fromKeys.size) throw new Error(`no contact or handle matches "${from}"`);
    }
    const cols = threadCols(db);
    const where = ["m.date >= ?", REAL, "(m.text IS NOT NULL OR m.attributedBody IS NOT NULL)"];
    const bindings: (number | string)[] = [since];
    if (only !== undefined) {
      where.push("j.chat_id = ?");
      bindings.push(only);
    }
    if (fromKeys.size) {
      const handles: number[] = [];
      for (const { rowid, id } of db.query<{ rowid: number; id: string | null }, []>("SELECT ROWID rowid, id FROM handle").iterate()) {
        if (id && fromKeys.has(handleKey(id))) handles.push(rowid);
      }
      if (!handles.length) return [];
      where.push("m.is_from_me IS NOT 1", "m.handle_id IN (SELECT value FROM json_each(?))");
      bindings.push(JSON.stringify(handles));
    }
    const rows = db.query<ThreadRow & { chat: string; cid: number; ident: string; dn: string | null; svc: string; style: number }, (number | string)[]>(`
      SELECT ${cols.select}, c.guid chat, c.ROWID cid, c.chat_identifier ident, c.display_name dn, c.service_name svc, c.style
      FROM message m JOIN chat_message_join j ON j.message_id = m.ROWID JOIN chat c ON c.ROWID = j.chat_id LEFT JOIN handle h ON h.ROWID = m.handle_id
      WHERE ${where.join(" AND ")}
      ORDER BY m.date DESC`).iterate(...bindings);
    const hits = [];
    const found: ThreadRow[] = [];
    for (const r of rows) {
      const msg = toMessage(r, names);
      if (text && !msg.text.toLowerCase().includes(text)) continue;
      hits.push({ ...msg, chat: r.chat, chatName: describe(db, { id: r.cid, guid: r.chat, ident: r.ident, dn: r.dn, svc: r.svc, style: r.style }, names).name });
      found.push(r);
      if (hits.length >= limit) break;
    }
    const extra = withContext(db, cols, found, names);
    return hits.map((r) => ({ ...r, ...extra(r.rowid) }));
  } finally {
    db.close();
  }
}

// ---------- receiving files ----------

type AttachmentRow = {
  rowid: number; id: string; name: string | null; mime: string | null; bytes: number;
  path: string | null; state: number; message: number; messageGuid: string; date: number; chat: number;
};
type AttachmentInfo = { id: string; name: string; mime: string | null; bytes: number; downloaded: boolean; path?: string };

function attachmentRows(db: Database, where: string, values: (string | number)[]): AttachmentRow[] {
  const rows = db.query<AttachmentRow, (string | number)[]>(`
    SELECT DISTINCT a.ROWID rowid, a.guid id, a.transfer_name name, a.mime_type mime,
      a.total_bytes bytes, a.filename path, a.transfer_state state, m.ROWID message,
      m.guid messageGuid, m.date, cj.chat_id chat
    FROM attachment a JOIN message_attachment_join j ON j.attachment_id = a.ROWID
      JOIN message m ON m.ROWID = j.message_id JOIN chat_message_join cj ON cj.message_id = m.ROWID
    WHERE COALESCE(a.hide_attachment, 0) = 0 AND ${REAL} AND (${where})`).all(...values);
  // ROWID is download order, not the order of pictures within the message.
  const part = (r: AttachmentRow) => Number(/^at_(\d+)_/.exec(r.id)?.[1] ?? r.rowid);
  return rows.sort((a, b) => a.date - b.date || a.message - b.message || part(a) - part(b));
}

function localAttachment(row: AttachmentRow): string | undefined {
  if (!row.path || (row.state !== 0 && row.state !== TRANSFER_DONE)) return undefined;
  const path = row.path.startsWith("~/") ? join(HOME, row.path.slice(2)) : row.path;
  const st = statSync(path, { throwIfNoEntry: false });
  // State 5 can survive offloading, and state 0 can still have a local file.
  return st?.isFile() && st.size > 0 && (!row.bytes || st.size === row.bytes) ? path : undefined;
}

function attachmentInfo(row: AttachmentRow): AttachmentInfo {
  const path = localAttachment(row);
  return { id: row.id, name: basename(row.name || row.path || row.id), mime: row.mime, bytes: row.bytes, downloaded: path !== undefined, ...(path ? { path } : {}) };
}

function messageFiles(db: Database, messages: number[]) {
  const files = new Map<number, AttachmentInfo[]>();
  if (!messages.length) return files;
  for (const row of attachmentRows(db, `m.ROWID IN (${messages.map(() => "?").join(",")})`, messages)) {
    const group = files.get(row.message) ?? [];
    if (!group.some((file) => file.id === row.id)) group.push(attachmentInfo(row));
    files.set(row.message, group);
  }
  return files;
}

async function attachmentHelper(args: string[], request?: unknown): Promise<{ pressed?: string[]; launched?: number; error?: string; clipboard?: boolean }> {
  const running = execFileAsync(ATTACHMENTS, args, { timeout: 20000 });
  const kill = () => running.child.kill();
  process.once("exit", kill);
  running.child.stdin?.end(request === undefined ? undefined : JSON.stringify(request));
  try {
    return JSON.parse((await running).stdout);
  } catch (e) {
    const stderr = typeof e === "object" && e !== null && "stderr" in e ? String(e.stderr).trim() : "";
    throw new Error(`Messages files ${args[0]} failed: ${stderr || (e instanceof Error ? e.message : String(e))}`);
  } finally {
    process.off("exit", kill);
  }
}

function requestedAttachments(db: Database, ids: string[]) {
  const rows = attachmentRows(db, `a.guid IN (${ids.map(() => "?").join(",")})`, ids);
  return ids.map((id) => {
    const row = rows.find((r) => r.id === id);
    if (!row) throw new Error(`no visible Messages attachment: ${id}`);
    return row;
  });
}

function saveAttachment(source: string, folder: string, name: string): string {
  const ext = extname(name);
  const stem = basename(name, ext);
  for (let n = 1; ; n++) {
    const path = join(folder, n === 1 ? name : `${stem} ${n}${ext}`);
    try {
      copyFileSync(source, path, constants.COPYFILE_EXCL);
      return path;
    } catch (e) {
      if (!(e && typeof e === "object" && "code" in e && e.code === "EEXIST")) throw e;
    }
  }
}

async function receiveFiles(opts: { ids: string[]; out?: string; clipboard?: boolean }) {
  if (!Array.isArray(opts.ids) || !opts.ids.length || opts.ids.some((id) => typeof id !== "string" || !id.trim())) throw new Error("ids must be attachment ids from imessage_history or imessage_search");
  if (opts.out !== undefined && !isAbsolute(opts.out)) throw new Error("out must be an absolute folder path");
  const ids = [...new Set(opts.ids)];
  const db = openChatDb();
  let launched: number | undefined;
  try {
    let rows = requestedAttachments(db, ids);
    const names = nameIndex(loadContacts());
    for (;;) {
      const target = rows.find((row) => !localAttachment(row));
      if (!target) break;
      const name = basename(target.name || target.path || target.id);
      const siblings = attachmentRows(db, "m.ROWID = ? AND cj.chat_id = ?", [target.message, target.chat]);
      if (siblings.some(row => row.id !== target.id && basename(row.name || row.path || row.id) === name)) {
        throw new Error(`Messages has multiple files called ${name} in the same message; download the file in Messages and try again`);
      }
      const chat = db.query<ChatRow, [number]>(`SELECT ${CHAT_COLS} FROM chat c WHERE c.ROWID = ?`).get(target.chat);
      if (!chat) throw new Error("the attachment's conversation no longer exists");
      const request = {
        guid: target.messageGuid,
        conversation: [describe(db, chat, names).name, chat.ident, ...(chat.dn ? [chat.dn] : [])],
        file: { id: target.id, name },
      };
      const result = await attachmentHelper(["fetch"], request);
      launched ??= result.launched;
      if (result.error) throw new Error(result.error);
      if (result.pressed?.length !== 1 || result.pressed[0] !== target.id) throw new Error("Messages did not request the selected attachment download");
      const deadline = Date.now() + TRANSFER_MS;
      let seenOtherState = target.state !== TRANSFER_FAILED;
      for (;;) {
        rows = requestedAttachments(db, ids);
        const pending = rows.find((row) => row.id === target.id && !localAttachment(row));
        if (!pending) break;
        if (pending.state !== TRANSFER_FAILED) seenOtherState = true;
        else if (seenOtherState) throw new Error(`Messages failed to download ${pending.name || pending.id}; clipboard unchanged`);
        if (Date.now() >= deadline) throw new Error(`Messages did not finish downloading ${pending.name || pending.id} within ${TRANSFER_MS / 1000} s; clipboard unchanged`);
        await Bun.sleep(250);
      }
    }
    if (opts.out) mkdirSync(opts.out, { recursive: true });
    const files = rows.map((row) => {
      const source = localAttachment(row);
      if (!source) throw new Error(`${row.name || row.id} is no longer on this Mac; clipboard unchanged`);
      const info = attachmentInfo(row);
      const path = opts.out ? saveAttachment(source, opts.out, info.name) : source;
      return { ...info, downloaded: true, path };
    });
    if (opts.clipboard) {
      const copied = await attachmentHelper(["copy", ...files.map((file) => file.path)]);
      if (copied.clipboard !== true) throw new Error("the clipboard copy was not confirmed");
    }
    return { files, ...(opts.clipboard ? { clipboard: true } : {}) };
  } finally {
    db.close();
    if (launched !== undefined) await attachmentHelper(["quit", String(launched)]);
  }
}

// ---------- sign-in codes ----------

const CODE_HINT = /\b(code|verif\w*|passcode|otp|pin|log ?in|sign[- ]?in|2fa|one[- ]time|authenticat\w*)\b/gi;
const CODE = /(?<![\p{L}\p{N}$€£¥.,#:/])(?<!\d-)(\d{3}[- ]\d{3}|\d{4,8})(?![\p{L}\p{N}%:/]|[.,-]\d)/gu;
const CLAUSE_END = /[.!?;\n。！？؛]/u;
const NEXT_LINE = /^[ \t]*:[ \t]*\r?\n[ \t]*$/;
const STANDALONE = /^[ \t]*(\d{3}[- ]\d{3}|\d{6})[ \t]*$/gm;
const PRESENTED = /【(\d{6})】|「(\d{6})」|«[ \t]*(\d{6})[ \t]*»/gu;
const GOOGLE = /(?<![\p{L}\p{N}])G-(\d{6})(?![\p{L}\p{N}%:/]|[.,-]\d)/gu;
type SmsFormat = "presented" | "google";

const digitsOf = (value: string) => value.replace(/[- ]/g, "");
const onlyCode = (codes: Set<string>): string | null => codes.size === 1 ? codes.values().next().value ?? null : null;

function smsCode(text: string, format?: SmsFormat): string | null {
  const body = text.normalize("NFKC");
  const numbers = [...body.matchAll(CODE)];
  if (format) {
    const presented = new Set<string>();
    for (const match of body.matchAll(STANDALONE)) presented.add(digitsOf(match[1]));
    for (const match of body.matchAll(PRESENTED)) presented.add(match[1] ?? match[2] ?? match[3]);
    if (format === "google") for (const match of body.matchAll(GOOGLE)) presented.add(match[1]);
    if (presented.size) {
      const code = onlyCode(presented);
      return code && !numbers.some((m) => digitsOf(m[1]) !== code) ? code : null;
    }
  }
  const hints = [...body.matchAll(CODE_HINT)];
  const after = new Set<string>();
  const before = new Set<string>();
  for (const match of numbers) {
    const start = match.index;
    const end = start + match[0].length;
    const code = digitsOf(match[1]);
    const dateYear = code.length === 4 && /(?:^|\s)\p{L}{3,}\.?\s+\d{1,2}\s+$/u.test(body.slice(0, start));
    for (const hint of hints) {
      const hintEnd = hint.index + hint[0].length;
      if (hintEnd <= start) {
        const between = body.slice(hintEnd, start);
        if (!CLAUSE_END.test(between) || NEXT_LINE.test(between)) after.add(code);
      } else if (!dateYear && end <= hint.index && !CLAUSE_END.test(body.slice(end, hint.index))) before.add(code);
    }
  }
  if (!after.size) return onlyCode(before);
  const code = onlyCode(after);
  for (const other of before) if (other !== code) return null;
  return code;
}

export function findCode(text: string): string | null {
  return smsCode(text);
}

// The code of a text: the one its last line binds to a site in the WebOTP
// form ("@shop.example #123456", Apple adding "%apple.com"), so the site
// it is for is known, or else the one findCode finds.
const BOUND = /^@([a-z\d.-]+\.[a-z]{2,}) #([a-z\d]{4,10})(?:\s|$)/i;

function codeOf(text: string, format?: SmsFormat): { code: string; bound?: string } | null {
  const bound = BOUND.exec(text.split("\n").findLast((line) => line.trim())?.trim() ?? "");
  if (bound) return { code: bound[2], bound: bound[1].toLowerCase() };
  const code = smsCode(text, format);
  return code ? { code } : null;
}

// A text with a code in it. handle: the number or address it came from;
// from: the contact's name for it, else the handle; at: ms since 1970.
export type CodeText = { rowid: number; at: number; handle: string; from: string; text: string; code: string; bound?: string };
export type CodeTexts = { read(): CodeText[]; last(): number; close(): void };

// The texts with a code that come in after row after, or from time since
// on (ms since 1970; the minute before by default, as the code often lands
// before the call). Each read gives those new since the last, oldest first;
// last is the newest row of all, for a later wait to start after.
export function codeTexts(opts: { after?: number; since?: number; format?: (handle: string) => SmsFormat | undefined } = {}): CodeTexts {
  const db = openChatDb();
  try {
    const names = nameIndex(loadContacts());
    const incoming = db.query<MsgRow, [number, number]>(`
      SELECT ${MSG_COLS} FROM message m LEFT JOIN handle h ON h.ROWID = m.handle_id
      WHERE m.ROWID > ? AND m.date >= ? AND m.is_from_me = 0 AND ${REAL} ORDER BY m.ROWID`);
    let cursor = opts.after ?? 0;
    const floor = opts.after === undefined ? toAppleNs(opts.since ?? Date.now() - 60_000) : 0;
    return {
      read: () => incoming.all(cursor, floor).flatMap((r) => {
        cursor = Math.max(cursor, r.rowid);
        const message = toMessage(r, names);
        const found = codeOf(message.text, opts.format?.(r.handle ?? ""));
        return found ? [{ rowid: r.rowid, at: Date.parse(message.at), handle: r.handle ?? "", from: message.from, text: message.text, ...found }] : [];
      }),
      last: () => Math.max(cursor, db.query<{ n: number }, []>("SELECT IFNULL(MAX(ROWID), 0) n FROM message").get()?.n ?? 0),
      close: () => db.close(),
    };
  } catch (e) {
    db.close();
    throw e;
  }
}

// A poll is one read by row id: about a microsecond on a 160,000-message
// database, so a 90-second wait costs about 2 ms of CPU. At 1.5 s a code sat
// unseen for 0.75 s on average.
export const CODE_POLL_MS = 100;

export async function waitCode(opts: { seconds?: number; since?: number } = {}) {
  const seconds = Math.min(Math.max(Number(opts.seconds ?? 30), 1), 90);
  const deadline = Date.now() + seconds * 1000;
  const texts = codeTexts(opts.since === undefined ? {} : { after: Number(opts.since) });
  try {
    for (;;) {
      const newest = texts.read().at(-1);
      if (newest) return { status: "received", code: newest.code, from: newest.from, at: new Date(newest.at).toISOString(), since: newest.rowid };
      if (Date.now() >= deadline) return { status: "timeout", since: texts.last() };
      await Bun.sleep(CODE_POLL_MS);
    }
  } finally {
    texts.close();
  }
}

// ---------- sending ----------

// argv carries the text or file path and the target, so nothing is spliced
// into the script.
function sendScript(what: "text" | "file", to: "chat" | "handle"): string {
  const item = what === "file" ? "(POSIX file (item 1 of argv)) as alias" : "item 1 of argv";
  const target = to === "chat"
    ? "send x to chat id (item 2 of argv)"
    : "set svc to 1st account whose service type = iMessage\n    send x to participant (item 2 of argv) of svc";
  return `on run argv
  set x to ${item}
  tell application "Messages"
    ${target}
  end tell
end run`;
}

// Messages is sandboxed and reads a file handed to it by AppleScript only
// under ~/Library/Messages. From ~/Pictures the send passes, and Messages
// marks it delivered, as an empty bubble with no attachment row; from
// elsewhere the transfer fails. So each file is copied into a folder of its
// own here first; Messages copies it into its Attachments on taking it.
const STAGING = join(HOME, "Library", "Messages", ".send-staging");

// Receipts must belong to the intended conversation, not another chat
// sending the same text or file at the same time.
type SentChat = Pick<ChatRow, "guid" | "ident" | "svc" | "style">;
const SENT_CHAT = "c.guid, c.chat_identifier ident, c.service_name svc, c.style";
function inSendingChat(row: SentChat, chat: boolean, target: string): boolean {
  return chat ? row.guid === target
    : row.style !== 43 && row.svc === "iMessage" && handleKey(row.ident) === handleKey(target);
}

const OUR_ROW = `SELECT m.is_sent, m.is_delivered, m.error, ${SENT_CHAT} FROM message m
  JOIN chat_message_join j ON j.message_id = m.ROWID JOIN chat c ON c.ROWID = j.chat_id
  WHERE m.ROWID > ? AND m.is_from_me = 1 AND m.text = ? ORDER BY m.ROWID DESC`;
type OurRow = SentChat & { is_sent: number; is_delivered: number; error: number };

// A file went only when its row reaches transfer_state 5; the message row
// alone says delivered even for the empty bubble.
const OUR_ATTACHMENT = `SELECT m.ROWID rowid, m.error, a.transfer_state state, a.total_bytes bytes, ${SENT_CHAT} FROM attachment a
  JOIN message_attachment_join j ON j.attachment_id = a.ROWID JOIN message m ON m.ROWID = j.message_id
  JOIN chat_message_join cj ON cj.message_id = m.ROWID JOIN chat c ON c.ROWID = cj.chat_id
  WHERE m.ROWID > ? AND m.is_from_me = 1 AND a.transfer_name = ? ORDER BY m.ROWID`;
type OurAttachment = SentChat & { rowid: number; error: number; state: number; bytes: number };
const TRANSFER_DONE = 5;
const TRANSFER_FAILED = 6;
// Messages usually writes the attachment row within a second or two.
// Its absence does not prove that an interrupted send had no effect.
const ATTACH_APPEAR_MS = 15000;
const TRANSFER_MS = 120000;

async function runSend<T>(script: string, argv: string[], confirm: () => Promise<T>): Promise<T> {
  let started = false;
  try {
    const running = execFileAsync("osascript", ["-e", script, ...argv], { timeout: 20000 });
    started = running.child.pid !== undefined;
    await running;
  } catch (e) {
    const stderr = typeof e === "object" && e !== null && "stderr" in e ? String(e.stderr) : "";
    if (/-1743|not authorized to send apple events/i.test(stderr)) {
      throw new HarnessError("blocked", "macOS has not allowed this app to control Messages: System Settings > Privacy & Security > Automation", { effect: "none" });
    }
    if (!started) {
      throw new HarnessError("command_failed", `Messages send could not start: ${e instanceof Error ? e.message : String(e)}`, { effect: "none" });
    }
    // Killing osascript does not cancel an Apple event already in Messages.
    // Reconcile the outgoing row even when the subprocess times out or fails.
  }
  try {
    return await confirm();
  } catch (e) {
    throw new HarnessError("effect_unknown", e instanceof Error ? e.message : String(e), {
      next: `Do not resend this draft. Check imessage_history for ${JSON.stringify(argv[1])} for the exact outgoing text or file, including later history reads. A timeout or an empty immediate read does not prove it was not sent.`,
    });
  }
}

function newestRowid(): number {
  const db = openChatDb();
  try {
    return (db.query("SELECT IFNULL(MAX(ROWID), 0) n FROM message").get() as { n: number }).n;
  } finally {
    db.close();
  }
}

type FileToSend = { path: string; name: string; bytes: number };

function filesToSend(paths: unknown): FileToSend[] {
  if (paths === undefined) return [];
  if (!Array.isArray(paths)) throw new Error("files is a list of absolute file paths");
  return paths.map((p) => {
    const path = String(p);
    if (!isAbsolute(path)) throw new Error(`give an absolute path, not ${path}`);
    if (!existsSync(path)) throw new Error(`no file at ${path}`);
    const st = statSync(path);
    if (!st.isFile()) throw new Error(`${path} is not a file`);
    if (st.size === 0) throw new Error(`${path} is empty`);
    return { path, name: basename(path), bytes: st.size };
  });
}

// Sends one file and waits for chat.db to show it went; returns the rowid of
// its message, after which the next send's rows are looked for.
async function sendFile(file: FileToSend, dir: string, index: number, chat: boolean, target: string, after: number, to: string): Promise<number> {
  const own = join(dir, String(index));
  mkdirSync(own);
  const staged = join(own, file.name);
  copyFileSync(file.path, staged);
  return runSend(sendScript("file", chat ? "chat" : "handle"), [staged, target], async () => {
    const start = Date.now();
    for (;;) {
      await Bun.sleep(500);
      const db = openChatDb();
      let row: OurAttachment | undefined;
      try {
        row = db.query<OurAttachment, [number, string]>(OUR_ATTACHMENT).all(after, file.name).find((r) => inSendingChat(r, chat, target));
      } finally {
        db.close();
      }
      const waited = Date.now() - start;
      if (!row) {
        if (waited > ATTACH_APPEAR_MS) throw new Error(`Messages has no attachment receipt for ${file.name}; ${to} may have got an empty message.`);
        continue;
      }
      if (row.error || row.state === TRANSFER_FAILED) throw new Error(`Messages failed to send ${file.name} to ${to} (transfer state ${row.state}, error ${row.error})`);
      if (row.state === TRANSFER_DONE) return row.rowid;
      if (waited > TRANSFER_MS) throw new Error(`${file.name} was still uploading to ${to} after ${TRANSFER_MS / 1000} s (transfer state ${row.state}).`);
    }
  });
}

// Drafts the user was shown, a file each, so that the CLI's next process
// can approve one: <id>.json holds a hash of what it would send and when it
// was made; approving renames it to <id>.used, which only one caller can.
// Approval was approved: true, which a model could set on its first call
// and which re-resolved the recipient, so a draft to one chat by name could
// go to another (audit SH-21).
const DRAFTS = join(HOME, ".local", "share", "browser-harness", "drafts");
const DRAFT_MS = 30 * 60_000;

// A draft file's hash and time, or undefined for a file that is not one.
function readDraft(file: string): { payload: string; at: number } | undefined {
  try {
    const d: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (d && typeof d === "object" && "payload" in d && typeof d.payload === "string" && "at" in d && typeof d.at === "number") return { payload: d.payload, at: d.at };
  } catch {}
  return undefined;
}

function issueDraft(payload: string): string {
  mkdirSync(DRAFTS, { recursive: true, mode: 0o700 });
  for (const name of readdirSync(DRAFTS)) {
    const old = readDraft(join(DRAFTS, name));
    if (!old || Date.now() - old.at > DRAFT_MS) rmSync(join(DRAFTS, name), { force: true });
  }
  const id = randomBytes(6).toString("hex");
  writeFileSync(join(DRAFTS, `${id}.json`), JSON.stringify({ payload, at: Date.now() }), { mode: 0o600, flag: "wx" });
  return id;
}

function redeemDraft(id: unknown, payload: string): void {
  const refused = (why: string) => new HarnessError("invalid_argument", `nothing was sent: ${why}`, { retryable: false, next: "show the user the draft and wait for their yes before approving it" });
  if (typeof id !== "string" || !/^[0-9a-f]{12}$/.test(id)) throw refused("approved takes the draftId of the draft the user approved; call without approved for the draft");
  const file = join(DRAFTS, `${id}.json`);
  const shown = readDraft(file);
  if (!shown) throw refused(existsSync(join(DRAFTS, `${id}.used`)) ? `draft ${id} was approved once already, and a draft sends once; draft again for another send` : `no draft ${id} (a draft lasts ${DRAFT_MS / 60_000} min); draft it again`);
  if (Date.now() - shown.at > DRAFT_MS) throw refused(`draft ${id} is over ${DRAFT_MS / 60_000} min old; draft it again`);
  if (shown.payload !== payload) throw refused(`this is not draft ${id}: its recipient, text, or files differ; draft it again`);
  try {
    renameSync(file, join(DRAFTS, `${id}.used`));
  } catch {
    throw refused(`draft ${id} was approved once already, and a draft sends once`);
  }
}

function oneHandle(to: string): boolean {
  if (/^[^\s@]+@[^\s@]+$/.test(to)) return true;
  const digits = to.replace(/\D/g, "").length;
  return digits >= 7 && digits <= 15 && /^(?:(?:tel|sms):)?\+?[\d\s().\p{Pd}\u2212]+$/iu.test(to);
}

export async function send(opts: { to: string; text?: string; files?: string[]; approved?: string | boolean }) {
  const text = String(opts.text ?? "");
  const files = filesToSend(opts.files);
  if (!text.trim() && !files.length) throw new Error("send needs text, files, or both");
  const to = String(opts.to ?? "").trim();
  const db = openChatDb();
  let draft: { to: string; chat: string | null; service: string; text: string; files: string[]; recent: { from: string; text: string }[] };
  try {
    const book = loadContacts();
    const names = nameIndex(book);
    let c: ChatRow | null = null;
    // A new conversation is allowed only to one explicit phone number or
    // email, and a bare one means that person, never a group they are in.
    const bare = oneHandle(to);
    const handleLike = bare && (to.includes("@") || handleKey(to).length >= 10);
    try {
      c = resolveChat(db, to, names, bare, book);
    } catch (e) {
      if (!handleLike || !/^no chat matches/.test(String((e as Error).message))) throw e;
    }
    const recent = c
      ? (db.query(`SELECT ${MSG_COLS} FROM chat_message_join j JOIN message m ON m.ROWID = j.message_id LEFT JOIN handle h ON h.ROWID = m.handle_id
          WHERE j.chat_id = ? AND ${REAL} ORDER BY m.date DESC LIMIT 4`).all(c.id) as MsgRow[]).reverse().map((r) => {
          const m = toMessage(r, names);
          return { from: m.from, text: m.text.slice(0, 200) };
        })
      : [];
    draft = {
      to: c ? describe(db, c, names).name : to,
      chat: c?.guid ?? null,
      service: c?.svc ?? "iMessage",
      text,
      files: files.map((f) => `${f.path} (${Math.ceil(f.bytes / 1024)} KB)`),
      recent,
    };
  } finally {
    db.close();
  }
  // What the draft would send: the chat it resolved to, the text, and each
  // file's bytes.
  const hash = createHash("sha256").update(JSON.stringify([draft.chat ?? to, draft.service, text]));
  for (const f of files) hash.update(f.path).update(readFileSync(f.path));
  const payload = hash.digest("hex");
  if (opts.approved === undefined || opts.approved === false) {
    const draftId = issueDraft(payload);
    return { status: "draft", draftId, ...draft, next: `show the user this recipient, text, files, and recent lines; only after they say yes, call again with the same to, text, and files and approved: "${draftId}"` };
  }
  redeemDraft(opts.approved, payload);
  const chat = draft.chat !== null;
  const target = draft.chat ?? to;
  // Files first, each confirmed before the next, so a failed file stops the
  // rest and the text.
  const sent: { file: string; bytes: number }[] = [];
  try {
    if (files.length) {
      mkdirSync(STAGING, { recursive: true });
      const dir = mkdtempSync(join(STAGING, "send-"));
      try {
        let after = newestRowid();
        for (const [i, f] of files.entries()) {
          try {
            after = await sendFile(f, dir, i, chat, target, after, draft.to);
          } catch (e) {
            throw new Error(`${e instanceof Error ? e.message : String(e)}${text.trim() ? " The text was not sent." : ""}`, { cause: e });
          }
          sent.push({ file: f.name, bytes: f.bytes });
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    if (!text.trim()) return { status: "sent", to: draft.to, files: sent };
    const startRowid = newestRowid();
    return await runSend(sendScript("text", chat ? "chat" : "handle"), [text, target], async () => {
      const done = (status: string) => ({ status, to: draft.to, ...(sent.length ? { files: sent } : {}) });
      // Confirm from the database, including after a command timeout.
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        await Bun.sleep(700);
        const check = openChatDb();
        try {
          const row = check.query<OurRow, [number, string]>(OUR_ROW).all(startRowid, text).find((r) => inSendingChat(r, chat, target));
          if (row?.error) throw new Error(`Messages reported error ${row.error} sending to ${draft.to}`);
          if (row?.is_delivered) return done("delivered");
          if (row?.is_sent) return done("sent");
        } finally {
          check.close();
        }
      }
      throw new Error("Messages has no sent receipt yet; the send outcome is unknown.");
    });
  } catch (e) {
    if (!sent.length) throw e;
    throw new HarnessError("effect_unknown", `${e instanceof Error ? e.message : String(e)} Sent before this failure: ${sent.map((s) => s.file).join(", ")}.`, {
      next: "Do not resend the whole draft. Check imessage_history for the exact outgoing files and text before deciding what remains unsent.",
    });
  }
}

// ---------- tool table ----------

export const IMESSAGE_TOOLS: Record<string, Tool> = {
  imessage_chats: {
    desc: "Recent conversations: id, name, unread count, last message.",
    params: { limit: { type: "number", description: "default 20, max 100" } },
    run: async (a) => chats({ limit: a.limit as number | undefined }),
  },
  imessage_history: {
    desc: "Conversation messages and files, oldest first; replyTo is the message a reply answers, reactions the tapbacks on it.",
    params: {
      chat: { type: "string", description: "chat id, phone, email, or contact name" },
      limit: { type: "number", description: "default 30, max 200" },
      since: { type: "number", description: "only messages after this rowid" },
    },
    required: ["chat"],
    run: async (a) => history(a as { chat: string; limit?: number; since?: number }),
  },
  imessage_files: {
    desc: "Fetch history/search file ids, including iCloud. Opens Messages (may mark read). out saves originals without overwriting; clipboard copies verified file URLs.",
    params: {
      ids: { type: "array", items: { type: "string" } },
      out: { type: "string", description: "absolute folder" },
      clipboard: { type: "boolean" },
    },
    required: ["ids"],
    run: (a) => receiveFiles(a as { ids: string[]; out?: string; clipboard?: boolean }),
  },
  imessage_search: {
    desc: "Search texts across conversations; chat keeps one, from limits the sender.",
    params: {
      text: { type: "string", description: "words to find, case-insensitive" },
      chat: { type: "string", description: "one conversation: id, phone, email, or name" },
      from: { type: "string", description: "sender: contact name, phone, or email" },
      days: { type: "number", description: "how far back, default 90" },
      limit: { type: "number", description: "default 30, max 200" },
    },
    run: async (a) => search(a as { text?: string; from?: string; chat?: string; days?: number; limit?: number }),
  },
  imessage_wait_code: {
    desc: "Wait for the newest sign-in code texted since a minute ago. Returns {status:'received',code,from,since} or {status:'timeout',since}. Type it into the page; never repeat it in chat.",
    params: {
      seconds: { type: "number", description: "how long to wait, default 30, max 90" },
      since: { type: "number", description: "since of an earlier answer, for a later code" },
    },
    run: (a) => waitCode(a as { seconds?: number; since?: number }),
  },
  contacts: {
    desc: "Find contact phones and emails.",
    params: { name: { type: "string", description: "part of a name or company" } },
    required: ["name"],
    run: async (a) => contacts(a as { name: string }),
  },
  imessage_send: {
    desc: "Draft text/files; files go first, separately. Show the recipient, exact text/files and recent lines. Send only after the user approves that draft: approved:draftId. Never approve it yourself. Fails unless every file uploads.",
    params: {
      to: { type: "string", description: "chat id, unique name, or phone/email" },
      text: { type: "string", description: "message text" },
      files: { type: "array", items: { type: "string" }, description: "absolute file paths" },
      approved: { type: "string", description: "draftId of the draft the user approved" },
    },
    required: ["to"],
    run: (a) => send(a as { to: string; text?: string; files?: string[]; approved?: string }),
  },
};
