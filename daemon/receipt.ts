// Action receipts: what a click, a key, or an option did to the page. content.js watches the page for a moment after each such.

import { redactUrl } from "./redact.ts";

export type NetEntry = { method: string; url: string; status?: number; error?: string };

// An element whose states (stateOf's words in content.js) the action
// changed, named as a snapshot names it: button "Menu".
export type StateChange = { who: string; before: string[]; after: string[] };

export type RawReceipt = {
  added: number;
  removed: number;
  // elements whose attributes or text changed in place
  changed: number;
  // the new address, when the page moved without loading another
  url: string | null;
  // where the focus went, when it moved: an element, or "page"
  focus: string | null;
  states: StateChange[];
  // a dialog that opened: one the page drew, or alert, confirm, or prompt
  dialog: string | null;
  // the page's lines new since the action began, the first 20; a page whose
  // content.js predates them sends none
  said?: string[];
  // the address the requests are judged against
  page: string;
  // null when the page keeps no request log (a tab no agent works in)
  requests: NetEntry[] | null;
  pending: NetEntry[] | null;
  errors: string[];
  // the requests that failed and the errors the page threw in the RECENT_MS (content.js) before the action.
  earlier?: { requests: NetEntry[]; errors: string[] };
  unchangedToggle?: { kind: "checkbox" | "switch" | "radio"; who: string; state: "checked" | "unchecked" | "mixed" };
};

export type Effect = {
  added?: number;
  removed?: number;
  changed?: number;
  url?: string;
  focus?: string;
  states?: string[];
  dialog?: string;
  // what the page said: the lines the action brought up, when they are few
  said?: string[];
  net?: string[];
};

// A page with nothing the action started still out is watched 450 ms (since 11-09), and a page may react later than that with.
export const NO_EFFECT = "the page did not react while watched: look again (snapshot, or wait with quiet) before repeating it, since a slow page may still react; then the control may need a real click (real_input) or a different target (a child or parent)";
// An action that reacts at once settles within 800 ms (RECEIPT_SPAN in content.js).
export const STILL_LOADING = "the page is still waiting, 3 s on, on a request this started (pending): wait with quiet, or with text you expect, before reading; a sleep only guesses";

// A click that did nothing, or changed only an element or two in place (a pressed button's own look), comes with what failed.
const SLIGHT_MAX = 2;
const RECENT_LINES_MAX = 5;
// With no word of what came before (a page script older than earlier),
// the note claims nothing about it.
const slightly = (changed: number, recent: boolean, known: boolean) => `only ${changed} element${changed === 1 ? "" : "s"} changed in place, with no request, new text, focus, or state change: if you expected more, the page likely ignored this${recent ? "; recent lists what failed on the page in the 2 minutes before, which may be why" : known ? "; nothing failed or threw on the page in the 2 minutes before" : ""}`;

// The earlier failures a receipt lists: the requests to the page's own site
// that failed, as net lines, then the errors the page threw.
function recentLines(raw: RawReceipt): string[] {
  if (!raw.earlier) return [];
  const lines = [...netLines(raw.earlier.requests, [], raw.page).filter((l) => l.startsWith("failed: ")), ...raw.earlier.errors.map((e) => `page error: ${redactUrl(e)}`)];
  return lines.length > RECENT_LINES_MAX ? [...lines.slice(0, RECENT_LINES_MAX), `and ${lines.length - RECENT_LINES_MAX} more`] : lines;
}

// A page that refused what an action started because Safari did not have it in front, or because no real click started it.
const REFUSED = /document is not focused|NotAllowedError|not allowed by the user agent or the platform in the current context/i;
const NEEDS_FRONT = "the page refused because Safari was not in front or the click was not real: for a passkey or Touch ID request, take the site's password way in instead (Try another way, Use a password) and fill it with passwords (another press behind his windows fails it again, and the site counts each try; hand off only if no other way in exists); for anything else (the clipboard, playback), activate, then real_input";

const SITE_REFUSAL = /too many (attempts|requests|tries)|maximum (number of )?attempts|try again later|unusual (activity|traffic)|suspicious activity|automated (queries|requests|traffic)|are you a robot|temporarily (blocked|locked|restricted)|rate limit|something went wrong|error processing/i;
const CHECK_FIRST = "the error does not show whether the action took effect; check the current page or transaction state without repeating the action";
const BACK_OFF = "the site limited this request (HTTP 429); honor its Retry-After or stated wait, and check what happened without repeating the action";
// An effect quotes the lines an action brought up when they are this few
// (a message); more are a new section, which added counts.
const SAID_SHOWN = 3;

