// File downloads, download batching, file-URL handling, and PDF capture/reading.

import { bridge, MESSAGE_MAX } from "./bridge.ts";
import { named, TEXT_MAX } from "./challenge.ts";
import { followTab } from "./continuity.ts";
import { watchDownloads } from "./downloads.ts";
import { HarnessError } from "./failures.ts";
import { WEBKIT } from "./front.ts";
import { beside } from "./guard.ts";
import { note } from "./journal.ts";
import { navigatedOf } from "./navigated.ts";
import { pageHost } from "./notes.ts";
import { currentOwner, currentTask, matchesTask } from "./owner.ts";
import { pdfText, renderPdf } from "./pdf.ts";
import { site } from "./receipt.ts";
import { redactUrl } from "./redact.ts";
import { unanswered } from "./unanswered.ts";
import type { TabInfo } from "./tools.ts";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, join } from "node:path";

export type FilePayload = { name: string; type: string; size: number; data: string; disposition?: string | null; url?: string };

export const DOWNLOADS = join(homedir(), "Downloads");

function decodedHtml(text: string): string {
  const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
  return text.replace(/&#(?:x([0-9a-f]+)|(\d+));/gi, (original, hex: string | undefined, decimal: string | undefined) => {
    const code = Number.parseInt(hex ?? decimal ?? "", hex ? 16 : 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : original;
  }).replace(/&(amp|lt|gt|quot|apos|nbsp);/gi, (_original, name: string) => entities[name.toLowerCase()]);
}

