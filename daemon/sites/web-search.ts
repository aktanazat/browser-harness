// An agent's web search: Bing through the browser first, Google when
// Bing's line is long or it cannot answer, and the local page store
// (page-store.ts) for a repeat of a recent query and for pages agents
// already read. A site: search asks Google first, as Bing answers those
// with unrelated pages. Never solves a bot check itself: once Google shows
// its "unusual traffic" page, every search on the Mac skips Google for
// GOOGLE_REST_MS; an agent can solve it in the search tab and so bring
// Google back sooner, and the owner is asked only when no engine answers.
//
// Bing comes first because its links carry the page's address. On 11-30
// Harness Browser's Google links were sealed /goto links; resolving ten
// at once made Google answer "Verifying your request" for 35-46 s to every
// later link, in the browser too.
//
// On 11-02..08, 1,874 searches took 12.0 s median and 59.7 s at p90, with
// 30.4% failing: every search on the Mac waits for one Google turn 3 s
// after the last, and 54% arrived less than 3 s apart. On 11-18 32 agents
// asked 4 to 6 searches at a time, about 40 a minute fit through both
// engines, and searches waited up to 7.7 minutes: a search that would wait
// past MAX_WAIT_MS on both is now told at once when to search again.

import { HarnessError } from "../failures.ts";
import { SEARCH_GAP_MS } from "../pace.ts";
import { bingSearch, type Vertical } from "./bing-search.ts";
import { GOOGLE_REST_MS, googleSearch, HumanCheck, SearchBusy, type SearchResult } from "./google-search.ts";
import type { SiteKit } from "./kit.ts";
import { isComplexBooleanQuery, resultsOverlapQuery } from "./query-match.ts";

// The first wait asked of each engine's line; past it the other engine is
// asked, then both again twice as long, so a search takes whichever load
// starts first. One gap: an agent searching alone, one search after
// another, stays on its first engine, and the other takes the searches
// that would queue behind it.
const NEAR_MS = SEARCH_GAP_MS;
// Search operators Google answers and Bing does not.
const SITE_QUERY = /(?:^|\s)(?:site|inurl|intitle|filetype):/i;
// The longest a search waits for its load to start: some MCP clients end a
// call at 60 s, and the load and its read take seconds more.
const MAX_WAIT_MS = 45_000;
// A query asked again this soon is answered from the store.
const REPEAT_MS = 10 * 60_000;

export type PageHit = { url: string; title: string; readAt: number; excerpt: string };
// signedIn: the results are the owner's own (SIGNED_IN), read only in the browser.
export type WebSearch = { engine: "google" | "bing" | "stored" | "library" | SignedIn; results: SearchResult[]; notes: string[]; read: PageHit[]; signedIn?: true };
// The owner's own accounts: Slack, Notion and his X bookmarks through his
// signed-in browser (sites/slack.ts, sites/notion.ts, sites/x.ts), GitHub
// through his gh login, Gmail, Google Drive and his Google Calendar through
// his gws login, and his texts from
// Messages on this Mac (imessage.ts). Their results are his private mail,
// messages, files and code: an agent's tool and his own search watches
// (watch.ts, alerts to his phone) may search them, the search API for
// other apps (web-api.ts) may not, and none goes into the page store.
export type SignedIn = "gmail" | "slack" | "github" | "x" | "drive" | "calendar" | "notion" | "imessage";
export const SIGNED_IN: readonly SignedIn[] = ["gmail", "slack", "github", "x", "drive", "calendar", "notion", "imessage"];
export type SearchType = "web" | Vertical | "library" | SignedIn;
export const SEARCH_TYPES: readonly SearchType[] = ["web", "news", "images", "videos", "library", ...SIGNED_IN];

const isSignedIn = (type: SearchType): type is SignedIn => (SIGNED_IN as readonly string[]).includes(type);

type GmailHeader = { name: string; value: string };
type GmailThreadMeta = { id: string; messages?: { internalDate?: string; snippet?: string; payload?: { headers?: GmailHeader[] } }[] };
type DriveFile = { id: string; name: string; mimeType: string; webViewLink?: string; modifiedTime?: string; owners?: { displayName?: string }[] };
type CalendarTime = { dateTime?: string; date?: string };
type CalendarEvent = { id: string; summary?: string; htmlLink?: string; description?: string; location?: string; start?: CalendarTime; recurringEventId?: string; organizer?: { displayName?: string; email?: string } };

