// browser round: one round of open-question research in one call. An agent
// that sends each search, each page read and each grep as its own turn re-reads
// its whole context every time: on three real runs 55 to 70 % of the cost was
// that re-reading, and 131 of 237 turns were greps over saved pages. A round
// runs here instead: every search, every page saved whole, every term looked
// up in the documents saved so far, and one digest back.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";

export type Call = (tool: string, args: Record<string, unknown>) => Promise<unknown>;
type Range = [from: number, to: number];
export type Term = { pattern: string; in?: string };
export type Slice = { file: string; from?: number; to?: number };
export type Plan = { searches: string[]; reads: string[]; terms: Term[]; prints: Slice[]; outlines: string[]; budget?: number };
export type Ledger = {
  rounds: number;
  // a search that answered, by its words; one that failed is left out so a later round sends it again
  searches: Record<string, { round: number; found: number }>;
  // an address read or refused, by the address asked for; a note is a page saved that is a wall, not content
  pages: Record<string, { round: number; file?: string; title?: string; error?: string; note?: string }>;
  // the round a document first joined the corpus, by its path under the folder
  docs: Record<string, number>;
  // the lines of each document a digest has already printed, 1-based and inclusive
  shown: Record<string, Range[]>;
};

const PLAN_LINE = /^(search|read|term|term in \S+|print|outline|budget):\s*(.+)$/;
const PLAN_HELP = [
  "a round's plan, one per line:",
  "  search: words                 a web search; every address it finds is read and saved whole",
  "  read: address                 a page to read and save whole",
  "  term: pattern                 a regex (any case) looked up in every document saved so far (pages/ and docs/)",
  "  term in pages/ti*: pattern    the same, in the documents whose path matches the glob",
  "  print: file:from-to           those lines of a saved document (print: file for all of it)",
  "  outline: file                 the headings of a saved document, with their line numbers",
  "  budget: 120000                characters of hits this digest may print (default 60000)",
].join("\n");

export function parsePlan(text: string): Plan {
  const plan: Plan = { searches: [], reads: [], terms: [], prints: [], outlines: [] };
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = PLAN_LINE.exec(line);
    if (!m) throw new Error(`not a plan line: ${line}\n${PLAN_HELP}`);
    const [verb, value] = [m[1], m[2].trim()];
    if (verb === "search") plan.searches.push(value);
    else if (verb === "read") plan.reads.push(value);
    else if (verb === "term") plan.terms.push({ pattern: value });
    else if (verb.startsWith("term in ")) plan.terms.push({ pattern: value, in: verb.slice("term in ".length) });
    else if (verb === "outline") plan.outlines.push(value);
    else if (verb === "budget") {
      if (!/^\d+$/.test(value)) throw new Error(`budget takes a number of characters; got: ${value}`);
      plan.budget = Number(value);
    } else {
      const s = /^(.+):(\d+)-(\d+)$/.exec(value);
      plan.prints.push(s ? { file: s[1], from: Number(s[2]), to: Number(s[3]) } : { file: value });
    }
  }
  if (!text.split("\n").some((l) => PLAN_LINE.test(l.trim()))) throw new Error(`the plan is empty\n${PLAN_HELP}`);
  return plan;
}

// The addresses in a web_search answer (web-api.ts formatResults): a numbered
// title line, then the address indented under it.
export function addressesIn(results: string): string[] {
  return [...results.matchAll(/^\d+\. .*\n {3}(https?:\/\/\S+)/gm)].map((m) => m[1]);
}

const unique = <T>(items: T[]): T[] => [...new Set(items)];
const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e)).split("\n")[0];
const count = (n: number, one: string, many = `${one}s`): string => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

function loadLedger(dir: string): Ledger {
  const path = join(dir, "ledger.json");
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) as Ledger : { rounds: 0, searches: {}, pages: {}, docs: {}, shown: {} };
}

// The documents of a folder: the pages map saved under pages/, and what the
// agent put under docs/ itself (a PDF's text, an API's answer). Its own notes
// and the digests sit beside them and are not looked up.
function documents(dir: string): string[] {
  const found: string[] = [];
  const walk = (at: string) => {
    if (!existsSync(at)) return;
    for (const name of readdirSync(at).sort()) {
      const path = join(at, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(txt|md|json|csv)$/.test(name)) found.push(relative(dir, path));
    }
  };
  walk(join(dir, "pages"));
  walk(join(dir, "docs"));
  return found;
}

