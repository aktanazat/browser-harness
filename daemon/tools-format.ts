// Schema projection and compact text formatting for CLI and MCP tool responses.

import { BROWSER_MEMORY_TRUST } from "./browser-memory-runtime.ts";
import { type Challenge } from "./challenge.ts";
import { splitNews } from "./continuity.ts";
import { readFailure } from "./failures.ts";
import { type Fielded } from "./fields.ts";
import { addressedNote, defused, fence, type Shielded } from "./injection.ts";
import { mapText, type Listing, type MapAnswer, type Page } from "./map.ts";
import { plainState, stateLine } from "./page-state.ts";
import { redactedLine, type Redacted } from "./redact.ts";
import { type SnapshotUpdate } from "./snapshot-updates.ts";
import type { Steps, Tool } from "./tools.ts";

export function inputSchema(tool: Tool) {
  const properties = Object.fromEntries(Object.entries(tool.params).map(([name, { validate: _validate, ...schema }]) => [name, schema]));
  return { type: "object", properties, ...(tool.required ? { required: tool.required } : {}) };
}

type Snapshot = Shielded & { url: string; title: string; nodes: number; truncated: boolean; snapshot: string; documentId?: string; update?: SnapshotUpdate; changes?: "delta" | "unchanged"; challenge?: Challenge; guide?: string; notes?: string };
type Incomplete = { reason: string; hint: string };
type Raised = { type: string; message: string; answer: string | boolean | null };
type Extract = Shielded & { url: string; title: string; text: string; truncated?: boolean; total?: number; saved?: string; incomplete?: Incomplete; harvested?: string; dialogs?: Raised[] };
// a chat's messages, oldest first, and how many earlier ones were left out
type Chat = Shielded & { url: string; title: string; messages: { from: string; text: string }[]; earlier?: number };

// The line under text cut at its limit: how much of it shows, and where
// the whole is, or how to read more.
function cutLine(text: string, v: { truncated?: boolean; total?: number; saved?: string }): string {
  if (v.truncated !== true) return "";
  const shown = `${text.length}${v.total === undefined ? "" : ` of ${v.total}`} characters`;
  if (v.saved === undefined) return `\n…showing the first ${shown}; without maxBytes, or with save, the read is whole`;
  return `\n…showing ${shown}; full text in ${v.saved}`;
}

// A list read cut only because the caller set maxBytes.
const LIST_CUT = "\n…truncated at the maxBytes you set; without maxBytes, or with save, the read is whole";

// A dialog a gather's clicks or scrolls raised, as the read reports it: a
// confirm the page asked went unseen, and its answer shaped the list.
function raisedLine(d: Raised): string {
  const answered = d.answer === null || d.answer === false ? "dismissed" : typeof d.answer === "string" ? `answered ${JSON.stringify(d.answer)}` : "accepted";
  return `${d.type} ${JSON.stringify(d.message)}${d.type === "alert" || d.type === "print" ? "" : `, ${answered}`}`;
}

// save_source needs only the receipt's id; the whole receipt as JSON was
// 64-69 tokens on every read that held one.
function receiptLine(value: object): string {
  return "memoryReceipt" in value && value.memoryReceipt && typeof value.memoryReceipt === "object" && "id" in value.memoryReceipt ? `\nmemoryReceipt: ${String(value.memoryReceipt.id)}` : "";
}

// What open, goto, and info say of a tab, on one line, without a page state that judges nothing.
function tabLine(value: object): string {
  const { pageState, ...rest } = value as { pageState?: unknown };
  return JSON.stringify({ ...rest, ...(pageState === undefined || plainState(value) ? {} : { pageState }) });
}