// The page's errors as an action's answer carries them, their secret parameters cut as addresses' are (redact.ts), and the next.
export function pageErrorsOf(errors: string[]): { pageErrors?: string[]; next?: string } {
  if (!errors.length) return {};
  return { pageErrors: errors.map(redactUrl), next: errors.some((e) => REFUSED.test(e)) ? NEEDS_FRONT : CHECK_FIRST };
}

// content.js carries site, keepRequest, and urlMatch with these bodies, between its "tested with daemon/receipt.test.ts" markers.

// The site a host belongs to: its last two labels, or three under a two-letter country code whose second label is short.
export function site(host: string): string {
  if (/^[\d.]+$/.test(host) || host.includes(":")) return host;
  const labels = host.split(".");
  const n = labels.length > 2 && labels[labels.length - 1].length === 2 && labels[labels.length - 2].length <= 3 ? 3 : 2;
  return labels.slice(-n).join(".");
}

// Path segments analytics, logging, and ad scripts report to. A page sends
// them on every click, so they say nothing about this one.
const BEACON = /^(collect|analytics|log|beacon|track|pixel)(\.\w+)?$/i;

// Whether a request belongs in a receipt: one to the page's own site, less its beacons.
export function keepRequest(entry: { method: string; url: string }, page: string): boolean {
  const to = URL.parse(entry.url);
  const from = URL.parse(page);
  if (!to || !from || site(to.hostname) !== site(from.hostname)) return false;
  if (entry.method !== "GET" && entry.method !== "POST") return true;
  return !to.pathname.split("/").some((segment) => BEACON.test(segment));
}

// A wait's url: /regex/ with its flags, or else a part of the address, or parts split by "|", any one of which will do, as a.
export function urlMatch(href: string, pattern: string): boolean {
  const re = /^\/(.+)\/([dgimsuvy]*)$/.exec(pattern);
  return re ? new RegExp(re[1], re[2]).test(href) : pattern.split("|").some((part) => part !== "" && href.includes(part));
}

// How many request lines a receipt lists; the rest are counted.
const NET_LINES_MAX = 10;

// The requests a receipt reports: failed ones first ("failed: POST /api/cart 500"), then the rest, then those still out.
export function netLines(requests: NetEntry[], pending: NetEntry[], page: string): string[] {
  const host = URL.parse(page)?.host;
  const where = (e: NetEntry) => {
    const u = new URL(e.url);
    return redactUrl(u.host === host ? u.pathname : `${u.host}${u.pathname}`);
  };
  const done = requests.filter((e) => keepRequest(e, page));
  const failed = done.filter((e) => e.error !== undefined || (e.status ?? 0) >= 400);
  const lines = [
    ...failed.map((e) => `failed: ${e.method} ${where(e)} ${e.error ?? e.status}`),
    ...done.filter((e) => !failed.includes(e)).map((e) => `${e.method} ${where(e)} ${e.status}`),
    ...pending.filter((e) => keepRequest(e, page)).map((e) => `pending: ${e.method} ${where(e)}`),
  ];
  return lines.length > NET_LINES_MAX ? [...lines.slice(0, NET_LINES_MAX), `and ${lines.length - NET_LINES_MAX} more`] : lines;
}

// A state word's key, so a value's old and new pair up: value="1" and
// value="2" are both value, "3 options" is options, and a flag is itself.
const stateKey = (s: string) => (/^\w+=/.test(s) ? s.slice(0, s.indexOf("=")) : / options$/.test(s) ? "options" : s);

// One line per element whose states changed: what it is now, what it no longer is, and a value's old and new.
export function stateLines(changes: StateChange[]): string[] {
  const byKey = (words: string[]) => new Map(words.filter((s) => s !== "focused").map((s) => [stateKey(s), s]));
  return changes.flatMap(({ who, before, after }) => {
    const was = byKey(before);
    const now = byKey(after);
    const parts: string[] = [];
    for (const [key, s] of now) {
      const old = was.get(key);
      if (old === undefined) parts.push(`now ${s}`);
      else if (old !== s) parts.push(`${old} -> ${s}`);
    }
    for (const [key, s] of was) if (!now.has(key)) parts.push(`no longer ${s}`);
    return parts.length ? [`${who}: ${parts.join(", ")}`] : [];
  });
}