type MapPage = { ok?: boolean; url?: string; title?: string; error?: string; value?: { saved?: unknown }; pageState?: { kind?: string } };
type MapReply = { pages?: MapPage[]; urls?: string[] };

// map reads four pages at a time for 50 s and answers every page it was sent:
// one it did not finish, or never began, comes back as a failure ("unfinished
// when map's 50 s ran out"). Sent 150 addresses at once, one run lost 769 of
// 1,208 pages that way. So a call holds what 50 s has room for, and a page map
// ran out of time on is sent once more, among few enough that it starts at once.
const PAGES_PER_MAP = 12;
const PAGES_PER_RETRY = 4;
const UNFINISHED = /^unfinished when map's /;

// Reads one call's worth of addresses into the ledger; returns the ones map ran out of time on.
async function mapSome(urls: string[], dir: string, round: number, ledger: Ledger, call: Call): Promise<string[]> {
  let pending = urls;
  while (pending.length) {
    let reply: MapReply;
    try {
      reply = await call("map", { urls: pending, save: join(dir, "pages") }) as MapReply;
    } catch (e) {
      for (const url of pending) ledger.pages[url] = { round, error: errorText(e) };
      break;
    }
    const pages = (reply.pages ?? []).filter((p) => typeof p.url === "string");
    for (const p of pages) {
      const saved = typeof p.value?.saved === "string" ? p.value.saved : undefined;
      const kind = p.pageState?.kind;
      const note = kind && kind !== "content" && kind !== "unjudged" ? `the page is ${kind.replace("_", " ")}, not content` : undefined;
      ledger.pages[p.url as string] = saved && p.ok
        ? { round, file: relative(dir, saved), ...(p.title ? { title: p.title } : {}), ...(note ? { note } : {}) }
        : { round, error: p.error ?? note ?? "map answered without a saved page" };
    }
    const left = (reply.urls ?? []).filter((u) => !Object.hasOwn(ledger.pages, u));
    // a pass that read nothing would be asked the same thing for ever
    if (!pages.length) {
      for (const url of left) ledger.pages[url] = { round, error: "map did not reach it" };
      break;
    }
    pending = left;
  }
  return urls.filter((u) => UNFINISHED.test(ledger.pages[u]?.error ?? ""));
}

async function readPages(urls: string[], dir: string, round: number, ledger: Ledger, call: Call): Promise<void> {
  const again: string[] = [];
  for (let i = 0; i < urls.length; i += PAGES_PER_MAP) again.push(...await mapSome(urls.slice(i, i + PAGES_PER_MAP), dir, round, ledger, call));
  for (let i = 0; i < again.length; i += PAGES_PER_RETRY) await mapSome(again.slice(i, i + PAGES_PER_RETRY), dir, round, ledger, call);
}

function matcher(term: string): RegExp {
  try {
    return new RegExp(term, "i");
  } catch {
    return new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
  }
}

// A page map read is paragraphs with blank lines between them and often no
// heading marks: a short capitalised line standing alone, without a sentence's end, is a heading.
function headings(lines: string[]): number[] {
  const out: number[] = [];
  for (const [i, line] of lines.entries()) {
    const text = line.trim();
    if (/^#{1,6}\s+\S/.test(text)) out.push(i);
    else if (/^[A-Z0-9]/.test(text) && text.length >= 3 && text.length <= 60 && text.split(/\s+/).length <= 8 && /[A-Za-z]/.test(text) && !/[.,;:!?|)\]]$/.test(text) && !text.includes("://") && !lines[i - 1]?.trim() && !lines[i + 1]?.trim()) out.push(i);
  }
  return out;
}

const shownAt = (ranges: Range[], line: number): boolean => ranges.some(([from, to]) => line >= from && line <= to);

function addRange(ranges: Range[], from: number, to: number): Range[] {
  const merged: Range[] = [];
  for (const r of [...ranges, [from, to] as Range].sort((a, b) => a[0] - b[0])) {
    const last = merged.at(-1);
    if (last && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1]);
    else merged.push([r[0], r[1]]);
  }
  return merged;
}

// What a digest prints of passages unless the plan sets its own: about what
// twelve of a real run's grep answers held.
const BUDGET_CHARS = 60_000;
const CONTEXT_CHARS = 300;
const HIT_CHARS = 1200;

