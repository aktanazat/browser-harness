// An agent's web search: Bing through the browser first, Google when Bing's line is long or it cannot answer, and the local page.

import { HarnessError } from "../failures.ts";
import { MAX_WAIT_MS, SEARCH_GAP_MS } from "../pace.ts";
import { bingSearch, type Vertical } from "./bing-search.ts";
import { googleSearch, HumanCheck, SearchBusy, type SearchResult } from "./google-search.ts";
import type { SiteKit } from "./kit.ts";
import type { x as createBookmarkClient } from "./x.ts";
import { isComplexBooleanQuery, resultsOverlapQuery } from "./query-match.ts";

// One pacing turn on each preferred engine, then one queue entry on the
// engine that says it can start sooner.
const NEAR_MS = SEARCH_GAP_MS;
// Search operators Google answers and Bing does not.
const SITE_QUERY = /(?:^|\s)(?:site|inurl|intitle|filetype):/i;
// A query asked again this soon is answered from the store.
const REPEAT_MS = 10 * 60_000;
// A results page holds about this many; a larger limit reads the engine's next pages.
const PAGE_RESULTS = 10;

export type PageHit = { url: string; title: string; readAt: number; excerpt: string };
// signedIn: the results are the owner's own (SIGNED_IN), read only in the browser.
export type WebSearch = { engine: "google" | "bing" | "stored" | "library" | SignedIn; results: SearchResult[]; notes: string[]; read: PageHit[]; signedIn?: true };
// The owner's own accounts: Slack, Notion and his X bookmarks through his signed-in browser.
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
// Calendar answers at most this many events a page; pageToken reads the next.
const CALENDAR_PAGE = 2500;

// A Gmail page fans out into thread reads. Share the workers across
// requests so simultaneous searches cannot each launch a page of children.
const ACCOUNT_WORKERS = 5;
const accountQueue = new Set<() => void>();
let accountRunning = 0;

async function runAccountCommand(args: string[], deadline: AbortSignal, write = false): Promise<[string, string, number]> {
  let started = false;
  let acquired = false;
  try {
    deadline.throwIfAborted();
    if (accountRunning >= ACCOUNT_WORKERS) {
      const queued = Promise.withResolvers<void>();
      const start = () => {
        deadline.removeEventListener("abort", abort);
        accountRunning++;
        acquired = true;
        queued.resolve();
      };
      const abort = () => {
        accountQueue.delete(start);
        queued.reject(deadline.reason);
      };
      accountQueue.add(start);
      deadline.addEventListener("abort", abort, { once: true });
      await queued.promise;
    } else {
      accountRunning++;
      acquired = true;
    }
    deadline.throwIfAborted();
    const run = Bun.spawn(args, { stdout: "pipe", stderr: "pipe", detached: true });
    started = true;
    let stopped = false;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      try { process.kill(-run.pid, "SIGKILL"); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") run.kill("SIGKILL");
      }
    };
    deadline.addEventListener("abort", stop, { once: true });
    process.once("exit", stop);
    try {
      const result = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
      deadline.throwIfAborted();
      return result;
    } finally {
      deadline.removeEventListener("abort", stop);
      process.removeListener("exit", stop);
      if (run.exitCode === null && run.signalCode === null) stop();
      await run.exited;
    }
  } catch (error) {
    if (deadline.aborted && deadline.reason?.name === "TimeoutError") {
      throw new HarnessError("timeout", `${args[0].split("/").at(-1)} did not finish in time`, { effect: write && started ? "possibly_effected" : "none" });
    }
    throw error;
  } finally {
    if (acquired) {
      accountRunning--;
      const next = accountQueue.values().next().value;
      if (next) {
        accountQueue.delete(next);
        next();
      }
    }
  }
}

