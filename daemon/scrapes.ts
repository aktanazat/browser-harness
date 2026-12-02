// A task's reads of each kind of page, for the offer of a faster way to the same data (tools.ts).
import { watchOwner } from "./owner.ts";

const OFFER_AT = 3;
// A tab read again this soon, at the same address and in the same document,
// is still one look at the page; a later read sees what changed since.
const SAME_LOOK_MS = 120_000;
const KEPT = 200;

type Kind = { reads: number; offered: boolean };
type Look = { page: bigint; document?: string; at: number };
const owners = new Map<number, Map<string, { kinds: Map<string, Kind>; looks: Map<number, Look> }>>();

// A page's kind: its origin and path, with each part of the path that names one item.
export function pageKind(url: string): string | undefined {
  const parsed = URL.parse(url);
  if (!parsed || (parsed.protocol !== "https:" && parsed.protocol !== "http:")) return undefined;
  return parsed.origin + parsed.pathname.split("/").map((part) => (/[^A-Za-z_.~-]/.test(part) || part.length > 40 ? "*" : part)).join("/");
}

function kept<K, V>(map: Map<K, V>, key: K, value: V): V {
  map.delete(key);
  map.set(key, value);
  if (map.size > KEPT) map.delete(map.keys().next().value as K);
  return value;
}

// Counts a model's read of the page at url in task, in tab (none for a map page).
export function scraped(owner: number, task: string, tab: number | undefined, url: string, document?: string): { kind: string } | undefined {
  const kind = pageKind(url);
  if (kind === undefined) return undefined;
  let tasks = owners.get(owner);
  if (!tasks) {
    owners.set(owner, (tasks = new Map()));
    watchOwner(owner, () => owners.delete(owner));
  }
  const reads = tasks.get(task) ?? kept(tasks, task, { kinds: new Map(), looks: new Map() });
  const page = BigInt(Bun.hash(url.replace(/#.*$/s, "")));
  const now = Date.now();
  if (tab !== undefined) {
    const last = reads.looks.get(tab);
    if (last && last.page === page && now - last.at < SAME_LOOK_MS
      && (last.document === undefined || document === undefined || last.document === document)) return undefined;
    kept(reads.looks, tab, { page, document, at: now });
  }
  const seen = reads.kinds.get(kind) ?? kept(reads.kinds, kind, { reads: 0, offered: false });
  if (++seen.reads < OFFER_AT || seen.offered) return undefined;
  seen.offered = true;
  return { kind };
}

export function deferred(owner: number, task: string, kind: string): void {
  const seen = owners.get(owner)?.get(task)?.kinds.get(kind);
  if (seen) seen.offered = false;
}
