// The user's Safari cookies for Harness Browser (webkit/), his order of
// 11-30: "copy my safari cookies". Safari keeps them in Cookies.binarycookies
// in its container, which only a process with Full Disk Access may read: the
// caller (terminal, MCP server) reads them, never the launchd daemon, and
// hands them to the daemon, which sets them in Harness Browser's own store.
// Each sync takes only the cookies whose value or expiry in Safari changed
// since the last one, so a cookie a site renewed in Harness Browser is left
// alone until Safari's copy changes again. Safari keeps a cookie's creation
// time when a site renews it, so what changed is told by a digest of each.

import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { rpc } from "./rpc.ts";
import { WEBKIT } from "./front.ts";

const SAFARI_COOKIES = join(homedir(), "Library", "Containers", "com.apple.Safari", "Data", "Library", "Cookies", "Cookies.binarycookies");
// The last sync: Safari's file's modification time then, and a digest of
// each cookie it read by domain, name and path. Private: the digests say
// which sites he is signed in to.
const SYNCED = join(homedir(), ".local", "share", "browser-harness", "webkit", "safari-cookies-synced.json");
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
  const sizes = Array.from({ length: pages }, (_, i) => file.readUInt32BE(8 + i * 4));
  const out: SafariCookie[] = [];
  let at = 8 + pages * 4;
  for (const size of sizes) {
    const page = file.subarray(at, at + size);
    at += size;
    const count = page.readUInt32LE(4);
    for (let i = 0; i < count; i++) {
      const start = page.readUInt32LE(8 + i * 4);
      const record = page.subarray(start, start + page.readUInt32LE(start));
      const text = (offset: number) => {
        const from = record.readUInt32LE(offset);
        const end = record.indexOf(0, from);
        return record.toString("utf8", from, end < 0 ? record.length : end);
      };
      const flags = record.readUInt32LE(8);
      const expires = record.readDoubleLE(40) + APPLE_EPOCH_S;
      out.push({
        domain: text(16), name: text(20), path: text(24), value: text(28),
        secure: (flags & 1) !== 0, httpOnly: (flags & 4) !== 0,
        ...((flags & 0x18) in SAME_SITE ? { sameSite: SAME_SITE[(flags & 0x18) as keyof typeof SAME_SITE] } : {}),
        ...(expires > APPLE_EPOCH_S ? { expirationDate: Math.round(expires) } : {}),
      });
    }
  }
  return out;
}

type Synced = { mtimeMs: number; seen: Record<string, string> };

function readSynced(): Synced | undefined {
  try {
    const v = JSON.parse(readFileSync(SYNCED, "utf8")) as unknown;
    if (v && typeof v === "object" && "mtimeMs" in v && typeof v.mtimeMs === "number" && "seen" in v && v.seen && typeof v.seen === "object") {
      return { mtimeMs: v.mtimeMs, seen: v.seen as Record<string, string> };
    }
  } catch {}
  return undefined;
}

const keyOf = (c: SafariCookie) => `${c.domain}\t${c.name}\t${c.path}`;
const digestOf = (c: SafariCookie) => createHash("sha256").update(`${c.value}\0${c.expirationDate ?? ""}\0${c.secure}\0${c.httpOnly}\0${c.sameSite ?? ""}`).digest("hex").slice(0, 16);

// Hands Harness Browser the Safari cookies that changed since the last
// sync, all of them the first time; nothing when Safari's file has not
// changed since. A cookie that has expired is left out.
export async function syncSafariCookies(): Promise<{ imported: number; unchanged?: true }> {
  const { mtimeMs } = statSync(SAFARI_COOKIES);
  const was = readSynced();
  if (was && was.mtimeMs === mtimeMs) return { imported: 0, unchanged: true };
  const fd = openSync(SAFARI_COOKIES, "r");
  let cookies: SafariCookie[];
  try {
    cookies = parseBinaryCookies(readFileSync(fd));
  } finally {
    closeSync(fd);
  }
  const now = Date.now() / 1000;
  const seen = Object.fromEntries(cookies.map((c) => [keyOf(c), digestOf(c)]));
  const changed = cookies.filter((c) => was?.seen[keyOf(c)] !== seen[keyOf(c)] && (c.expirationDate === undefined || c.expirationDate > now));
  if (changed.length > 0) await rpc("cookies_import", { cookies: changed });
  mkdirSync(dirname(SYNCED), { recursive: true });
  writeFileSync(SYNCED, JSON.stringify({ mtimeMs, seen }), { mode: 0o600 });
  return { imported: changed.length };
}

// Whether this process drives Harness Browser and can read Safari's
// cookies, so its calls may sync them first (rpc.ts).
export function canSyncSafariCookies(): boolean {
  return WEBKIT && existsSync(SAFARI_COOKIES);
}