async function readableHtml(html: string) {
  let title = "", content = "", ignored = 0;
  await new HTMLRewriter()
    .on("script,style,noscript,svg,nav,footer,aside,[hidden],dialog:not([open])", { element(element) { ignored++; element.onEndTag(() => { ignored--; }); } })
    .on("title", { text(chunk) { title += chunk.text; } })
    .on("h1,h2,h3,h4,p,li,br,div,section,article,tr", { element() { if (!ignored) content += "\n"; } })
    .on("body", { text(chunk) { if (!ignored) content += chunk.text; } })
    .transform(new Response(html)).text();
  const visible = decodedHtml(content).replace(/[^\S\n]+/g, " ").replace(/ *\n */g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return { title: decodedHtml(title).trim(), content: visible };
}

async function scratchFile(prefix: string, name: string): Promise<string> {
  return join(await mkdtemp(join(tmpdir(), prefix)), name);
}

// A saved file's name: the one the link or server gave, else the last part of its address.
function nameOf(f: FilePayload, fallbackUrl: string): string {
  let plain = "", encoded = "";
  if (!f.name && f.disposition) {
    for (const [, parameter, quoted, token] of f.disposition.matchAll(/(?:^|;)\s*([^;=\s]+)\s*=\s*(?:"((?:\\.|[^"\\])*)"|([^;]*))/g)) {
      const value = quoted?.replace(/\\(["\\])/g, "$1") ?? token?.trim() ?? "";
      switch (parameter.toLowerCase()) {
        case "filename": plain ||= value; break;
        case "filename*": {
          const extended = /^utf-8'[^']*'(.*)$/i.exec(value);
          if (extended) {
            try { encoded ||= decodeURIComponent(extended[1]); } catch {}
          }
          break;
        }
      }
    }
  }
  let name = f.name || encoded || plain;
  if (!name) {
    try { name = decodeURIComponent(basename(new URL(f.url ?? fallbackUrl).pathname)); } catch { name = ""; }
  }
  name = name.replace(/[/\\:\0]/g, "_").replace(/^\.+/, "").trim() || "download";
  if (/^text\/html\b/i.test(f.type) && !/\.html?$/i.test(name)) return `${titleOf(f) || name}.html`;
  if (/^application\/pdf\b/i.test(f.type) && !/\.pdf$/i.test(name)) return `${name}.pdf`;
  return name;
}

// A page's <title> as a file name: its letters and digits, dashes between.
// The title sits in the page's head, well within its first 48 KB.
function titleOf(f: FilePayload): string {
  const head = Buffer.from(f.data.slice(0, 65536), "base64").toString("utf8");
  const title = /<title[^>]*>([^<]*)</i.exec(head)?.[1] ?? "";
  return title.replace(/&[#\w]+;/g, " ").replace(/[^\p{L}\p{N}]+/gu, "-").slice(0, 80).replace(/^-+|-+$/g, "");
}

async function writeUnique(dir: string, name: string, data: Buffer): Promise<string> {
  await mkdir(dir, { recursive: true });
  const ext = extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let i = 0; ; i++) {
    const path = join(dir, i === 0 ? name : `${stem} (${i})${ext}`);
    try {
      await writeFile(path, data, { flag: "wx" });
      return path;
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "EEXIST") throw error;
    }
  }
}

// Extensions that name a file, never a web page.
const FILE_EXTENSIONS: Record<string, true> = {
  png: true, jpg: true, jpeg: true, gif: true, webp: true, heic: true, heif: true, avif: true, tif: true, tiff: true, bmp: true, svg: true, ico: true,
  pdf: true, doc: true, docx: true, xls: true, xlsx: true, ppt: true, pptx: true, key: true, pages: true, numbers: true, odt: true, ods: true, odp: true, rtf: true, epub: true,
  csv: true, tsv: true, txt: true, json: true, xml: true, ics: true, vcf: true,
  zip: true, gz: true, tgz: true, tar: true, bz2: true, xz: true, "7z": true, rar: true, dmg: true, pkg: true, iso: true,
  mp3: true, m4a: true, wav: true, aac: true, flac: true, ogg: true, opus: true, mp4: true, m4v: true, mov: true, webm: true, mkv: true, avi: true,
  woff: true, woff2: true, ttf: true, otf: true, exe: true, msi: true, apk: true, ipa: true,
};

// The file asked for, by the extension out ends with, else the one the
// url's path ends with, when it is a file's (FILE_EXTENSIONS).
function askedExtension(out: string | undefined, url: string): string | undefined {
  let name = out !== undefined && extname(out) ? out : "";
  if (!name && url) {
    try { name = new URL(url).pathname; } catch { name = ""; }
  }
  const ext = extname(name).slice(1).toLowerCase();
  return Object.hasOwn(FILE_EXTENSIONS, ext) ? ext : undefined;
}

// A web page in place of a file asked for by its extension is refused.
async function saveFile(f: FilePayload, url: string, out: string | undefined, folder: string, prefix?: string) {
  // out may name a folder: the file goes in it under its own name. On
  // 11-05 and 11-14 a download into a folder failed EISDIR.
  const into = out !== undefined && (out.endsWith("/") || (await stat(out).catch(() => undefined))?.isDirectory()) ? out : undefined;
  const file = into === undefined ? out : undefined;
  const asked = askedExtension(file, url);
  if (asked !== undefined && /^text\/html\b/i.test(f.type)) {
    const went = f.url && f.url !== url ? ` (it went to ${f.url})` : "";
    if (await botCheck(f, url)) throw new Error(`${url || "the link"} answered a bot check${went}, not a .${asked} file; nothing was saved. Safari passes many checks by itself in a tab: open the site's front page, wait until it shows the site, solve the check if it stands (browser guide reference bot checks), then ask for the file again`);
    throw new Error(`${url || "the link"} answered a web page${went}, not a .${asked} file; nothing was saved. A sign-in page is the usual cause: download it with the tab of a page signed in to that site, or give out a name ending in .html to keep the page`);
  }
  const kind = file !== undefined && extname(file) ? extname(file).slice(1).toLowerCase() : asked;
  const data = Buffer.from(f.data, "base64");
  const wrongKind = kind !== undefined && !/json|^txt$/.test(kind) && /^(?:application|text)\/(?:[\w.+-]+\+)?json\b/i.test(f.type);
  if (wrongKind) {
    const name = file === undefined ? nameOf(f, url) : basename(file);
    const path = await writeUnique(file === undefined ? into ?? folder : dirname(file), `${prefix ?? ""}${name}.rejected.json`, data);
    return { ok: false as const, path, name: basename(path), size: f.size, type: f.type, warning: `the site answered JSON, not a .${kind} file; that is most often an error, and it reads: ${data.toString("utf8")}` };
  }
  let path: string;
  if (file === undefined) path = await writeUnique(into ?? folder, (prefix ?? "") + nameOf(f, url), data);
  else {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, data);
    path = file;
  }
  return { path, name: basename(path), size: f.size, type: f.type };
}

// Whether a web page a fetch answered is a bot check, judged as a tab's is
// (challenge.ts) from its title, its words, and its HTML as served.
async function botCheck(f: FilePayload, url: string): Promise<boolean> {
  const html = Buffer.from(f.data, "base64").toString("utf8");
  const page = await readableHtml(html);
  return named([{ url: f.url || url, title: page.title, text: page.content.length <= TEXT_MAX ? page.content : "", markers: [], answered: [], frames: [], source: html }]) !== undefined;
}

const isFile = (f: unknown): f is FilePayload => !!f && typeof f === "object" && "data" in f && typeof f.data === "string";

// A click that took the page elsewhere answers where it went, not a file.
async function fileAfterClick(res: unknown): Promise<FilePayload> {
  const to = navigatedOf(res);
  if (!to) throw new Error("the page answered no file");
  const f = (await bridge.request("fetchFile", [to.url], 120000)) as FilePayload;
  if (/^text\/html\b/i.test(f.type)) throw new Error(`the click went to the page ${to.url}, not a file; a download the site started itself is saved in ~/Downloads`);
  return f;
}

// The origin a signed-out fetch was answered from, when it answered a web
// page in place of the file its address or out names (askedExtension).
function signInOrigin(f: FilePayload, url: string, out: string | undefined): string | undefined {
  if (askedExtension(out, url) === undefined || !/^text\/html\b/i.test(f.type)) return undefined;
  return URL.parse(f.url || url)?.origin;
}

// What a failed download's status means for the next try.
const DOWNLOAD_HINTS: Record<string, string> = {
  "404": "nothing is at that address; take a file's address from its page (a ref's link) or the site's API rather than building it",
  "429": "the site turned away requests coming this fast; wait a few seconds, then fetch one file at a time",
};
function downloadHint(e: unknown): never {
  if (!(e instanceof Error)) throw e;
  const status = /^download failed: HTTP (\d+)$/.exec(e.message)?.[1];
  if (status !== undefined && Object.hasOwn(DOWNLOAD_HINTS, status)) throw new Error(`${e.message}: ${DOWNLOAD_HINTS[status]}`);
  throw e;
}

// A PDF whose pages are pictures (a scan) has no text layer, and its text read as blank lines and page breaks alone.
async function pdfRead(path: string, maxBytes: number | undefined, note?: string): Promise<Awaited<ReturnType<typeof pdfText>> & { note?: string }> {
  const read = await pdfText(path, maxBytes);
  if (read.truncated || read.text.trim() !== "") return note === undefined ? read : { note, ...read };
  const none = `its ${read.pages} pages have no text layer (they are pictures of pages, as a scan's are), so there is no text to read`;
  return { note: note === undefined ? none : `${note}; ${none}`, ...read, text: "" };
}

// An address Safari saves as a file shows no page.
// The largest file the extension's link carries as one base64 message (MESSAGE_MAX), with 64 KiB left for its address and type.
const FILE_READ_MAX = Math.floor((MESSAGE_MAX - 64 * 1024) / 4) * 3;
const TEXT_TYPE = /^(?:text\/|application\/(?:json|xml|javascript|x-ndjson|[\w.+-]+\+(?:json|xml))\b)/i;

export type DownloadsDeps = {
  str: (v: unknown, name: string) => string;
  absoluteOut: (out: unknown) => string | undefined;
  relay: (tabId: number, op: string, args?: unknown[], timeoutMs?: number) => Promise<unknown>;
  resolveTab: (tab: unknown) => Promise<number>;
  tabDetails: (tab: number) => Promise<TabInfo | undefined>;
  listTabs: () => Promise<TabInfo[]>;
  closeTab: (tab: number, why?: string) => Promise<unknown>;
  openSiteTab: (url: string, opts?: { background?: boolean; new?: boolean }) => Promise<{ id: number; url?: string; challenge?: unknown }>;
  hasHarnessTab: (tab: number) => boolean;
  harnessTabMatchesTask: (tab: number, owner: number, task: string | undefined) => boolean;
};

export function createDownloadsAndPdf(deps: DownloadsDeps) {
  const { str, absoluteOut, relay, resolveTab, tabDetails, listTabs, closeTab, openSiteTab, hasHarnessTab, harnessTabMatchesTask } = deps;

  // The calling agent's own tab on url's site, through which a file by url alone comes with the cookies that site's pages send.
  async function agentTabsOn(url: string): Promise<number[]> {
    const owner = currentOwner();
    const host = URL.parse(url)?.hostname;
    if (owner === undefined || !host) return [];
    const onSite = (t: TabInfo) => harnessTabMatchesTask(t.id, owner, currentTask()) && site(URL.parse(t.url ?? "")?.hostname ?? "") === site(host);
    return (await listTabs()).filter(onSite).map((t) => t.id);
  }
  const agentTabOn = async (url: string) => (await agentTabsOn(url))[0];

  // A PDF's page count and first non-empty line, whole: a sample of its text finds the line, and the whole text is read only when the line runs to the sample's end.
  async function firstLineOf(path: string): Promise<{ pages: number; firstLine?: string }> {
    const first = (text: string) => text.split("\n").map((l) => l.trim()).find((l) => l !== "");
    const sample = await pdfText(path, 2000);
    const line = first(sample.text);
    const cut = sample.truncated && (line === undefined || sample.text.trimEnd().endsWith(line));
    return cut ? { pages: sample.pages, firstLine: first((await pdfText(path)).text) } : { pages: sample.pages, firstLine: line };
  }

  // The extension's own fetch carries none of a site's cookies in Safari, so a site behind a bot check refuses it.
  async function fetchedOnSite(url: string, refused: unknown, skip?: number): Promise<{ via: number; file: FilePayload; note: string }> {
    const origin = URL.parse(url)?.origin;
    if (!(refused instanceof Error) || !/^download failed: HTTP 40[13]$/.test(refused.message) || !origin) throw await unanswered(refused, url);
    const fetchIn = async (tab: number) => {
      const f = await relay(tab, "fetchFile", [url, ""], 120000).catch(() => null);
      return isFile(f) ? f : undefined;
    };
    for (const tab of await agentTabsOn(url)) {
      const f = tab === skip ? undefined : await fetchIn(tab);
      if (f) return { via: tab, file: f, note: `the site refused the extension's own fetch, so the file came through your tab ${tab} on ${pageHost(url)}` };
    }
    const opened = await openSiteTab(`${origin}/`, { background: true, new: true });
    const f = await fetchIn(opened.id);
    if (!f) {
      await closeTab(opened.id, "as its site refused the file to it too");
      throw new Error(`${refused.message}, and the site refused it to a page of ${pageHost(url)} opened for it too${opened.challenge ? ", which showed a bot check" : ""}`);
    }
    return { via: opened.id, file: f, note: `the site refused the extension's own fetch, so the file came through your tab ${opened.id} on ${pageHost(url)}, opened for it; later files from that site come through it too` };
  }

  // The address a ref's link names, made whole against its page's.
  async function linkOf(tab: number, ref: string): Promise<string | undefined> {
    const fact = await relay(tab, "element", [ref, "attr", "href"]).catch(() => undefined);
    const href = fact && typeof fact === "object" && "value" in fact ? fact.value : undefined;
    if (typeof href !== "string" || href === "") return undefined;
    const absolute = URL.parse(href);
    if (absolute) return absolute.href;
    const page = (await tabDetails(tab).catch(() => undefined))?.url;
    return URL.parse(href, page)?.href;
  }

  // A file by url, fetched with the page's cookies.
  async function download(opts: { tab?: number; ref?: string; url?: string; out?: string; prefix?: string }, folder = DOWNLOADS): Promise<{ ok?: false; path: string; name: string; size: number; type: string; warning?: string; note?: string }> {
    const asked = absoluteOut(opts.out);
    const into = asked !== undefined && (asked.endsWith("/") || (await stat(asked).catch(() => undefined))?.isDirectory() === true);
    const out = into ? undefined : asked;
    const saveIn = asked !== undefined && into ? asked : folder;
    if (opts.tab === undefined && opts.url !== undefined) {
      const url = str(opts.url, "url");
      const mine = await agentTabOn(url);
      if (mine !== undefined) return download({ ...opts, tab: mine }, folder);
      const f = await (bridge.request("fetchFile", [url], 120000) as Promise<FilePayload>).catch((e: unknown) => fetchedOnSite(url, e));
      if ("via" in f) return { ...(await saveFile(f.file, url, out, saveIn, opts.prefix)), note: f.note };
      const signIn = signInOrigin(f, url, out);
      if (signIn === undefined) return saveFile(f, url, out, saveIn, opts.prefix);
      // The extension's own fetch carries no sign-in, and a tab opened on the site the sign-in page answered from carries Safari's.
      const opened = await openSiteTab(`${signIn}/`, { background: true });
      const saved = await download({ ...opts, tab: opened.id }, folder);
      return { ...saved, note: `the site answered with ${(await botCheck(f, url)) ? "a bot check" : "its sign-in page"}, so the file came through your tab ${opened.id} on ${pageHost(opened.url ?? signIn)}, opened for it; later files from that site come through it too` };
    }
    const tab = await resolveTab(opts.tab);
    if (opts.url !== undefined || opts.ref === undefined) {
      const url = opts.url === undefined ? (await tabDetails(tab))?.url ?? "" : str(opts.url, "url");
      // A page that navigates while it fetches answers where it went instead.
      const inPage = await relay(tab, "fetchFile", [url, ""], 120000).catch(() => null);
      const f = isFile(inPage) ? inPage : await (bridge.request("fetchFile", [url], 120000) as Promise<FilePayload>).catch((e: unknown) => fetchedOnSite(url, e, tab));
      if ("via" in f) return { ...(await saveFile(f.file, url, out, saveIn, opts.prefix)), note: f.note };
      return saveFile(f, url, out, saveIn, opts.prefix);
    }
    const ref = String(opts.ref);
    const armed = WEBKIT ? await bridge.request("download.arm", [tab, 30000]).catch(() => null) as { downloadId?: string } | null : null;
    let nativeUsed = false;
    // Safari's folder does not identify which tab started a download.
    const saved = hasHarnessTab(tab) ? await watchDownloads(folder) : null;
    const stop = setTimeout(() => { relay(tab, "downloadStop", [ref]).catch(() => {}); }, 10000);
    try {
      const f = await relay(tab, "download", [ref], 120000);
      return saveFile(isFile(f) ? f : await fileAfterClick(f), "", out, saveIn);
    } catch (e) {
      if (armed?.downloadId && e instanceof Error && /^(the click started no download the page could see|the click went to the page |the page answered no file$)/.test(e.message)) {
        type Native = { running?: boolean; path?: string; name?: string; size?: number; mimeType?: string; url?: string } | null;
        const wait = () => bridge.request("download.wait", [armed.downloadId, 30000], 35000).catch(() => null) as Promise<Native>;
        // A download still running is waited on until Safari finishes or fails it.
        let native = await wait();
        while (native?.running) native = await wait();
        if (native?.path) {
          nativeUsed = true;
          try {
            const bytes = await readFile(native.path);
            return await saveFile({ name: native.name ?? "", type: native.mimeType ?? "", size: native.size ?? bytes.length, url: native.url ?? "", data: bytes.toString("base64") }, native.url ?? "", out, saveIn);
          } finally {
            await rm(dirname(native.path), { recursive: true, force: true }).catch(() => {});
          }
        }
      }
      if (saved && e instanceof Error && /^(the click started no download the page could see|the click went to the page |the page answered no file$)/.test(e.message)) {
        const { downloaded, downloading } = await saved();
        const observed = [
          downloaded?.length ? `Finished: ${downloaded.map((file) => file.path).join(", ")}.` : "",
          downloading?.length ? `Still saving: ${downloading.join(", ")}.` : "",
        ].filter(Boolean).join(" ");
        if (observed) throw new HarnessError("effect_unknown", `${e.message}. Safari could not confirm which file, if any, came from this tab. ${observed} No file was moved or saved to the requested path.`, {
          next: "Check the listed candidates, or download by URL to get a confirmed file. Do not repeat the click without checking what happened.",
        });
      }
      // A fetch of the link that got no answer is made again once, by url, as its agent did by hand.
      const link = await linkOf(tab, ref);
      if (link === undefined || (await unanswered(e)) === e) throw await unanswered(e, link);
      try {
        const fetched = await download({ tab, url: link, out: opts.out }, folder);
        return { ...fetched, note: `the page's own fetch of the file got no answer (Load failed), so it was fetched again from ${redactUrl(link)}` };
      } catch (again) {
        const why = await unanswered(e, link);
        throw new Error(`${why instanceof Error ? why.message : String(why)}; the link goes to ${redactUrl(link)}, and fetching it again failed too: ${again instanceof Error ? again.message : String(again)}`);
      }
    } finally {
      clearTimeout(stop);
      if (armed?.downloadId && !nativeUsed) void bridge.request("download.cancel", [tab, armed.downloadId]).catch(() => {});
    }
  }

  // Several files by url into the folder out names (~/Downloads unless it does), each named NN-<its own name>, or "NN-a (1).jpg".
  async function downloadAll(opts: { tab?: number; urls: unknown; ref?: string; url?: string; out?: string }) {
    if (opts.ref !== undefined || opts.url !== undefined) throw new HarnessError("invalid_argument", "give urls alone, or one url or ref", { effect: "none" });
    const urls = [opts.urls].flat().map((u) => str(u, "urls"));
    if (urls.length === 0) throw new HarnessError("invalid_argument", "urls is empty: give the files' addresses", { effect: "none" });
    const folder = absoluteOut(opts.out) ?? DOWNLOADS;
    const width = Math.max(2, String(urls.length).length);
    const files: unknown[] = [];
    const one = (i: number) =>
      download({ tab: opts.tab, url: urls[i], prefix: `${String(i + 1).padStart(width, "0")}-` }, folder)
        .catch(downloadHint)
        .catch((e: unknown) => ({ url: redactUrl(urls[i]), error: e instanceof Error ? e.message : String(e) }))
        .then((r) => { files[i] = r; });
    await one(0);
    let next = 1;
    await Promise.all(Array.from({ length: Math.min(4, urls.length - 1) }, async () => {
      while (next < urls.length) await one(next++);
    }));
    return { folder, files };
  }

  async function fileRead(kind: TabInfo["file"], url: string): Promise<object> {
    if (kind === "pdf") return pdf({ do: "read", url });
    const f = (await bridge.request("fetchFile", [url], 120000)) as FilePayload;
    const text = TEXT_TYPE.test(f.type) ? Buffer.from(f.data, "base64").toString("utf8") : undefined;
    if (text === undefined) return { url, ...(await saveFile(f, url, undefined, DOWNLOADS)) };
    return { url, type: f.type, text };
  }

  async function fileOpened(t: TabInfo, close: boolean): Promise<unknown> {
    const url = t.url ?? "";
    const fetched = t.fileBytes === undefined ? t.file === "pdf" || TEXT_TYPE.test(t.fileType ?? "") : t.fileBytes <= FILE_READ_MAX;
    let closed = false;
    let read: object;
    try {
      read = fetched ? await fileRead(t.file, url) : { url, ...(t.fileType ? { type: t.fileType } : {}), ...(t.fileBytes === undefined ? {} : { bytes: t.fileBytes }) };
    } finally {
      // A file conversion may overlap a keep request.
      const tab = followTab(t.id);
      if (close && hasHarnessTab(tab)) {
        try {
          const result = await closeTab(tab, "as its address was a file");
          if (!result || typeof result !== "object" || !("ok" in result) || result.ok !== true) {
            throw new Error(`the browser did not close temporary tab ${tab}`);
          }
          closed = true;
        } catch {
          note("temporary file tab could not close", { tab });
        }
      }
    }
    const what = fetched ? "the address is a file, read here" : `the address is a file${t.fileBytes === undefined ? "" : ` of ${t.fileBytes} bytes`}, not fetched here: save it with download {url: "${url}"}`;
    if (!closed) return beside({ id: followTab(t.id), ...read, file: t.file }, "note", `${what}; this call did not close the tab`);
    return beside({ ...read, file: t.file }, "note", `${what}; the blank tab it opened closed`);
  }

  // save prints the page (its current HTML, against its own address) to a PDF; read gives a PDF's text.
  async function pdf(opts: { tab?: number; do?: string; path?: string; url?: string; out?: string; maxBytes?: number }) {
    if (opts.do === "read") {
      if (opts.path !== undefined) return pdfRead(str(opts.path, "path"), opts.maxBytes);
      // An address Safari downloads opens no page to read it from (K13, SR-7)
      const tab = opts.url === undefined ? await resolveTab(opts.tab) : undefined;
      const url = tab === undefined ? str(opts.url, "url") : (await tabDetails(tab))?.url ?? "";
      const asked = absoluteOut(opts.out);
      const out = asked ?? await scratchFile("safari-pdf-", "page.pdf");
      let keep = asked !== undefined;
      try {
        const saved = await download({ tab, url, out });
        if ("ok" in saved && saved.ok === false) throw new Error(asked === undefined ? saved.warning : `${saved.warning}; the response was saved separately to ${saved.path}`);
        const read = await pdfRead(saved.path, opts.maxBytes, saved.note);
        const scan = read.text === "" && !read.truncated;
        keep ||= scan;
        const result: Awaited<ReturnType<typeof pdfRead>> & { url: string; path?: string } = { url, ...read, ...(keep ? { path: saved.path } : {}) };
        if (!scan) return result;
        const where = `the file is at ${saved.path},${asked === undefined ? " in a temporary folder; download {url, out} saves it where you choose" : " as requested"}`;
        return { ...result, note: read.note ? `${read.note}; ${where}` : where };
      } finally {
        if (!keep) {
          await rm(dirname(out), { recursive: true, force: true }).catch(() => {
            note("temporary PDF folder could not be removed", { path: dirname(out) });
          });
        }
      }
    }
    if (opts.do !== undefined && opts.do !== "save") throw new HarnessError("invalid_argument", "do must be save or read");
    const asked = absoluteOut(opts.out);
    const tab = await resolveTab(opts.tab);
    if (WEBKIT) {
      const native = await bridge.request("pdf", [tab], 60000).catch((e: unknown) => {
        if (e instanceof Error && /nothing answers pdf|native pdf unavailable|unknown/i.test(e.message)) return null;
        throw e;
      }) as { data?: string; bytes?: number; title?: string } | null;
      if (native?.data) {
        const out = asked ?? await scratchFile("safari-pdf-", `${(native.title || "page").replace(/[/\\:\0]/g, "_").slice(0, 80)}.pdf`);
        await mkdir(dirname(out), { recursive: true });
        const buf = Buffer.from(native.data, "base64");
        await writeFile(out, buf);
        const read = await firstLineOf(out).catch(() => null);
        const pages = read?.pages ?? Math.max(1, (buf.toString("latin1").match(/\/Type\s*\/Page\b(?!s)/g) ?? []).length);
        return { path: out, pages, bytes: buf.length, ...(read?.firstLine ? { firstLine: read.firstLine } : {}) };
      }
    }
    // Reading the page is an eval, which a page that navigates meanwhile
    // answers with where it went instead: the new page is read once more.
    const read = async () => {
      // the expression builds result; an answer without it navigated
      const answer = (await relay(tab, "eval", ["({ html: document.documentElement.outerHTML, url: location.href, title: document.title })"])) as { result?: { html: string; url: string; title: string } };
      return answer.result;
    };
    const page = (await read()) ?? (await read());
    if (!page) throw new Error("the page kept navigating while it was read; save it once it settles");
    const { html, url, title } = page;
    const out = asked ?? await scratchFile("safari-pdf-", `${(title || "page").replace(/[/\\:\0]/g, "_").slice(0, 80)}.pdf`);
    await mkdir(dirname(out), { recursive: true });
    // Its first line says what the PDF shows: on 09-29 GEICO's page printed twice as its notice that the browser was too old, and.
    const saved = await renderPdf(html, url, out);
    const { firstLine } = await firstLineOf(saved.path);
    return firstLine === undefined ? saved : { ...saved, firstLine };
  }

  return { download, downloadAll, downloadHint, fileOpened, pdf };
}