// The effect a raw receipt shows, or "none" with the next thing to try.
export function effectOf(raw: RawReceipt): { effect: Effect | "none"; next?: string; pageErrors?: string[]; recent?: string[] } {
  const states = stateLines(raw.states).map(redactUrl);
  const said = (raw.said ?? []).map(redactUrl);
  const pending = raw.requests === null ? [] : (raw.pending ?? []).filter((e) => keepRequest(e, raw.page));
  const net = raw.requests === null ? [] : netLines(raw.requests, raw.pending ?? [], raw.page);
  const effect: Effect = {
    ...(raw.added > 0 ? { added: raw.added } : {}),
    ...(raw.removed > 0 ? { removed: raw.removed } : {}),
    ...(raw.changed > 0 ? { changed: raw.changed } : {}),
    ...(raw.url !== null ? { url: raw.url } : {}),
    ...(raw.focus !== null ? { focus: redactUrl(raw.focus) } : {}),
    ...(states.length ? { states } : {}),
    ...(raw.dialog !== null ? { dialog: redactUrl(raw.dialog) } : {}),
    ...(said.length && said.length <= SAID_SHOWN ? { said } : {}),
    ...(net.length ? { net } : {}),
  };
  const errors = pageErrorsOf(raw.errors);
  // judged on the raw receipt: lines past what said quotes are a section
  // the action showed, and a tab with no request log cannot say none went
  const changes = Object.keys(effect).length;
  const slight = changes === 1 && raw.changed > 0 && raw.changed <= SLIGHT_MAX && !raw.said?.length && raw.requests !== null;
  const toggleStuck = raw.unchangedToggle && raw.url === null && raw.dialog === null && !states.length && !net.length && !raw.errors.length && !pending.length && !said.length
    ? raw.unchangedToggle : undefined;
  const recent = !changes || slight || toggleStuck ? recentLines(raw) : [];
  const listed = recent.length ? { recent } : {};
  let limited = false, failed = false;
  for (const request of raw.requests ?? []) {
    if (!(request.error || (request.status ?? 0) >= 400) || !keepRequest(request, raw.page)) continue;
    failed = true;
    if (request.status === 429) {
      limited = true;
      break;
    }
  }
  const toggleHint = toggleStuck
    ? `${redactUrl(toggleStuck.who)}'s ${toggleStuck.kind} state stayed ${toggleStuck.state} (unchanged): try clicking its label or inner input, or scroll any enclosing terms/modal container to the bottom first${recent.length ? "; recent lists what failed on the page in the 2 minutes before, which may be why" : ""}`
    : undefined;
  const next = limited ? BACK_OFF : errors.next ?? (failed || said.some((line) => SITE_REFUSAL.test(line)) ? CHECK_FIRST
    : pending.length ? STILL_LOADING : toggleHint ?? (!changes ? NO_EFFECT : slight ? slightly(raw.changed, recent.length > 0, raw.earlier !== undefined) : undefined));
  return { effect: changes ? effect : "none", ...errors, ...listed, ...(next === undefined ? {} : { next }) };
}

// An action's answer with the page's raw receipt turned into its effect.
export function withEffect(result: unknown): unknown {
  if (!result || typeof result !== "object" || !("receipt" in result)) return result;
  // content.js's answer: the receipt withReceipt built beside the action's own keys
  const { receipt, ...rest } = result as { receipt: RawReceipt } & Record<string, unknown>;
  const led = ["navigated", "newTab", "downloaded", "downloading"].some((key) => key in rest);
  return led ? rest : { ...rest, ...effectOf(receipt) };
}

// Whether a wait names something on the page to wait for; one with only ms
// waits for the page to settle, ms at most.
export function waitsOnPage(a: { selector?: unknown; text?: unknown; any?: unknown; gone?: unknown; url?: unknown; quiet?: unknown; changed?: unknown; ready?: unknown; visible?: unknown }): boolean {
  return a.quiet === true || a.changed === true || a.ready === true || [a.selector, a.text, a.any, a.gone, a.url, a.visible].some((v) => v !== undefined);
}

export const WAIT_NEEDS = "wait needs ms, selector, text, any, gone, url, quiet, or changed";
