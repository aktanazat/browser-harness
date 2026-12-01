// WebKit scans all LocalStorage before opening a site with no cookies.
// The caller can read both Safari's history and its website data.

import { readdirSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync, type Dirent } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getDomain } from "tldts";
import { safariStorageHosts, type SafariStorageHosts } from "./safari-history.ts";
import { loadsFile, readLoads } from "./loads.ts";
import { DAEMONS } from "./front.ts";

const DATA = [
  join(homedir(), "Library/Containers/com.apple.Safari/Data/Library/WebKit/WebsiteData/Default"),
  join(homedir(), "Library/WebKit/at.aktan.browser-harness.webkit/WebsiteData/Default"),
];
const STAMP = join(homedir(), ".local/share/browser-harness/storage-sweep");
const WEEK_MS = 7 * 86_400_000;
// An origin used this recently may still have a page open, whose files
// WebKit holds, or be a site he signed in to in an agent's tab (a
// handoff), whose loads count as the agent's. The loads the daemon keeps
// (loads.ts) reach back twice this, so a weekly sweep sees every origin
// left this long.
const IDLE_MS = WEEK_MS;

// The host of an origin folder's top origin. WebKit writes a ClientOrigin
// as the top origin, then the client origin, each a protocol and a host as
// a 32-bit length and an 8-bit flag (1 for Latin-1, 0 for UTF-16), then an
// optional port.
export function topHost(file: Buffer): string | undefined {
  let at = 0;
  const text = () => {
    const length = file.readUInt32LE(at);
    const latin1 = file[at + 4] === 1;
    at += 5;
    const end = at + (latin1 ? length : length * 2);
    if (end > file.length) throw new RangeError("origin file cut short");
    const s = file.toString(latin1 ? "latin1" : "utf16le", at, end);
    at = end;
    return s;
  };
  try {
    text();
    return text().toLowerCase() || undefined;
  } catch {
    return undefined;
  }
}

const siteOf = (host: string) => getDomain(host, { allowPrivateDomains: true }) ?? host.toLowerCase().replace(/\.+$/, "");

export type SweepResult = { removed: number; kept: number };

export function sweepAgentStorage(opts: { dryRun?: boolean; now?: number; data?: string; hosts?: SafariStorageHosts } = {}): SweepResult {
  const now = opts.now ?? Date.now();
  const stores = opts.data === undefined ? DATA : [opts.data];
  const safari = opts.hosts ?? safariStorageHosts();
  const sites = new Set([...safari.user].map(siteOf));
  const result: SweepResult = { removed: 0, kept: 0 };
  for (const data of stores) {
    const agent = opts.hosts || data !== DATA[1] ? safari.agent : new Map<string, number>();
    if (!opts.hosts && data === DATA[1]) {
      for (const load of readLoads(loadsFile(DAEMONS.webkit.http), 0)) {
        for (const url of load.urls) {
          const host = URL.parse(url)?.hostname;
          if (host) agent.set(host, Math.min(agent.get(host) ?? Infinity, load.from));
        }
      }
    }
    let buckets: Dirent[];
    try { buckets = readdirSync(data, { withFileTypes: true }); } catch { continue; }
    for (const entry of buckets) {
      if (!entry.isDirectory()) continue;
      const bucket = join(data, entry.name);
      let folders: Dirent[];
      try { folders = readdirSync(bucket, { withFileTypes: true }); } catch { continue; }
      for (const folder of folders) {
        const dir = join(bucket, folder.name);
        try {
          const storage = join(dir, "LocalStorage");
          const only = folder.isDirectory() && readdirSync(dir).sort().join() === "LocalStorage,origin";
          const host = only ? topHost(readFileSync(join(dir, "origin"))) : undefined;
          const firstAgentLoad = host === undefined ? undefined : agent.get(host);
          const born = firstAgentLoad === undefined ? 0 : statSync(dir).birthtimeMs;
          if (host === undefined || firstAgentLoad === undefined || !born || born < firstAgentLoad || sites.has(siteOf(host))) {
            result.kept++;
            continue;
          }
          const written = Math.max(statSync(join(dir, "origin")).mtimeMs, statSync(storage).mtimeMs, ...readdirSync(storage).map(f => statSync(join(storage, f)).mtimeMs));
          if (now - written < IDLE_MS) {
            result.kept++;
            continue;
          }
          if (!opts.dryRun) rmSync(dir, { recursive: true, force: true });
          result.removed++;
        } catch {
          // An origin WebKit changed while it was inspected stays.
          result.kept++;
        }
      }
      if (!opts.dryRun) {
        try { rmdirSync(bucket); } catch {
          // WebKit may have added a new origin since the listing.
        }
      }
    }
  }
  return result;
}

// The sweep, once a week at most, for a session starting (omp/index.ts).
export function weeklySweep(now = Date.now()): SweepResult | undefined {
  let last = 0;
  try {
    last = statSync(STAMP).mtimeMs;
  } catch {
    // never swept
  }
  if (now - last < WEEK_MS) return undefined;
  const result = sweepAgentStorage({ now });
  writeFileSync(STAMP, JSON.stringify({ at: new Date(now).toISOString(), ...result }) + "\n");
  return result;
}