export function accountDeadline(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(MAX_WAIT_MS);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

// One read of his personal Google account through the gws wrapper in ~/.local/bin, which picks the account's own credentials.
export async function gws(what: string, command: string[], params: Record<string, unknown>, body?: unknown, signal?: AbortSignal): Promise<unknown> {
  const deadline = accountDeadline(signal);
  const bin = Bun.which("gws", { PATH: process.env.PATH ?? "" }) ?? `${process.env.HOME ?? ""}/.local/bin/gws`;
  const [out, err, code] = await runAccountCommand([bin, "--account", "personal", ...command, "--params", JSON.stringify(params), ...(body === undefined ? [] : ["--json", JSON.stringify(body)])], deadline, body !== undefined);
  if (code === 2) throw new HarnessError("unavailable", `not signed in to ${what} through gws; run gws-personal auth login in a terminal, then try again`);
  if (code !== 0) throw new HarnessError("unavailable", `${what} through gws failed: ${err.replace(/^Using keyring backend.*\n?/m, "").trim() || `exit ${code}`}`);
  return JSON.parse(out);
}

const eventAt = (t: CalendarTime | undefined) => Date.parse(t?.dateTime ?? t?.date ?? "");

// Texts live in Messages' database, which macOS lets only a program with Full Disk Access read.
async function texts(q: string, limit: number): Promise<SearchResult[]> {
  const { search, chatLinks } = await import("../imessage.ts");
  try {
    const found = search({ text: q, limit });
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
const bookmarkClients = new WeakMap<SiteKit, ReturnType<typeof createBookmarkClient>>();

// One search of the owner's own account.
async function signedInSearch(kit: SiteKit, type: SignedIn, q: string, limit: number, signal: AbortSignal): Promise<SearchResult[]> {
  // Gmail through gws, not the browser: Google ended the session copied
  // from Safari into Harness Browser on first use (11-30, 01:24Z).
  if (type === "gmail") {
    const [{ decodeEntities }, profile, listed] = await Promise.all([
      import("./google.ts"),
      gws("Gmail", ["gmail", "users", "getProfile"], { userId: "me" }, undefined, signal) as Promise<{ emailAddress?: string }>,
      gws("Gmail", ["gmail", "users", "threads", "list"], { userId: "me", q, maxResults: limit }, undefined, signal) as Promise<{ threads?: { id: string }[] }>,
    ]);
    const threads = await Promise.all((listed.threads ?? []).slice(0, limit).map((t) => gws("Gmail", ["gmail", "users", "threads", "get"], { userId: "me", id: t.id, format: "metadata", metadataHeaders: ["Subject", "From"] }, undefined, signal) as Promise<GmailThreadMeta>));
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
    const found = (await gws("Google Drive", ["drive", "files", "list"], { q: [...terms, "trashed = false"].join(" and "), pageSize: limit, fields: "files(id,name,mimeType,webViewLink,modifiedTime,owners(displayName))" }, undefined, signal)) as { files?: DriveFile[] };
    return (found.files ?? []).map((f) => {
      const kind = DRIVE_KINDS[f.mimeType] ?? "Google Drive";
      const owner = f.owners?.[0]?.displayName;
      const at = Date.parse(f.modifiedTime ?? "");
      return { title: f.name || "(untitled)", url: f.webViewLink ?? `https://drive.google.com/open?id=${f.id}`, snippet: `${kind} file${owner ? ` owned by ${owner}` : ""}`, site: kind, ...(owner ? { by: owner } : {}), ...(Number.isFinite(at) ? { age: ago(at) } : {}) };
    });
  }
  if (type === "calendar") {
    // Every event matching, past and future, page after page; one result a
    // recurring event: the occurrence nearest now.
    const now = Date.now();
    const items: CalendarEvent[] = [];
    for (let pageToken: string | undefined; ;) {
      const page = (await gws("Google Calendar", ["calendar", "events", "list"], { calendarId: "primary", q, singleEvents: true, orderBy: "startTime", maxResults: CALENDAR_PAGE, ...(pageToken ? { pageToken } : {}) }, undefined, signal)) as { items?: CalendarEvent[]; nextPageToken?: string };
      items.push(...(page.items ?? []));
      if (!page.nextPageToken) break;
      pageToken = page.nextPageToken;
    }
    const nearest = new Map<string, CalendarEvent>();
    for (const e of items) {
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
        const about = [when, e.location, e.description?.replace(/\s+/g, " ").trim()].filter(Boolean).join(" · ");
        const by = e.organizer?.displayName ?? e.organizer?.email;
        return { title: e.summary || "(no title)", url: e.htmlLink ?? "https://calendar.google.com/", key: `calendar:${e.recurringEventId ?? e.id}`, snippet: about, site: "Google Calendar", ...(by ? { by } : {}), ...(when ? { age: when } : {}) };
      });
  }
  if (type === "notion") {
    const { notionClients } = await import("./notion.ts");
    const results: SearchResult[] = [];
    for await (const account of notionClients(kit)) {
      const found = await account.search(q, { limit: limit - results.length });
      for (const p of found.results) {
        const at = Date.parse(p.lastEditedTime);
        results.push({ title: p.title || "(untitled)", url: p.url, snippet: p.snippet ?? p.path ?? "", site: p.space || "Notion", ...(Number.isFinite(at) ? { age: ago(at) } : {}) });
      }
      if (results.length >= limit) break;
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
    let client = bookmarkClients.get(kit);
    if (!client) {
      const { x } = await import("./x.ts");
      client = bookmarkClients.get(kit);
      if (!client) bookmarkClients.set(kit, client = x(kit));
    }
    const found = await client.searchBookmarks(q, { count: limit });
    return found.tweets.map((t) => {
      const text = t.text.replace(/\s+/g, " ").trim();
      const at = Date.parse(t.createdAt);
      return { title: text.slice(0, 120) || "(post)", url: t.url, snippet: text, site: `@${t.author.handle}`, by: t.author.name, ...(Number.isFinite(at) ? { age: ago(at) } : {}) };
    });
  }
  const gh = Bun.which("gh", { PATH: process.env.PATH ?? "" }) ?? "/opt/homebrew/bin/gh";
  // The words go after --, one argument each, as typed in gh.
  const [out, err, code] = await runAccountCommand([gh, "search", "issues", "--include-prs", "--limit", String(limit), "--json", "title,url,body,updatedAt,repository,author", "--", ...q.split(/\s+/).filter(Boolean)], signal);
  if (code !== 0) throw new HarnessError("unavailable", `gh search failed: ${err.trim() || `exit ${code}`}`);
  return (JSON.parse(out) as GhItem[]).map((i) => ({ title: i.title, url: i.url, snippet: (i.body ?? "").replace(/\s+/g, " "), site: i.repository?.nameWithOwner ?? "github.com", ...(i.author?.login ? { by: i.author.login } : {}), ...(Number.isFinite(Date.parse(i.updatedAt ?? "")) ? { age: ago(Date.parse(i.updatedAt ?? "")) } : {}) }));
}

const limitedUntil = (e: unknown) => (e instanceof HarnessError && e.code === "rate_limited" && e.detail && typeof e.detail === "object" && "resetAt" in e.detail ? Number(e.detail.resetAt) : undefined);
const clock = (at: number) => new Date(at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

// No engine could start the search within MAX_WAIT_MS: when the soonest one may, and what to do meanwhile.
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

// Pages agents already read that have every word of query, best first: every one unless limit is given.
async function readBefore(kit: SiteKit, query: string, limit?: number): Promise<PageHit[]> {
  const r = await kit.invoke("pages", { do: "find", query, ...(limit === undefined ? {} : { limit }) }).catch(() => undefined);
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

  // The first engine (Bing; Google for a site: search) unless the other's load starts first, it cannot answer, or it finds nothing.
  async function engines(query: string): Promise<{ engine: "google" | "bing"; results: SearchResult[]; notes: string[] }> {
    const notes: string[] = [];
    const busy = new Map<"bing" | "google", SearchBusy>();
    const open = { google: true, bing: true };
    const order = SITE_QUERY.test(query) || isComplexBooleanQuery(query) ? (["google", "bing"] as const) : (["bing", "google"] as const);
    const name = { google: "Google", bing: "Bing" };
    let offTopic: { engine: "google" | "bing"; results: SearchResult[] } | undefined;
    const deadline = Date.now() + MAX_WAIT_MS;
    const attempt = async (engine: "google" | "bing", maxWait: number) => {
      busy.delete(engine);
      if (!open[engine]) return;
      try {
        const { results } = await (engine === "google" ? google : bing).search(query, { maxWait });
        if (results.length) {
          if (engine === "bing" && open.google && !resultsOverlapQuery(query, results)) {
            offTopic = { engine, results };
            notes.push("Bing returned off-topic results; trying Google.");
            open.bing = false;
            return;
          }
          return { engine, results, notes: engine !== order[0] && busy.has(order[0]) ? [...notes, `${name[order[0]]} was busy with other searches, so ${name[engine]} answered.`] : notes };
        }
        notes.push(`${name[engine]} returned no readable results.`);
        open[engine] = false;
      } catch (e) {
        if (e instanceof SearchBusy) { busy.set(engine, e); return; }
        open[engine] = false;
        const until = engine === "google" ? limitedUntil(e) : undefined;
        if (until !== undefined) notes.push(`Google rate-limited searches until ${clock(until)}.`);
        else if (e instanceof HumanCheck) notes.push(`${e.message}; this search went on without ${name[engine]}.`);
        else notes.push(`${name[engine]} could not answer (${message(e)}).`);
      }
    };
    for (const engine of order) {
      const result = await attempt(engine, Math.max(0, Math.min(NEAR_MS, deadline - Date.now())));
      if (result) return result;
    }
    for (const [engine, estimate] of [...busy].sort((a, b) => a[1].at - b[1].at)) {
      const now = Date.now();
      if (now >= deadline || estimate.at > deadline) break;
      const result = await attempt(engine, deadline - now);
      if (result) return result;
    }
    if (offTopic) return { ...offTopic, notes };
    if (busy.size) throw busyError([...busy.values()]);
    if (notes.every((n) => n.endsWith("returned no readable results."))) return { engine: order[0], results: [], notes };
    throw new HarnessError("unavailable", `no search engine answered: ${notes.join(" ")}`);
  }

  // A limit past one results page reads the engine's next pages until it has limit, a page adds nothing new, or a page
  // cannot load; a short answer says which. Answers every result the pages loaded held. step: how far past a page the
  // next one starts.
  async function morePages(name: string, first: SearchResult[], limit: number, notes: string[], load: (start: number) => Promise<SearchResult[]>, step: (page: SearchResult[]) => number): Promise<SearchResult[]> {
    if (limit <= PAGE_RESULTS || first.length === 0 || first.length >= limit) return first;
    const results = [...first];
    const seen = new Set(first.map((r) => r.url));
    for (let start = step(first); results.length < limit; ) {
      let page: SearchResult[];
      try {
        page = await load(start);
      } catch (e) {
        notes.push(`${name} gave ${results.length} of the ${limit} results asked; its next page did not load (${message(e)}).`);
        break;
      }
      const fresh = page.filter((r) => !seen.has(r.url));
      if (fresh.length === 0) {
        notes.push(`${name} has no more results for this query: ${results.length} of the ${limit} asked.`);
        break;
      }
      for (const r of fresh) {
        seen.add(r.url);
        results.push(r);
      }
      start += step(page);
    }
    return results;
  }

  return {
    // type: library answers from the pages agents already read, no browser.
    async search(query: string, opts: { limit?: number; type?: SearchType } = {}): Promise<WebSearch> {
      const q = query.trim();
      if (!q) throw new Error("search needs a query");
      const limit = opts.limit ?? 10;
      const type = opts.type ?? "web";
      if (type === "library") {
        const pages = await readBefore(kit, q, limit);
        return { engine: "library", results: pages.map((p) => ({ title: p.title || p.url, url: p.url, snippet: p.excerpt, age: ago(p.readAt) })), notes: [], read: [] };
      }
      if (isSignedIn(type)) {
        const controller = new AbortController();
        try {
          return { engine: type, results: await signedInSearch(kit, type, q, limit, accountDeadline(controller.signal)), notes: [], read: [], signedIn: true };
        } finally {
          controller.abort();
        }
      }
      if (type !== "web") {
        try {
          const { results } = await bing.vertical(q, type, { limit, maxWait: MAX_WAIT_MS });
          const notes: string[] = [];
          const all = await morePages("Bing", results, limit, notes, async (start) => (await bing.vertical(q, type, { limit, start, maxWait: MAX_WAIT_MS })).results, (page) => page.length);
          return { engine: "bing", results: all.slice(0, limit), notes, read: [] };
        } catch (e) {
          if (!(e instanceof SearchBusy)) throw e;
          throw busyError([e]);
        }
      }
      const [repeat, local] = await Promise.all([searched(kit, q, REPEAT_MS), readBefore(kit, q)]);
      if (repeat && (limit <= PAGE_RESULTS || repeat.results.length >= limit)) return { engine: "stored", results: repeat.results.slice(0, limit), notes: [`The same search ran at ${clock(repeat.at)} (${repeat.engine}); these are its results.`], read: local };
      try {
        const found = await engines(q);
        const engine = found.engine === "google" ? google : bing;
        const results = await morePages(found.engine === "google" ? "Google" : "Bing", found.results, limit, found.notes, async (start) => (await engine.search(q, { start, maxWait: MAX_WAIT_MS })).results, () => PAGE_RESULTS);
        await kit.invoke("pages", { do: "save_search", query: q, engine: found.engine, results }).catch(() => undefined);
        return { ...found, results: results.slice(0, limit), read: local };
      } catch (e) {
        const stored = await searched(kit, q, 30 * 86_400_000);
        if (stored) return { engine: "stored", results: stored.results.slice(0, limit), notes: [`No engine answered (${message(e)}); these are the results the same search got on ${new Date(stored.at).toISOString().slice(0, 10)}.`], read: local };
        if (local.length) return { engine: "stored", results: [], notes: [`No engine answered (${message(e)}); below are pages agents already read that match.`], read: local };
        throw e;
      }
    },
  };
}
