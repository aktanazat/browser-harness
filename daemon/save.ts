
import { lstatSync, readFileSync, statSync } from "node:fs";
import { lstat, mkdir, open, readdir, rm, writeFile, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { HarnessError } from "./failures.ts";
import { replacePrivateText, tryLock, withLockedDirectory } from "./flock.ts";
import { withPageState } from "./page-state.ts";
import { redactSecretText, redacted } from "./redact.ts";

export const SAVED_DIR = join(homedir(), ".local/share/browser-harness/saved");
const HEAD_CHARS = 500;
// Saved reads hold page text, signed-in sites' too: the saved folder keeps
// a week of them.
const KEPT_MS = 7 * 24 * 60 * 60_000;
const KEPT_BYTES = 100 * 1024 ** 2;
const SWEEP_MS = 60 * 60_000;

export type SaveKind = "extract" | "snapshot" | "eval" | "fetch";

// A file at this path, or a new file in this folder, named for the page's
// host and the time.
export type Target = { path: string } | { dir: string };

// A saved read goes to a file, not into a model's context, so it is read
// far past the limit a reply keeps to. One message between the extension
// and the daemon carries it: an answer past MESSAGE_MAX (bridge.ts) fails
// its call, and a character can take 3 bytes. A file is searched line by
// line, so a saved snapshot's every link gives its address, never "=[15]"
// (content.js).
export const SAVED_CHARS = 2_000_000;
const LIMITS: Record<SaveKind, Record<string, number | boolean>> = {
  extract: { maxBytes: SAVED_CHARS },
  fetch: { maxBytes: SAVED_CHARS },
  snapshot: { maxNodes: 10_000, everyAddress: true },
  eval: {},
};

// The read's arguments with its limit raised, unless the caller set one.
export function withLimit(kind: SaveKind, args: Record<string, unknown>): Record<string, unknown> {
  const raised = { ...args };
  for (const [name, value] of Object.entries(LIMITS[kind])) raised[name] ??= value;
  return raised;
}

// save: true for the saved folder, or an absolute path: a relative one would
// be taken from the daemon's folder, not the caller's. map takes a folder,
// the other reads a file, or a new file in a folder that exists: eval
// --save <folder> failed EISDIR on 11-28.
export function targetOf(save: unknown, as: "file" | "folder"): Target {
  if (save === true) return { dir: SAVED_DIR };
  if (typeof save !== "string" || !isAbsolute(save)) throw new HarnessError("invalid_argument", `save must be true or an absolute ${as} path`);
  if (as === "file") return statSync(save, { throwIfNoEntry: false })?.isDirectory() ? { dir: save } : { path: save };
  if (/\.(?:md|json|txt|html|csv|tsv)$/i.test(basename(save)) && !statSync(save, { throwIfNoEntry: false })?.isDirectory()) {
    throw new HarnessError("invalid_argument", `map save needs a folder path; ${save} looks like a file and is not an existing directory`);
  }
  return { dir: save };
}

type File = { body: string | Uint8Array; ext: string };

function fileOf(kind: SaveKind, r: Record<string, unknown>): File {
  if (kind === "snapshot" && r.update !== undefined) return { body: JSON.stringify(r, null, 1), ext: "json" };
  if (kind === "snapshot" && typeof r.snapshot === "string") return { body: r.snapshot, ext: "txt" };
  if (kind === "extract" && typeof r.text === "string") return { body: r.text, ext: "txt" };
  if (kind === "fetch" && typeof r.text === "string") return { body: r.text, ext: extOf(r.type) };
  if (kind === "fetch" && typeof r.data === "string") return { body: Buffer.from(r.data, "base64"), ext: "bin" };
  if (kind === "eval") return typeof r.result === "string" ? { body: r.result, ext: "txt" } : { body: JSON.stringify(r.result ?? null, null, 1), ext: "json" };
  return { body: JSON.stringify(r, null, 1), ext: "json" };
}

// A fetched body's file type, from its content type.
function extOf(type: unknown): string {
  const t = typeof type === "string" ? type : "";
  if (/json/i.test(t)) return "json";
  if (/html/i.test(t)) return "html";
  return "txt";
}

function hostOf(url: string): string {
  return (URL.canParse(url) && new URL(url).hostname) || "page";
}

async function write(target: Target, url: string, file: File): Promise<string> {
  if ("path" in target) {
    await mkdir(dirname(target.path), { recursive: true });
    await writeFile(target.path, file.body, { mode: 0o600 });
    return target.path;
  }
  await mkdir(target.dir, { recursive: true });
  const stem = `${hostOf(url)}-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  // Reads of one site that finish in the same millisecond (map) each get a
  // file: "wx" refuses a name already taken, and the next number is tried.
  for (let n = 1; ; n++) {
    const path = join(target.dir, `${stem}${n === 1 ? "" : `-${n}`}.${file.ext}`);
    try {
      await writeFile(path, file.body, { flag: "wx", mode: 0o600 });
    } catch (e) {
      if (!(e instanceof Error && "code" in e && e.code === "EEXIST")) throw e;
      continue;
    }
    return path;
  }
}

async function savedSize(path: string): Promise<number> {
  const info = await lstat(path);
  if (!info.isDirectory()) return info.size;
  const sizes = await Promise.all((await readdir(path)).map(name => savedSize(join(path, name))));
  return sizes.reduce((total, size) => total + size, 0);
}

async function pruneSaved(): Promise<void> {
  const names = await readdir(SAVED_DIR).catch(() => []);
  const entries = (await Promise.all(names.map(async (name) => {
    const path = join(SAVED_DIR, name);
    try {
      return { path, at: (await lstat(path)).mtimeMs, bytes: await savedSize(path) };
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
      throw error;
    }
  }))).filter(entry => entry !== undefined).sort((a, b) => a.at - b.at);
  const before = Date.now() - KEPT_MS;
  let bytes = entries.reduce((total, entry) => total + entry.bytes, 0);
  for (const entry of entries) {
    if (entry.at >= before && bytes <= KEPT_BYTES) break;
    await rm(entry.path, { recursive: true, force: true });
    bytes -= entry.bytes;
  }
}

export async function startSavedCleanup(): Promise<() => Promise<void>> {
  let lease: FileHandle | undefined;
  let running: Promise<void> | undefined;
  const sweep = () => running ??= (async () => {
    if (!lease) {
      await mkdir(dirname(SAVED_DIR), { recursive: true, mode: 0o700 });
      const file = await open(join(dirname(SAVED_DIR), ".saved-retention.lock"), "a", 0o600);
      try {
        if (!await tryLock(file.fd)) return;
        lease = file;
      } finally {
        if (lease !== file) await file.close();
      }
    }
    await pruneSaved();
  })().catch((error: unknown) => {
    console.error(`[browser-harness] saved files could not be expired: ${error instanceof Error ? error.message : String(error)}`);
  }).finally(() => { running = undefined; });
  await sweep();
  const timer = setInterval(sweep, SWEEP_MS);
  timer.unref();
  return async () => {
    clearInterval(timer);
    await running;
    await lease?.close();
  };
}

// Text longer than a reply keeps, whole, in the saved folder, named for
// url's host: an answer (replyText in tools.ts, repl.ts) or a page's text
// cut at extract's limit (fit in tools.ts). Returns its path. Agents read
// these files, so secret-shaped values are cut as in a reply (redact.ts):
// on 11-06 two saved Slack searches put a key and a password in transcripts.
export function saveAnswer(text: string, url = ""): Promise<string> {
  return write({ dir: SAVED_DIR }, url, { body: redactSecretText(text), ext: "txt" });
}

// The read's result, written to target. An error the page answered with is
// no output: it comes back as it is, and nothing is written. A result cut
// short even at the raised limit says so, and a bot-check note stays. The
// answer says which page was read, as the read's own did: pageUrl gives the
// address of a read whose result carries none (eval), and names its file.
// It keeps the page's status, content type, and state (page-state.ts;
// partial, a read of part of the page): on 10-23 saved reads of three pages
// not found and of an API's rate limit answered like any other (K4).
export async function saveOutput(kind: SaveKind, result: unknown, target: Target, pageUrl: () => Promise<string>, partial = false): Promise<unknown> {
  if (!result || typeof result !== "object" || Array.isArray(result)) return result;
  const r = result as Record<string, unknown>;
  if (typeof r.error === "string") return r;
  const { pageState } = withPageState(kind, r, { partial }) as { pageState?: unknown };
  const { judgedText: _, ...kept } = r;
  const file = fileOf(kind, redacted(kept) as Record<string, unknown>);
  if (typeof file.body === "string") file.body = redactSecretText(file.body);
  const url = typeof r.url === "string" ? r.url : await pageUrl();
  const saved = await write(target, url, file);
  const text = typeof file.body === "string" ? file.body : "";
  return {
    saved,
    ...(url ? { url } : {}),
    ...(typeof r.status === "number" ? { status: r.status } : {}),
    ...(typeof r.type === "string" ? { type: r.type } : {}),
    bytes: typeof file.body === "string" ? Buffer.byteLength(file.body) : file.body.byteLength,
    head: text.slice(0, HEAD_CHARS),
    ...(r.truncated === true ? { truncated: true } : {}),
    ...(r.challenge ? { challenge: r.challenge } : {}),
    ...(pageState ? { pageState } : {}),
    ...(r.memoryReceipt ? { memoryReceipt: r.memoryReceipt } : {}),
    ...(typeof r.memoryWarning === "string" ? { memoryWarning: r.memoryWarning } : {}),
  };
}

// A folder's manifest: each page a map saved there, or failed to, by
// address; a later map's entry for an address takes the place of the
// earlier. One map writes it at a time. A file there that map did not
// write is the user's, and is left as it is.
export const MAP_INDEX = "index.manifest";
type IndexEntry = { url: string; finalUrl?: string; title?: string; ok: boolean; status?: number; ms: number; saved?: string; error?: string };
const INDEX_FIELDS: Record<keyof IndexEntry, true> = { url: true, finalUrl: true, title: true, ok: true, status: true, ms: true, saved: true, error: true };
export function writeIndex(dir: string, entries: IndexEntry[]): Promise<string> {
  const path = join(dir, MAP_INDEX);
  return withLockedDirectory(dir, () => {
    let text: string | undefined;
    try {
      if (!lstatSync(path).isFile()) throw new Error(`${path} is not a map's index, so it was left as it is`);
      text = readFileSync(path, "utf8");
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
    }
    const before = text === undefined ? [] : mapIndex(text);
    if (!before) throw new Error(`${path} is not a map's index, so it was left as it is`);
    const byUrl = new Map(before.map((entry) => [entry.url, entry]));
    for (const entry of entries) {
      byUrl.delete(entry.url);
      byUrl.set(entry.url, entry);
    }
    replacePrivateText(path, JSON.stringify([...byUrl.values()], null, 1));
    return path;
  });
}

// The entries of a manifest map wrote: never empty, and each with map's
// url, ok and ms and no field map does not write.
function mapIndex(text: string): IndexEntry[] | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  return Array.isArray(value) && value.length > 0 && value.every(isIndexEntry) ? value : undefined;
}

function isIndexEntry(value: unknown): value is IndexEntry {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  return typeof entry.url === "string" && typeof entry.ok === "boolean" && typeof entry.ms === "number" && Object.keys(entry).every((key) => Object.hasOwn(INDEX_FIELDS, key));
}