const DRIVE_KINDS: Record<string, string> = {
  "application/vnd.google-apps.document": "Google Docs",
  "application/vnd.google-apps.spreadsheet": "Google Sheets",
  "application/vnd.google-apps.presentation": "Google Slides",
  "application/vnd.google-apps.form": "Google Forms",
  "application/vnd.google-apps.folder": "Drive folder",
};
const YEAR_MS = 365 * 86_400_000;
// Calendar answers at most this many events a page.
const CALENDAR_PAGE = 2500;

// One read of his personal Google account through the gws wrapper in
// ~/.local/bin, which picks the account's own credentials; exit 2 is gws's
// credentials failure.
// body: a request body, for a write (a draft, an event) through gws.
export async function gws(what: string, command: string[], params: Record<string, unknown>, body?: unknown): Promise<unknown> {
  const bin = Bun.which("gws", { PATH: process.env.PATH ?? "" }) ?? `${process.env.HOME ?? ""}/.local/bin/gws`;
  const run = Bun.spawn([bin, "--account", "personal", ...command, "--params", JSON.stringify(params), ...(body === undefined ? [] : ["--json", JSON.stringify(body)])], { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
  if (code === 2) throw new HarnessError("unavailable", `not signed in to ${what} through gws; run gws-personal auth login in a terminal, then try again`);
  if (code !== 0) throw new HarnessError("unavailable", `${what} through gws failed: ${err.replace(/^Using keyring backend.*\n?/m, "").trim() || `exit ${code}`}`);
  return JSON.parse(out);
}

const eventAt = (t: CalendarTime | undefined) => Date.parse(t?.dateTime ?? t?.date ?? "");

// Texts live in Messages' database, which macOS lets only a program with
// Full Disk Access read: omp's web_search searches in omp's own process,
// but the browser daemon (launchd) has no such access.
async function texts(q: string, limit: number): Promise<SearchResult[]> {
  const { search, chatLinks } = await import("../imessage.ts");
  try {
    const found = search({ text: q, days: 3650, limit });
    const links = chatLinks(found.map((m) => m.chat));
    return found.flatMap((m) => {
      const url = links.get(m.chat);
      const text = m.text.replace(/\s+/g, " ").trim();
      return url ? [{ title: text.slice(0, 120) || "(message)", url, key: `imessage:${m.rowid}`, snippet: text, site: m.chatName, by: m.from, age: ago(Date.parse(m.at)) }] : [];
    });
  } catch (e) {
    if (e instanceof Error && e.message.startsWith("cannot read Messages")) throw new HarnessError("unavailable", "cannot search iMessage from here: the program running this search has no Full Disk Access, which macOS requires to read Messages; search from omp's web_search, or give this program Full Disk Access in System Settings > Privacy & Security, then try again");
    throw e;
  }
}

type GhItem = { title: string; url: string; body?: string; updatedAt?: string; repository?: { nameWithOwner?: string }; author?: { login?: string } };

// One search of the owner's own account.
async function signedInSearch(kit: SiteKit, type: SignedIn, q: string, limit: number): Promise<SearchResult[]> {
  // Gmail through gws, not the browser: Google ended the session copied
  // from Safari into Harness Browser on first use (11-30, 01:24Z).
  if (type === "gmail") {
    const [{ decodeEntities }, profile, listed] = await Promise.all([
      import("./google.ts"),
      gws("Gmail", ["gmail", "users", "getProfile"], { userId: "me" }) as Promise<{ emailAddress?: string }>,
      gws("Gmail", ["gmail", "users", "threads", "list"], { userId: "me", q, maxResults: limit }) as Promise<{ threads?: { id: string }[] }>,
    ]);
    const threads = await Promise.all((listed.threads ?? []).map((t) => gws("Gmail", ["gmail", "users", "threads", "get"], { userId: "me", id: t.id, format: "metadata", metadataHeaders: ["Subject", "From"] }) as Promise<GmailThreadMeta>));
    const box = encodeURIComponent(profile.emailAddress ?? "0");
    return threads.flatMap((t) => {
      const last = t.messages?.at(-1);
      if (!last) return [];
      const header = (name: string) => t.messages?.[0]?.payload?.headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? "";
      const from = (last.payload?.headers?.find((h) => h.name.toLowerCase() === "from")?.value ?? "").replace(/\s*<[^>]*>$/, "").replace(/^"|"$/g, "");
      const at = Number(last.internalDate);
      return [{ title: header("Subject") || "(no subject)", url: `https://mail.google.com/mail/u/${box}/#all/${t.id}`, snippet: decodeEntities(last.snippet ?? ""), site: "Gmail", by: from, ...(at > 0 ? { age: ago(at) } : {}) }];
    });
  }
  if (type === "drive") {
    // Drive's full-text search needs every word: one term a word.
    const terms = q.split(/\s+/).filter(Boolean).map((w) => `fullText contains '${w.replace(/[\\']/g, "\\$&")}'`);
    const found = (await gws("Google Drive", ["drive", "files", "list"], { q: [...terms, "trashed = false"].join(" and "), pageSize: limit, fields: "files(id,name,mimeType,webViewLink,modifiedTime,owners(displayName))" })) as { files?: DriveFile[] };
    return (found.files ?? []).map((f) => {
      const kind = DRIVE_KINDS[f.mimeType] ?? "Google Drive";
      const owner = f.owners?.[0]?.displayName;
      const at = Date.parse(f.modifiedTime ?? "");
      return { title: f.name || "(untitled)", url: f.webViewLink ?? `https://drive.google.com/open?id=${f.id}`, snippet: `${kind} file${owner ? ` owned by ${owner}` : ""}`, site: kind, ...(owner ? { by: owner } : {}), ...(Number.isFinite(at) ? { age: ago(at) } : {}) };
    });
  }
  if (type === "calendar") {
    // The year behind and the year ahead, one result a recurring event:
    // the occurrence nearest now.
    const now = Date.now();
    const found = (await gws("Google Calendar", ["calendar", "events", "list"], { calendarId: "primary", q, singleEvents: true, orderBy: "startTime", timeMin: new Date(now - YEAR_MS).toISOString(), timeMax: new Date(now + YEAR_MS).toISOString(), maxResults: CALENDAR_PAGE })) as { items?: CalendarEvent[] };
    const nearest = new Map<string, CalendarEvent>();
    for (const e of found.items ?? []) {
      const key = e.recurringEventId ?? e.id;
      const kept = nearest.get(key);
      if (!kept || Math.abs(eventAt(e.start) - now) < Math.abs(eventAt(kept.start) - now)) nearest.set(key, e);
    }
    return [...nearest.values()]
      .sort((a, b) => Math.abs(eventAt(a.start) - now) - Math.abs(eventAt(b.start) - now))
      .slice(0, limit)
      .map((e) => {
        const at = eventAt(e.start);
        const when = Number.isFinite(at) ? new Date(at).toLocaleString("en-US", e.start?.dateTime ? { dateStyle: "medium", timeStyle: "short" } : { dateStyle: "medium", timeZone: "UTC" }) : "";
        const about = [when, e.location, e.description?.replace(/\s+/g, " ").trim().slice(0, 300)].filter(Boolean).join(" · ");
        const by = e.organizer?.displayName ?? e.organizer?.email;
        return { title: e.summary || "(no title)", url: e.htmlLink ?? "https://calendar.google.com/", key: `calendar:${e.recurringEventId ?? e.id}`, snippet: about, site: "Google Calendar", ...(by ? { by } : {}), ...(when ? { age: when } : {}) };
      });
  }
  if (type === "notion") {
    const { notion } = await import("./notion.ts");
    const site = notion(kit);
    const results: SearchResult[] = [];
    for (const account of await site.listAccounts()) {
      if (results.length >= limit) break;
      const found = await (await site.getClient(account.userId)).search(q, { limit: limit - results.length });
      for (const p of found.results) {
        const at = Date.parse(p.lastEditedTime);
        results.push({ title: p.title || "(untitled)", url: p.url, snippet: p.snippet ?? p.path ?? "", site: p.space || "Notion", ...(Number.isFinite(at) ? { age: ago(at) } : {}) });
      }
    }
    return results;
  }
  if (type === "imessage") return texts(q, limit);
  if (type === "slack") {
    const { slack } = await import("./slack.ts");
    const found = await (await slack(kit).getClient()).search(q, { count: limit });
    return found.matches.flatMap((m) => (m.permalink ? [{ title: m.text.replace(/\s+/g, " ").slice(0, 120) || "(message)", url: m.permalink, snippet: m.text, site: m.channelName ? `#${m.channelName}` : "Slack", ...(m.username ? { by: m.username } : {}), age: ago(Number(m.ts) * 1000) }] : []));
  }
  if (type === "x") {
    const { x } = await import("./x.ts");
    const found = await x(kit).searchBookmarks(q, { count: limit });
    return found.tweets.map((t) => {
      const text = t.text.replace(/\s+/g, " ").trim();
      const at = Date.parse(t.createdAt);
      return { title: text.slice(0, 120) || "(post)", url: t.url, snippet: text, site: `@${t.author.handle}`, by: t.author.name, ...(Number.isFinite(at) ? { age: ago(at) } : {}) };
    });
  }
  const gh = Bun.which("gh", { PATH: process.env.PATH ?? "" }) ?? "/opt/homebrew/bin/gh";
  // The words go after --, one argument each, as typed in gh: a word
  // starting with - stays a word (gh took --web as its flag and opened the
  // owner's browser), and repo:owner/name stays a qualifier, not a phrase.
  const run = Bun.spawn([gh, "search", "issues", "--include-prs", "--limit", String(limit), "--json", "title,url,body,updatedAt,repository,author", "--", ...q.split(/\s+/).filter(Boolean)], { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
  if (code !== 0) throw new HarnessError("unavailable", `gh search failed: ${err.trim() || `exit ${code}`}`);
  return (JSON.parse(out) as GhItem[]).map((i) => ({ title: i.title, url: i.url, snippet: (i.body ?? "").replace(/\s+/g, " ").slice(0, 300), site: i.repository?.nameWithOwner ?? "github.com", ...(i.author?.login ? { by: i.author.login } : {}), ...(Number.isFinite(Date.parse(i.updatedAt ?? "")) ? { age: ago(Date.parse(i.updatedAt ?? "")) } : {}) }));
}

const limitedUntil = (e: unknown) => (e instanceof HarnessError && e.code === "rate_limited" && e.detail && typeof e.detail === "object" && "resetAt" in e.detail ? Number(e.detail.resetAt) : undefined);
const clock = (at: number) => new Date(at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

// No engine could start the search within MAX_WAIT_MS: when the soonest one
// may, and what to do meanwhile. Safari not loading results pages at all
// is named apart from a long line.
function busyError(busy: SearchBusy[]): HarnessError {
  const resetAt = Math.min(...busy.map((b) => b.at));
  const s = Math.max(1, Math.ceil((resetAt - Date.now()) / 1000));
  const stalled = busy.find((b) => b.stalled !== undefined)?.stalled;
  const why = stalled === undefined
    ? `Google and Bing each load one results page every ${SEARCH_GAP_MS / 1000} s for every agent on this Mac, and their lines are full until ${clock(resetAt)}`
    : `Safari has loaded no results page since ${clock(stalled)} (it is overloaded or stuck)`;
  return new HarnessError("rate_limited", `web search is busy: ${why}. Search again in ${s} s; meanwhile read addresses you already know with read, or search inside a site with its own search page (browser guide reference research).`, { detail: { host: "web search", resetAt } });
}

type Stored = { engine: string; results: SearchResult[]; at: number };

// The results the store kept for query, no older than maxAge ms. The store
// is a help, never a gate: when it fails the search goes on without it.
async function searched(kit: SiteKit, query: string, maxAge: number): Promise<Stored | undefined> {
  const r = await kit.invoke("pages", { do: "searched", query, maxAge }).catch(() => undefined);
  return r && typeof r === "object" && "results" in r && Array.isArray(r.results) && "at" in r && typeof r.at === "number" && "engine" in r && typeof r.engine === "string" ? { engine: r.engine, results: r.results, at: r.at } : undefined;
}

// Pages agents already read that have every word of query, best first.
async function readBefore(kit: SiteKit, query: string, limit = 3): Promise<PageHit[]> {
  const r = await kit.invoke("pages", { do: "find", query, limit }).catch(() => undefined);
  return r && typeof r === "object" && "pages" in r && Array.isArray(r.pages) ? r.pages : [];
}

// How long ago, as engines print it ("3 days ago").
function ago(at: number): string {
  const s = Math.max(0, (Date.now() - at) / 1000);
  const steps: [number, string][] = [[31_536_000, "year"], [2_592_000, "month"], [604_800, "week"], [86_400, "day"], [3600, "hour"], [60, "minute"]];
  for (const [size, unit] of steps) if (s >= size) return `${Math.floor(s / size)} ${unit}${Math.floor(s / size) === 1 ? "" : "s"} ago`;
  return "just now";
}

export function webSearch(kit: SiteKit) {
  const google = googleSearch(kit);
  const bing = bingSearch(kit);

  // The first engine (Bing; Google for a site: search) unless the other's
  // load starts first, it cannot answer, or it finds nothing; Google drops
  // out while it shows or rests after its human check. Results, the
  // engine, and what to tell the agent; when neither engine starts it
  // within MAX_WAIT_MS of the ask, a rate_limited error that says when to
  // search again.
  async function engines(query: string): Promise<{ engine: "google" | "bing"; results: SearchResult[]; notes: string[] }> {
    const notes: string[] = [];
    const busy: SearchBusy[] = [];
    const order = SITE_QUERY.test(query) || isComplexBooleanQuery(query) ? (["google", "bing"] as const) : (["bing", "google"] as const);
    const open = { google: true, bing: true };
    const name = { google: "Google", bing: "Bing" };
    let offTopic: { engine: "google" | "bing"; results: SearchResult[] } | undefined;
    const deadline = Date.now() + MAX_WAIT_MS;
    for (let step = NEAR_MS; ; step *= 2) {
      for (const engine of order) {
        if (!open[engine]) continue;
        try {
          const { results } = await (engine === "google" ? google : bing).search(query, { maxWait: Math.max(0, Math.min(step, deadline - Date.now())) });
          if (results.length) {
            if (engine === "bing" && open.google && !resultsOverlapQuery(query, results)) {
              offTopic = { engine, results };
              notes.push("Bing returned off-topic results; trying Google.");
              open.bing = false;
              continue;
            }
            return { engine, results, notes: engine !== order[0] && open[order[0]] ? [...notes, `${name[order[0]]} was busy with other searches, so ${name[engine]} answered.`] : notes };
          }
          notes.push(`${name[engine]} returned no readable results.`);
          open[engine] = false;
        } catch (e) {
          if (e instanceof SearchBusy) {
            busy.push(e);
            continue;
          }
          const until = limitedUntil(e);
          if (engine === "bing") notes.push(`Bing could not answer (${message(e)}).`);
          else if (until !== undefined) notes.push(`Google is resting after its human check until ${clock(until)}.`);
          else if (e instanceof HumanCheck) notes.push(`Google asked for its human check; searches skip Google until ${clock(Date.now() + GOOGLE_REST_MS)}.`);
          else throw e;
          open[engine] = false;
        }
      }
      if (!open.google && !open.bing) {
        if (offTopic) return { ...offTopic, notes };
        if (notes.every((n) => n.endsWith("returned no readable results."))) return { engine: order[0], results: [], notes };
        throw new HarnessError("unavailable", `no search engine answered: ${notes.join(" ")}`);
      }
      if (step >= MAX_WAIT_MS) {
        if (offTopic) return { ...offTopic, notes };
        throw busyError(busy);
      }
    }
  }

  return {
    // type: library answers from the pages agents already read, no browser;
    // news, images or videos read Bing's page for that kind, never the store
    // (it keeps web results) and never Google (its pages for these are not
    // read yet).
    async search(query: string, opts: { limit?: number; type?: SearchType } = {}): Promise<WebSearch> {
      const q = query.trim();
      if (!q) throw new Error("search needs a query");
      const limit = opts.limit ?? 10;
      const type = opts.type ?? "web";
      if (type === "library") {
        const pages = await readBefore(kit, q, limit);
        return { engine: "library", results: pages.map((p) => ({ title: p.title || p.url, url: p.url, snippet: p.excerpt, age: ago(p.readAt) })), notes: [], read: [] };
      }
      if (isSignedIn(type)) return { engine: type, results: await signedInSearch(kit, type, q, limit), notes: [], read: [], signedIn: true };
      if (type !== "web") {
        const busy: SearchBusy[] = [];
        const deadline = Date.now() + MAX_WAIT_MS;
        for (let step = NEAR_MS; ; step *= 2) {
          try {
            const { results } = await bing.vertical(q, type, { limit, maxWait: Math.max(0, Math.min(step, deadline - Date.now())) });
            return { engine: "bing", results, notes: [], read: [] };
          } catch (e) {
            if (!(e instanceof SearchBusy)) throw e;
            busy.push(e);
          }
          if (step >= MAX_WAIT_MS) throw busyError(busy);
        }
      }
      const [repeat, local] = await Promise.all([searched(kit, q, REPEAT_MS), readBefore(kit, q)]);
      if (repeat) return { engine: "stored", results: repeat.results.slice(0, limit), notes: [`The same search ran at ${clock(repeat.at)} (${repeat.engine}); these are its results.`], read: local };
      try {
        const found = await engines(q);
        await kit.invoke("pages", { do: "save_search", query: q, engine: found.engine, results: found.results }).catch(() => undefined);
        return { ...found, results: found.results.slice(0, limit), read: local };
      } catch (e) {
        const stored = await searched(kit, q, 30 * 86_400_000);
        if (stored) return { engine: "stored", results: stored.results.slice(0, limit), notes: [`No engine answered (${message(e)}); these are the results the same search got on ${new Date(stored.at).toISOString().slice(0, 10)}.`], read: local };
        if (local.length) return { engine: "stored", results: [], notes: [`No engine answered (${message(e)}); below are pages agents already read that match.`], read: local };
        throw e;
      }
    },
  };
}