export type Doc = { file: string; lines: string[]; chars: number; fresh: boolean; address?: string; title?: string };
// One hit line, with the nearest line that has words on each side of it.
type Hit = { doc: Doc; line: number; from: number; to: number; terms: number[]; re: RegExp };

function around(lines: string[], line: number): Range {
  let from = line;
  let to = line;
  for (let n = line - 1; n >= 1 && n >= line - 3; n--) if (lines[n - 1].trim()) { from = n; break; }
  for (let n = line + 1; n <= lines.length && n <= line + 3; n++) if (lines[n - 1].trim()) { to = n; break; }
  return [from, to];
}

function hitsOf(doc: Doc, patterns: (RegExp | undefined)[], shown: Range[], tally: { hits: number; docs: number; before: number }[]): Hit[] {
  const byLine = new Map<number, number[]>();
  for (const [t, re] of patterns.entries()) {
    if (!re) continue;
    let any = false;
    for (const [i, line] of doc.lines.entries()) {
      if (!re.test(line)) continue;
      any = true;
      tally[t].hits++;
      if (shownAt(shown, i + 1)) tally[t].before++;
      else byLine.set(i + 1, [...(byLine.get(i + 1) ?? []), t]);
    }
    if (any) tally[t].docs++;
  }
  return [...byLine].sort((a, b) => a[0] - b[0]).map(([line, terms]) => {
    const [from, to] = around(doc.lines, line);
    return { doc, line, from, to, terms, re: patterns[terms[0]] as RegExp };
  });
}

function contextLine(text: string): string {
  return text.length <= CONTEXT_CHARS ? text : `${text.slice(0, CONTEXT_CHARS)}… (cut at ${CONTEXT_CHARS} of ${text.length} characters)`;
}

function hitLine(text: string, re: RegExp): string {
  if (text.length <= HIT_CHARS) return text;
  // a line this long is a whole page on one line: print around the match
  const start = Math.max(0, (re.exec(text)?.index ?? 0) - HIT_CHARS / 2);
  return `${start ? "…" : ""}${text.slice(start, start + HIT_CHARS)}… (characters ${start}-${start + HIT_CHARS} of ${text.length})`;
}

export type DigestInput = { docs: Doc[]; terms: Term[]; prints: Slice[]; outlines: string[]; budget?: number; shown: Record<string, Range[]> };