// One text form for every consumer (CLI, MCP): trees and page text stay readable instead of arriving as escaped JSON strings.
export function formatResult(value: unknown): string {
  if (value && typeof value === "object" && "pageFailure" in value) {
    const { pageFailure, ...receipt } = value;
    const problem = readFailure(pageFailure);
    if (problem) {
      const line = `page read failed: ${problem.message}; ${problem.next}`;
      return `${formatResult(receipt)}\n${line}`;
    }
  }
  // Notes, hints, optional-memory warnings, and what redaction cut stay visible beside every read shape.
  if (value && typeof value === "object" && !Array.isArray(value) && ("note" in value || "hint" in value || "memoryWarning" in value || "redacted" in value)) {
    const { note, hint, memoryWarning, redacted: cut, ...rest }: { note?: unknown; hint?: unknown; memoryWarning?: unknown; redacted?: Redacted } = value;
    const tail = [...(note === undefined ? [] : [`note: ${String(note)}`]), ...(hint === undefined ? [] : [`hint: ${String(hint)}`]), ...(memoryWarning === undefined ? [] : [`memoryWarning: ${String(memoryWarning)}`]), ...(cut === undefined ? [] : [redactedLine(cut)])];
    const body = formatResult(Object.keys(rest).length === 1 && "value" in rest ? rest.value : rest);
    return [body, ...tail].join("\n");
  }
  if (typeof value === "string") return value;
  const news = value && typeof value === "object" ? splitNews(value) : null;
  if (news) return `${news.line}\n${formatResult(news.rest)}`;
  if (value && typeof value === "object") {
    if ("trust" in value && value.trust === BROWSER_MEMORY_TRUST) return JSON.stringify(value, null, 1);
    const v = value as Partial<Snapshot & Extract & Chat & Steps> & { page?: unknown; pages?: (Page | Listing)[]; tables?: unknown[]; images?: { src: string; alt?: string; width?: number; height?: number; from?: string }[] };
    const warn = `${stateLine(value)}${v.addressedToAI ? `${addressedNote(v.addressedToAI)}\n` : ""}`;
    const head = `# ${defused(String(v.title))} — ${v.url}`;
    if (typeof v.snapshot === "string") {
      const note = v.truncated ? "; truncated at the maxNodes you set: without maxNodes the snapshot is whole, or narrow with query or root, or save it to a file" : "";
      const changed = v.changes === "delta" ? "; changes since your last snapshot of this tab: - gone, + new; for the whole page, snapshot {tab, full: true}"
        : v.changes === "unchanged" ? "; unchanged since your last snapshot of this tab; for the whole page, snapshot {tab, full: true}" : "";
      const check = v.challenge ? `challenge: ${JSON.stringify(v.challenge)}\n` : "";
      const notes = `${v.guide ? `guide: ${v.guide}\n` : ""}${v.notes ? `${v.notes}\n` : ""}`;
      const update = v.update ? `update: ${v.update.kind === "delta" ? fence(JSON.stringify(v.update)) : JSON.stringify(v.update)}\n` : "";
      return `${head} (${v.nodes} nodes${note}${changed})\n${update}${check}${warn}${notes}${v.snapshot === "(no change)" ? v.snapshot : fence(v.snapshot)}${receiptLine(value)}`;
    }
    if (typeof v.text === "string") {
      if (typeof v.title === "string") return `${head}\n${warn}\n${fence(v.text)}${cutLine(v.text, v)}${v.incomplete ? `\n…incomplete: ${v.incomplete.reason}; ${v.incomplete.hint}` : ""}${v.harvested ? `\n…${v.harvested}` : ""}${v.dialogs?.length ? `\nPage-reported dialogs: ${v.dialogs.map(raisedLine).join("; ")}` : ""}${receiptLine(value)}`;
      // fetch and pdf read: their other fields, then the text as it is
      const { text, ...rest } = v;
      const { total } = value as { total?: unknown };
      const cut = v.truncated ? `showing the first ${text.length}${typeof total === "number" ? ` of ${total}` : ""} characters; without maxBytes, or with save, the read is whole\n` : "";
      return `${JSON.stringify(rest)}\n${cut}\n${fence(text)}`;
    }
    if (v.page !== undefined) {
      const { page, ...rest } = v;
      return `${tabLine(rest)}\n\n${formatResult(page)}`;
    }
    if (Array.isArray(v.steps)) {
      const lines = v.steps.map((s) => {
        const hasReceipt = s.value && typeof s.value === "object" && "pageFailure" in s.value && readFailure(s.value.pageFailure);
        const detail = s.error === undefined || hasReceipt ? formatResult(s.value) : `error: ${s.error}`;
        return `[${s.step} ${s.tool}] ${detail}`;
      });
      if (v.notRun) lines.push(`stopped: the ${v.notRun} other step${v.notRun === 1 ? "" : "s"} did not run`);
      return lines.join("\n");
    }
    if (Array.isArray(v.pages)) return mapText(value as MapAnswer, formatResult);
    // extract with fields: where each field came from, then a row a line
    if ("fields" in value && Array.isArray((value as Partial<Fielded>).rows)) {
      const { fields, missing, unused, source, sources, rows, truncated, next } = value as Fielded & { truncated?: boolean; next?: string };
      const report = JSON.stringify({ fields, ...(missing ? { missing } : {}), ...(unused ? { unused } : {}), ...(sources ? { source, sources } : {}) });
      return `${head}\n${warn}\n${fence([report, ...rows.map((r) => JSON.stringify(r))].join("\n"))}${truncated ? LIST_CUT : ""}${next ? `\nnext: ${next}` : ""}`;
    }
    // extract as table: each table as one line of JSON
    if (Array.isArray(v.tables)) {
      const note = v.truncated ? LIST_CUT : "";
      const { next } = value as { next?: unknown };
      return `${head}\n\n${fence(v.tables.map((t) => JSON.stringify(t)).join("\n"))}${note}${typeof next === "string" ? `\nnext: ${next}` : ""}`;
    }
    // net pages: what was read and how, then a row a line
    const feed = value as { feed?: unknown; rows?: unknown[]; count?: unknown; saved?: unknown };
    if (feed.feed !== undefined && Array.isArray(feed.rows)) {
      const { rows, ...rest } = feed;
      const none = typeof feed.saved === "string" ? `no row fits maxBytes; all ${String(feed.count)} are in ${feed.saved}` : "no rows";
      return `${warn}${JSON.stringify(rest)}\n\n${rows.length ? fence(rows.map((row) => JSON.stringify(row)).join("\n")) : none}`;
    }
    // extract as images: a picture a line, its size and alt after it
    if (Array.isArray(v.images)) {
      const note = v.truncated ? LIST_CUT : "";
      const lines = v.images.map((i) => [i.src, ...(i.width ? [`${i.width}x${i.height ?? "?"}`] : []), ...(i.from ? [`(${i.from})`] : []), ...(i.alt ? [JSON.stringify(i.alt)] : [])].join(" "));
      return `${head}\n${warn}\n${lines.length ? fence(lines.join("\n")) : "no pictures found"}${note}`;
    }
    // extract as chat: a message a line, after who wrote it.
    if (Array.isArray(v.messages)) {
      const earlier = v.earlier ? `(${v.earlier} earlier message${v.earlier === 1 ? "" : "s"} left out)\n` : "";
      if (typeof v.url === "string") return `${head}\n${warn}${earlier}\n${fence(v.messages.map((m) => `${m.from}: ${m.text.replaceAll("\n", "\n  ")}`).join("\n"))}`;
      type File = { id: string; name: string; path?: string; downloaded?: boolean };
      const chat = value as { name?: string; chat?: string; service?: string; messages: { from: string; text: string; at?: string; rowid?: number; files?: File[]; attachment?: true }[] };
      const files = (fs: File[]) => ` [${fs.map((f) => `${f.name}: id ${f.id}${f.path ? `, ${f.path}` : f.downloaded === false ? ", not downloaded" : ""}`).join("; ")}]`;
      const line = (m: (typeof chat.messages)[number]) => `${m.from}${m.at || m.rowid !== undefined ? ` (${[m.at, m.rowid === undefined ? undefined : `#${m.rowid}`].filter(Boolean).join(", ")})` : ""}: ${(m.text ?? "").replaceAll("\n", "\n  ")}${m.files?.length ? files(m.files) : m.attachment ? " [attachment]" : ""}`;
      return `# messages with ${defused(String(chat.name ?? chat.chat ?? "this chat"))}${chat.service ? ` (${chat.service})` : ""}${chat.chat ? `, chat ${chat.chat}` : ""}\n${warn}\n${fence(chat.messages.map(line).join("\n"))}`;
    }
    if (typeof v.url === "string" && typeof v.title === "string") return tabLine(value);
    // eval's answer: the script's result, without the envelope that says it ran,
    // unless the result carries its own ok, which would then read as a tool failure
    const ran = value as { ok?: unknown; result?: unknown };
    const ownOk = typeof ran.result === "object" && ran.result !== null && "ok" in ran.result;
    if (ran.ok === true && ran.result !== undefined && !ownOk && Object.keys(ran).every((k) => k === "ok" || k === "result" || k === "saved")) return JSON.stringify(ran.result, null, 1);
  }
  return JSON.stringify(value, null, 1);
}
