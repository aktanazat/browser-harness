// What a task's agents read and met, for the task's later loads.

import { passesByItself, type Challenge } from "./challenge.ts";
import { paces } from "./checks.ts";
import { currentOwner, currentTask, watchOwner } from "./owner.ts";

// How long a task's read answers its later loads of the page, and a host's check is noted on loads of the host.
export const KEEP_MS = 10 * 60_000;
// The characters of the values kept, every task's together; the oldest go
// first past it.
const MAX_CHARS = 32_000_000;

type Kept = { owner: number; at: number; task?: string };
const reads = new Map<string, Kept & { value: unknown; chars: number }>();
// Every task's together, by host, naming no agent and no page.
const walls = new Map<string, { at: number; challenge: Challenge }>();
let chars = 0;
const watched = new Set<number>();

function owner(): number | undefined {
  const pid = currentOwner();
  if (pid === undefined || watched.has(pid)) return pid;
  watched.add(pid);
  watchOwner(pid, () => {
    watched.delete(pid);
    for (const [key, read] of reads) if (read.owner === pid) drop(key);
  });
  return pid;
}

function drop(key: string) {
  const read = reads.get(key);
  if (!read) return;
  reads.delete(key);
  chars -= read.chars;
}

// The key of what a task keeps: its process, its session, and parts. omp names a task [session, agent], and a helper's [its own.
function keyOf(pid: number, ...parts: string[]): string {
  const task = currentTask();
  let session = task ?? null;
  try {
    const named: unknown = task === undefined ? undefined : JSON.parse(task);
    if (Array.isArray(named) && typeof named[0] === "string") session = typeof named[2] === "string" ? named[2] : named[0];
  } catch {}
  return JSON.stringify([pid, session, ...parts]);
}

function ago(at: number): string {
  const s = Math.round((Date.now() - at) / 1000);
  return s < 120 ? `${s} s ago` : `${Math.round(s / 60)} min ago`;
}

// Which of the task's agents it was, as omp names a task [session, agent,
// …] (omp/index.ts), and how long ago.
function by(kept: Kept): { who: string; when: string } {
  const when = ago(kept.at);
  if (kept.task !== undefined && kept.task === currentTask()) return { who: "you", when };
  let agent: unknown;
  try {
    agent = kept.task === undefined ? undefined : (JSON.parse(kept.task) as unknown[])[1];
  } catch {}
  return { who: typeof agent === "string" ? agent : "another agent", when };
}

// A page as read (the read and its arguments) answered it at url, and whose read it was.
export function recall(read: string, url: string): { value: unknown; from: string } | undefined {
  const pid = owner();
  if (pid === undefined) return undefined;
  const key = keyOf(pid, read, url);
  const kept = reads.get(key);
  if (!kept) return undefined;
  if (Date.now() - kept.at > KEEP_MS) {
    drop(key);
    return undefined;
  }
  const { who, when } = by(kept);
  return { value: kept.value, from: `from ${who === "you" ? "your" : `${who}'s`} read ${when}` };
}

export function keep(read: string, url: string, value: unknown) {
  const pid = owner();
  if (pid === undefined) return;
  const size = JSON.stringify(value).length;
  if (size > MAX_CHARS) return;
  const key = keyOf(pid, read, url);
  drop(key);
  reads.set(key, { owner: pid, at: Date.now(), task: currentTask(), value, chars: size });
  chars += size;
  for (const old of reads.keys()) {
    if (chars <= MAX_CHARS) break;
    drop(old);
  }
}

// A check that turned this browser away, or stood in for a page and does not clear by itself, as any task's open, goto, or a
// search tab met it on url's host (tools.ts, search-tabs.ts); a page of the host that loads clean forgets it.
export function met(url: string, challenge: Challenge | null | undefined) {
  const host = URL.parse(url)?.hostname.replace(/^www\./, "");
  if (!host || challenge === undefined || challenge?.where === "box") return;
  if (challenge?.where === "block" && paces(url)) return;
  if (challenge === null) walls.delete(host);
  else if (!passesByItself(challenge)) walls.set(host, { at: Date.now(), challenge });
}

// What url's host showed some agent in the last KEEP_MS (met), as a note on a load of it: the page is loaded all the same.
export function remembered(url: string): string | undefined {
  const host = URL.parse(url)?.hostname.replace(/^www\./, "");
  const wall = host === undefined ? undefined : walls.get(host);
  if (host === undefined || !wall) return undefined;
  if (Date.now() - wall.at > KEEP_MS) {
    walls.delete(host);
    return undefined;
  }
  const { kind, where } = wall.challenge;
  return where === "block"
    ? `${host} blocked this browser (${kind}) ${ago(wall.at)}; if it still does, retry after a pause or from another page of the site`
    : `${host} showed this browser ${kind === "other" ? "a bot check" : `a ${kind} bot check`} ${ago(wall.at)}; if it stands, solve it in the tab with real_input (browser guide reference bot checks)`;
}