// The digest of a round: the new documents, how each term did, the passages
// the budget holds (rare terms first, every document before any document's
// second passage), then what the plan asked to print. It adds what it printed to `shown`.
export function digest({ docs, terms, prints, outlines, budget = BUDGET_CHARS, shown }: DigestInput): string[] {
  const mark = (file: string, from: number, to: number) => { shown[file] = addRange(shown[file] ?? [], from, to); };
  const patterns = terms.map((t) => matcher(t.pattern));
  const tally = terms.map(() => ({ hits: 0, docs: 0, before: 0 }));
  const byDoc = new Map<Doc, Hit[]>();
  for (const doc of docs) {
    const scoped = terms.map((t, i) => (t.in === undefined || new Bun.Glob(t.in).match(doc.file) ? patterns[i] : undefined));
    const found = hitsOf(doc, scoped, shown[doc.file] ?? [], tally);
    if (found.length) byDoc.set(doc, found);
  }

  // the lines each document prints, by line number; a hit line replaces the same line taken as context
  const lines = new Map<Doc, Map<number, string>>();
  const taken = new Set<Hit>();
  // the same datasheet comes back from three hosts: a hit line printed from one document is not printed from another
  const printedFrom = new Map<string, Doc>();
  const repeats = new Map<Doc, number>();
  const take = (hit: Hit): number => {
    taken.add(hit);
    const key = hit.doc.lines[hit.line - 1].replace(/\s+/g, " ").trim().toLowerCase();
    const first = printedFrom.get(key) ?? printedFrom.set(key, hit.doc).get(key) as Doc;
    if (first !== hit.doc) {
      repeats.set(hit.doc, (repeats.get(hit.doc) ?? 0) + 1);
      mark(hit.doc.file, hit.line, hit.line);
      return 0;
    }
    const of = lines.get(hit.doc) ?? lines.set(hit.doc, new Map()).get(hit.doc) as Map<number, string>;
    let added = 0;
    for (let n = hit.from; n <= hit.to; n++) {
      const text = hit.doc.lines[n - 1];
      if (!text.trim() || (n !== hit.line && of.has(n))) continue;
      const printed = n === hit.line ? hitLine(text, hit.re) : contextLine(text);
      added += printed.length - (of.get(n)?.length ?? 0);
      of.set(n, printed);
    }
    return added;
  };
  // rare terms first: a term with three hits is shown whole before one with a thousand takes the room
  const order = terms.map((_, i) => i).sort((a, b) => tally[a].hits - tally[b].hits);
  const having = (t: number) => [...byDoc.values()].map((hs) => hs.filter((h) => h.terms.includes(t))).filter((q) => q.length);
  let room = budget;
  for (const [k, t] of order.entries()) {
    let share = Math.floor(room / (order.length - k));
    // every document's first hit before any document's second
    const queues = having(t).sort((a, b) => b[0].terms.length - a[0].terms.length);
    for (let pass = 0; share > 0 && queues.some((q) => q.length > pass); pass++) {
      for (const q of queues) {
        const hit = q[pass];
        if (!hit || share <= 0 || taken.has(hit)) continue;
        const size = take(hit);
        share -= size;
        room -= size;
      }
    }
  }
  const totalFor = terms.map((_, t) => having(t).reduce((n, q) => n + q.length, 0));
  const printedFor = terms.map((_, t) => having(t).reduce((n, q) => n + q.filter((h) => taken.has(h)).length, 0));

  const fresh = docs.filter((d) => d.fresh);
  const index = fresh.length
    ? [`new documents this round (${fresh.length}):`, ...fresh.map((d) => `  ${[d.file, count(d.chars, "character"), d.title ?? d.lines.find((l) => l.trim())?.trim().slice(0, 90), d.address].filter(Boolean).join(" | ")}`), ""]
    : [];

  const width = Math.max(0, ...terms.map((t) => t.pattern.length + (t.in ? t.in.length + 4 : 0)));
  const table = terms.length
    ? ["terms (hit lines / documents; hits printed now of those not printed before). To see what is left of a term, narrow it, scope it with `term in <glob>:`, or raise `budget:`.", ...terms.map((t, i) => {
      const name = `${t.pattern}${t.in ? ` in ${t.in}` : ""}`.padEnd(width);
      if (!tally[i].hits) return `  ${name}  0 / 0   <- in no document`;
      const left = totalFor[i] - printedFor[i];
      return `  ${name}  ${tally[i].hits} / ${tally[i].docs}   ${printedFor[i]} of ${totalFor[i]}${tally[i].before ? `, ${tally[i].before} hit lines printed in earlier rounds` : ""}${left ? `   <- ${left} left` : ""}`;
    }), ...(repeats.size ? [`  ${count([...repeats.values()].reduce((a, b) => a + b, 0), "hit line")} in ${count(repeats.size, "document")} left out: word for word a line printed below from another document`] : []), ""]
    : [];

  const sections: string[] = [];
  for (const [doc, of] of lines) {
    const heads = headings(doc.lines);
    const all = byDoc.get(doc) ?? [];
    const rest = all.filter((h) => !taken.has(h)).map((h) => h.line);
    const hit = new Set(all.filter((h) => taken.has(h)).map((h) => h.line));
    const same = repeats.get(doc);
    const out = [`== ${[doc.file, doc.title, count(doc.lines.length, "line")].filter(Boolean).join(" | ")}${same ? ` | ${count(same, "hit line")} left out, printed from another document` : ""}${rest.length ? ` | ${count(rest.length, "more hit")} from line ${rest.slice(0, 12).join(", ")}${rest.length > 12 ? ", …" : ""}` : ""}`];
    let last = 0;
    let under: number | undefined;
    for (const n of [...of.keys()].sort((a, b) => a - b)) {
      // a break wherever lines with words were passed over, with the heading the next lines stand under
      if (doc.lines.slice(last, n - 1).some((l) => l.trim())) {
        const head = heads.findLast((h) => h + 1 < n);
        out.push(head !== undefined && head !== under ? `  … under "${doc.lines[head].trim()}"` : "  …");
        under = head;
      }
      out.push(`  ${n}: ${of.get(n)}`);
      // a neighbour cut short was not shown: a later term that hits it prints it whole
      if (hit.has(n) || of.get(n) === doc.lines[n - 1]) mark(doc.file, n, n);
      last = n;
    }
    sections.push(out.join("\n"));
  }

  const find = (file: string) => docs.find((d) => d.file === file);
  for (const file of outlines) {
    const doc = find(file);
    if (!doc) sections.push(`== ${file}: no such document in this folder`);
    else {
      const found = headings(doc.lines);
      sections.push([`== outline of ${file} (${count(doc.lines.length, "line")}, ${count(found.length, "heading")})`, ...found.map((h) => `  ${h + 1}: ${doc.lines[h].trim()}`)].join("\n"));
    }
  }
  for (const p of prints) {
    const doc = find(p.file);
    if (!doc) {
      sections.push(`== ${p.file}: no such document in this folder`);
      continue;
    }
    const from = p.from ?? 1;
    const to = Math.min(p.to ?? doc.lines.length, doc.lines.length);
    sections.push([`== ${p.file} lines ${from}-${to} of ${doc.lines.length}`, ...doc.lines.slice(from - 1, to).map((text, i) => `  ${from + i}: ${text}`)].join("\n"));
    mark(p.file, from, to);
  }
  return [...index, ...table, ...sections];
}

