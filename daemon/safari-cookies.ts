// The user's Safari cookies for Harness Browser (webkit/), his order of
// 11-30: "copy my safari cookies". Safari keeps them in Cookies.binarycookies
// in its container, which only a process with Full Disk Access may read: the
// caller (terminal, MCP server) reads them, never the launchd daemon, and
// hands them to the daemon, which sets them in Harness Browser's own store.
// The receiving browser serializes and acknowledges changes before publishing
// a checkpoint. Callers check its watermark without reading the digests.

import { createHash } from "node:crypto";
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, statSync, unlinkSync, type BigIntStats } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { replacePrivateText, withAsyncFileLock } from "./flock.ts";
import { WEBKIT } from "./front.ts";

const SAFARI_COOKIES = join(homedir(), "Library", "Containers", "com.apple.Safari", "Data", "Library", "Cookies", "Cookies.binarycookies");
const STATE = join(homedir(), ".local", "share", "browser-harness", "webkit", "cookie-sync");
const portFile = (port: string | number) => join(STATE, `port-${port}`);
const storeFile = (identity: string) => join(STATE, `${identity}.json`);
const identityPattern = /^[a-f0-9]{64}$/;
const stampPattern = /^\d+:\d+:\d+:-?\d+:-?\d+$/;
const stampOf = (s: BigIntStats) => `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
const timeOf = (stamp: string) => BigInt(stamp.slice(stamp.lastIndexOf(":") + 1));
// binarycookies times are seconds since 2001-01-01 UTC.
const APPLE_EPOCH_S = Date.UTC(2001, 0, 1) / 1000;

export type SafariCookie = {
  name: string; value: string; domain: string; path: string; secure: boolean; httpOnly: boolean;
  sameSite?: "strict" | "lax" | "none"; expirationDate?: number;
};

// SameSite in a record's flags, as CFNetwork writes them (11-30: a file it
// wrote with one cookie of each): 0x18 Strict, 0x08 Lax, 0x10 none given,
// neither bit None. A cookie that loses Strict or Lax would go with
// cross-site requests Safari keeps it from.
const SAME_SITE = { 0x18: "strict", 0x08: "lax", 0x00: "none" } as const;

// Cookies.binarycookies: "cook", a big-endian page count and page sizes,
// then pages of little-endian cookie records, each with its flags (1
// secure, 4 HttpOnly, SAME_SITE), offsets to its domain, name, path and
// value strings, and its expiry time.
export function parseBinaryCookies(file: Buffer): SafariCookie[] {
  if (file.length < 8 || file.toString("latin1", 0, 4) !== "cook") throw new Error("not a Safari cookie file");
  const pages = file.readUInt32BE(4);
  if (pages > Math.floor((file.length - 8) / 4)) throw new Error("incomplete Safari cookie index");
  const out: SafariCookie[] = [];
  let at = 8 + pages * 4;
  for (let p = 0; p < pages; p++) {
    const size = file.readUInt32BE(8 + p * 4);
    if (size < 8 || size > file.length - at) throw new Error("incomplete Safari cookie page");
    const page = file.subarray(at, at + size);
    at += size;
    const count = page.readUInt32LE(4);
    if (count > Math.floor((size - 8) / 4)) throw new Error("incomplete Safari cookie records");
    for (let i = 0; i < count; i++) {
      const start = page.readUInt32LE(8 + i * 4);
      if (start < 8 + count * 4 || start + 4 > size) throw new Error("invalid Safari cookie record offset");
      const length = page.readUInt32LE(start);
      if (length < 48 || length > size - start) throw new Error("incomplete Safari cookie record");
      const record = page.subarray(start, start + length);
      const text = (offset: number) => {
        const from = record.readUInt32LE(offset);
        const end = record.indexOf(0, from);
        if (from < 48 || end < from) throw new Error("incomplete Safari cookie text");
        return record.toString("utf8", from, end);
      };
      const flags = record.readUInt32LE(8);
      const appleExpiry = record.readDoubleLE(40);
      const expires = appleExpiry + APPLE_EPOCH_S;
      if (!Number.isFinite(expires)) throw new Error("invalid Safari cookie expiry");
      out.push({
        domain: text(16), name: text(20), path: text(24), value: text(28),
        secure: (flags & 1) !== 0, httpOnly: (flags & 4) !== 0,
        ...((flags & 0x18) in SAME_SITE ? { sameSite: SAME_SITE[(flags & 0x18) as keyof typeof SAME_SITE] } : {}),
        ...(appleExpiry !== 0 ? { expirationDate: Math.round(expires) } : {}),
      });
    }
  }
  return out;
}

// restored: the import set this Safari value again after the browser lost
// it, which it does once.
type Entry = { domain: string; name: string; path: string; source: string; stored?: string; restored?: true };
type Intent = Entry & { signature: string };
type Checkpoint = { stamp: string; entries: Record<string, Entry>; pending?: Intent[] };
type ImportResult = { imported: number; unresolved?: number; unchanged?: true };
type Receipt = { set: { position: number; digest?: string; preservePrevious?: boolean }[]; removed: number[] };
type Update = { cookie: SafariCookie; previous?: string; signature?: string; requiresCurrent?: true };
export type CookiePreparation = { position: number; signature: string; requiresCurrent?: boolean };
// held: of the cookies it acknowledged storing, the positions it still
// holds unchanged.
type Destination = {
  identity: () => Promise<string>;
  held: (stored: Entry[]) => Promise<number[]>;
  prepare: (set: Update[]) => Promise<CookiePreparation[]>;
  recover: (pending: Intent[]) => Promise<{ position: number; digest: string }[]>;
  apply: (set: Update[], remove: Entry[]) => Promise<Receipt>;
};

const keyOf = (c: Pick<SafariCookie, "domain" | "name" | "path">) => JSON.stringify([c.domain.toLowerCase(), c.name, c.path]);
const digestOf = (c: SafariCookie) => createHash("sha256").update(JSON.stringify([c.value, c.expirationDate, c.secure, c.httpOnly, c.sameSite])).digest("hex");
const missing = (e: unknown) => e instanceof Error && "code" in e && e.code === "ENOENT";

function currentStamp(): string | undefined {
  try { return stampOf(statSync(SAFARI_COOKIES, { bigint: true })); }
  catch (error) {
    if (!missing(error) && !(error instanceof Error && "code" in error && (error.code === "EACCES" || error.code === "EPERM"))) throw error;
  }
}

function statusFile(path: string): string | undefined {
  try { return readFileSync(path, "utf8"); }
  catch (error) {
    if (!missing(error)) throw error;
  }
}

function watermark(path: string, stamp: string): boolean {
  let fd: number;
  try { fd = openSync(path, "r"); }
  catch (error) {
    if (missing(error)) return false;
    throw error;
  }
  try {
    const expected = Buffer.from(`${stamp}\n`);
    const head = Buffer.allocUnsafe(expected.length);
    return readSync(fd, head, 0, head.length, 0) === head.length && head.equals(expected);
  } finally { closeSync(fd); }
}

export function forgetCookieStore(port: number): void {
  try { unlinkSync(portFile(port)); }
  catch (error) {
    if (!missing(error)) throw error;
  }
}

export function cookieStoreAt(port: number, identity: string): void {
  if (!identityPattern.test(identity)) throw new Error("Harness Browser did not identify its cookie store");
  if (statusFile(portFile(port)) === identity) return;
  mkdirSync(STATE, { recursive: true, mode: 0o700 });
  replacePrivateText(portFile(port), identity);
}

export async function syncSafariCookies(base?: string): Promise<ImportResult> {
  const { daemonHttp, onDaemon, rpc } = await import("./rpc.ts");
  base ??= daemonHttp();
  const target = new URL(base);
  if (target.protocol !== "http:" || !target.port || !["127.0.0.1", "localhost", "[::1]"].includes(target.hostname)) throw new Error("Safari cookies can only synchronize to the local browser daemon");
  const port = portFile(target.port);
  const unchanged = (stamp: string): boolean => {
    const identity = statusFile(port);
    return !!identity && identityPattern.test(identity) && watermark(storeFile(identity), stamp);
  };
  const sourceStamp = () => stampOf(statSync(SAFARI_COOKIES, { bigint: true }));
  if (unchanged(sourceStamp())) return { imported: 0, unchanged: true };
  mkdirSync(STATE, { recursive: true, mode: 0o700 });
  // This lock covers source reads and transport, not applying the import:
  // the receiver still serializes changes to the shared browser store.
  return withAsyncFileLock(`${port}.source.lock`, async () => {
    let stamp: string;
    let snapshot: Buffer;
    for (let attempt = 0; ; attempt++) {
      stamp = sourceStamp();
      if (unchanged(stamp)) return { imported: 0, unchanged: true };
      const fd = openSync(SAFARI_COOKIES, "r");
      try {
        if (stampOf(fstatSync(fd, { bigint: true })) === stamp) {
          snapshot = readFileSync(fd);
          if (sourceStamp() === stamp) break;
        }
      } finally { closeSync(fd); }
      if (attempt > 0) throw new Error("Safari's cookies changed during the read");
    }
    const cookies = parseBinaryCookies(snapshot);
    const result = await onDaemon(base, () => rpc("cookies_import", { cookies, stamp }, false, false, { retry: false }));
    if (!result || typeof result !== "object" || !("imported" in result) || typeof result.imported !== "number") throw new Error("Harness Browser did not acknowledge the cookie import");
    return { imported: result.imported, ...("unresolved" in result && typeof result.unresolved === "number" ? { unresolved: result.unresolved } : {}),
      ...("unchanged" in result && result.unchanged === true ? { unchanged: true } : {}) };
  });
}

const lockOf = (namespace: string) => join(STATE, `${createHash("sha256").update(namespace).digest("hex")}.lock`);

// A store's checkpoint without its watermark: the next import looks at the
// store again even though Safari's cookies did not change. The bridge asks
// for it as it starts (webkit/bridge.ts).
export async function recheckSafariCookies(namespace: string, store: string): Promise<void> {
  if (!identityPattern.test(store)) throw new Error("Harness Browser did not identify its cookie store");
  // A store never imported into has no watermark to drop.
  if (!existsSync(storeFile(store))) return;
  await withAsyncFileLock(lockOf(namespace), async () => {
    const raw = statusFile(storeFile(store));
    const boundary = raw?.indexOf("\n") ?? -1;
    if (raw !== undefined && boundary > 0) replacePrivateText(storeFile(store), raw.slice(boundary));
  });
}

export async function receiveSafariCookies(namespace: string, stamp: string, cookies: SafariCookie[], destination: Destination): Promise<ImportResult & { store: string }> {
  if (!stampPattern.test(stamp)) throw new Error("Safari's cookie snapshot did not identify its source");
  mkdirSync(STATE, { recursive: true, mode: 0o700 });
  return withAsyncFileLock(lockOf(namespace), async () => {
    const store = await destination.identity();
    if (!identityPattern.test(store)) throw new Error("Harness Browser did not identify its cookie store");
    const path = storeFile(store);
    if (watermark(path, stamp)) return { store, imported: 0, unchanged: true };
    const raw = statusFile(path);
    const checkpoint = raw === undefined ? undefined : JSON.parse(raw.slice(raw.indexOf("\n") + 1)) as Checkpoint;
    const current = currentStamp();
    if (current !== undefined ? current !== stamp : checkpoint && stamp !== checkpoint.stamp && timeOf(stamp) <= timeOf(checkpoint.stamp)) {
      throw new Error("an older Safari cookie snapshot was not applied");
    }
    const entries: Record<string, Entry> = checkpoint?.entries ?? {};
    if (checkpoint?.pending?.length) {
      for (const { position, digest } of await destination.recover(checkpoint.pending)) {
        const intent = checkpoint.pending[position];
        if (!intent || !identityPattern.test(digest)) continue;
        const { domain, name, path, source, restored } = intent;
        entries[keyOf(intent)] = { domain, name, path, source, stored: digest, ...(restored ? { restored } : {}) };
      }
    }
    // A cookie it stored that the browser no longer holds goes again, once
    // per Safari value: on 11-30 Google's session left Harness Browser, and a
    // checkpoint that skipped every unchanged cookie never put it back. Lost
    // again, it was the site's doing (a sign-out, a cookie it clears on every
    // visit), and the import lets it go. One a site replaced stays the
    // site's (prepare).
    const stored = Object.entries(entries).filter(([, entry]) => entry.stored !== undefined);
    const kept = new Set(stored.length ? (await destination.held(stored.map(([, entry]) => entry))).map((position) => stored[position]?.[0]) : []);
    const active = new Map<string, SafariCookie>();
    const now = Date.now() / 1000;
    for (const cookie of cookies) if (cookie.expirationDate === undefined || cookie.expirationDate > now) active.set(keyOf(cookie), cookie);
    const set: Update[] = [];
    const keys: string[] = [];
    const digests: string[] = [];
    const restoring: boolean[] = [];
    for (const [key, cookie] of active) {
      const source = digestOf(cookie);
      const entry = entries[key];
      if (entry?.source === source && (entry.stored === undefined || kept.has(key))) continue;
      if (entry?.source === source && entry.restored) {
        const { domain, name, path } = entry;
        entries[key] = { domain, name, path, source };
        continue;
      }
      keys.push(key);
      digests.push(source);
      restoring.push(entry?.source === source);
      const previous = entry?.stored;
      set.push(previous === undefined ? { cookie } : { cookie, previous });
    }
    const remove: Entry[] = [];
    const removedKeys: string[] = [];
    for (const [key, entry] of Object.entries(entries)) {
      if (active.has(key)) continue;
      if (entry.stored === undefined) delete entries[key];
      else { removedKeys.push(key); remove.push(entry); }
    }
    const pending: Intent[] = [];
    const pendingAt: number[] = [];
    if (set.length) {
      for (const { position, signature, requiresCurrent } of await destination.prepare(set)) {
        const item = set[position];
        if (!item || !identityPattern.test(signature)) continue;
        const { domain, name, path } = item.cookie;
        item.signature = signature;
        if (requiresCurrent === true) item.requiresCurrent = true;
        pending.push({ domain, name, path, source: digests[position]!, signature, ...(restoring[position] ? { restored: true as const } : {}) });
        pendingAt.push(position);
      }
    }
    if (pending.length || remove.length) replacePrivateText(path, `\n${JSON.stringify({ stamp, entries, pending } satisfies Checkpoint)}`);
    const receipt = set.length || remove.length ? await destination.apply(set, remove) : { set: [], removed: [] };
    let imported = 0;
    let unresolved = set.length + remove.length;
    // A restored cookie's source is what the checkpoint held already, so a
    // row counts once by its position.
    const settled = new Set<number>();
    for (const { position, digest, preservePrevious } of receipt.set) {
      const key = keys[position];
      const item = set[position];
      if (key === undefined || item === undefined || settled.has(position) ||
          (digest !== undefined && (!item.signature || !identityPattern.test(digest)))) continue;
      settled.add(position);
      const { domain, name, path } = item.cookie;
      const stored = digest ?? (preservePrevious === true ? item.previous : undefined);
      entries[key] = { domain, name, path, source: digests[position]!, ...(stored === undefined ? {} : { stored }),
        ...(stored !== undefined && (preservePrevious ? entries[key]?.restored : restoring[position]) ? { restored: true as const } : {}) };
      if (digest !== undefined) imported++;
      unresolved--;
    }
    for (const position of receipt.removed) {
      const key = removedKeys[position];
      if (key === undefined || !Object.hasOwn(entries, key)) continue;
      delete entries[key];
      unresolved--;
    }
    const incomplete = pending.filter((_, i) => !settled.has(pendingAt[i]!));
    replacePrivateText(path, `${unresolved === 0 ? stamp : ""}\n${JSON.stringify({ stamp, entries, ...(incomplete.length ? { pending: incomplete } : {}) } satisfies Checkpoint)}`);
    return { store, imported, ...(unresolved ? { unresolved } : {}) };
  });
}

// Whether this process drives Harness Browser and can read Safari's
// cookies, so its calls may sync them first (rpc.ts).
export function canSyncSafariCookies(): boolean {
  return WEBKIT && existsSync(SAFARI_COOKIES);
}
