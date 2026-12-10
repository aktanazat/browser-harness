// The pages agents' tabs load, so browsing_history can tell the user's visits from theirs: Safari's History.db records both alike.

import { appendFileSync, chmodSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { dataFile } from "./phone.ts";
import { redactUrl } from "./redact.ts";

// A load: when Safari began loading until it reported the address (ms since
// 1970), and the addresses it went through, as addressKey gives them.
export type Load = { from: number; to: number; urls: string[] };

// Every load is kept: one dropped would make an agent's visit read as the user's.
let file: string | undefined;

// The file the daemon on port keeps them in, beside its tabs (main.ts).
export function loadsFile(port: number | string): string {
  return dataFile(`loads-${port}.jsonl`);
}

// An address as a load and a visit both give it: parsed, so https://Example.com is https://example.com/ as Safari writes it.
export function addressKey(url: string): string {
  const u = URL.parse(url);
  if (u) u.hash = "";
  return redactUrl(u?.href ?? url);
}

// Keeps the loads an earlier daemon noted in path, private to the user, and notes new ones there.
export function openLoads(path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  try { chmodSync(path, 0o600); } catch (e) {
    if (!(e instanceof Error && "code" in e && e.code === "ENOENT")) throw e;
  }
  file = path;
}

// Notes a load the extension saw in an owned tab.
export function noteLoad(load: { from: number; to: number; urls: (string | undefined)[] }): void {
  if (!file) return;
  const urls = [...new Set(load.urls.filter((url): url is string => !!url).map(addressKey))];
  if (urls.length === 0) return;
  // The page has loaded by now: a file the daemon cannot write (its folder deleted, the disk full) must not fail the call, as the.
  try {
    appendFileSync(file, `${JSON.stringify({ from: load.from, to: load.to, urls })}\n`, { mode: 0o600 });
  } catch (err) {
    console.error("[browser-harness] load not noted:", err instanceof Error ? err.message : err);
  }
}

// The loads noted in path that ended at since (ms) or later; none when no
// daemon has noted one. A line the daemon was still writing is skipped.
export function readLoads(path: string, since: number): Load[] {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if (e instanceof Error && "code" in e && e.code === "ENOENT") return [];
    throw e;
  }
  return text.split("\n").flatMap((line) => {
    try {
      const load = JSON.parse(line) as Load;
      return load.to >= since ? [load] : [];
    } catch {
      return [];
    }
  });
}