function loadDoc(dir: string, file: string, ledger: Ledger, round: number): Doc {
  const text = readFileSync(join(dir, file), "utf8");
  const page = Object.entries(ledger.pages).find(([, p]) => p.file === file);
  ledger.docs[file] ??= round;
  return { file, lines: text.split("\n"), chars: text.length, fresh: ledger.docs[file] === round, ...(page ? { address: page[0], ...(page[1].title ? { title: page[1].title } : {}) } : {}) };
}

// One round: the plan's searches, every address they find and the plan names
// read and saved whole, then the digest. Writes the digest and the ledger into the folder.
export async function round(plan: Plan, dir: string, call: Call): Promise<string> {
  mkdirSync(join(dir, "pages"), { recursive: true });
  const ledger = loadLedger(dir);
  const n = ++ledger.rounds;

  const searches = unique(plan.searches);
  const sent = searches.filter((q) => !Object.hasOwn(ledger.searches, q));
  const failed: string[] = [];
  const found: string[] = [];
  // one at a time: a burst is what the search engines refuse
  for (const query of sent) {
    try {
      const addresses = addressesIn(String(await call("web_search", { query })));
      ledger.searches[query] = { round: n, found: addresses.length };
      found.push(...addresses);
    } catch (e) {
      failed.push(`  failed, send it again next round: ${query} (${errorText(e)})`);
    }
  }

  const wanted = unique([...plan.reads, ...found]);
  const fresh = wanted.filter((u) => !Object.hasOwn(ledger.pages, u));
  await readPages(fresh, dir, n, ledger, call);
  const refused = fresh.filter((u) => ledger.pages[u]?.error);

  const docs = documents(dir).map((file) => loadDoc(dir, file, ledger, n));
  const local = (file: string) => (isAbsolute(file) ? relative(dir, file) : file);
  const body = digest({
    docs, terms: plan.terms, budget: plan.budget, shown: ledger.shown,
    prints: plan.prints.map((p) => ({ ...p, file: local(p.file) })), outlines: plan.outlines.map(local),
  });

  const repeated = searches.length - sent.length;
  const head = [
    `round ${n} in ${dir}`,
    `searches: ${sent.length} sent, ${sent.length - failed.length} answered${repeated ? `, ${repeated} sent in an earlier round and skipped` : ""}; ${count(unique(found).length, "address", "addresses")} found, ${fresh.length} not read before`,
    ...failed,
    `pages: ${fresh.length - refused.length} read and saved whole, ${refused.length} not read`,
    ...refused.map((u) => `  not read: ${u} (${ledger.pages[u].error})`),
    ...fresh.filter((u) => ledger.pages[u]?.note).map((u) => `  saved, but ${ledger.pages[u].note}: ${u}`),
    `corpus: ${count(docs.length, "document")}, ${count(docs.reduce((sum, d) => sum + d.chars, 0), "character")}; ${docs.filter((d) => d.fresh).length} new this round`,
    "",
  ];
  const text = [...head, ...body].join("\n");
  writeFileSync(join(dir, `round-${n}.md`), text);
  writeFileSync(join(dir, "ledger.json"), JSON.stringify(ledger));
  return text;
}
