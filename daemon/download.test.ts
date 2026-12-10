import { afterAll, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { bridge } from "./bridge.ts";
import { connect } from "./fake-safari.ts";
import * as pdfkit from "./pdf.ts";
import { download, extract, formatResult, pageFetch, pdf, TOOLS } from "./tools.ts";
import * as unanswered from "./unanswered.ts";

// download of a url with no tab is the extension's own fetch, with no
// page's cookies (fetchFile in background.js): it answers what the site
// sent from where its redirects ended, or fails as refuse says. In tab 7,
// a download by ref and the page's own fetch get no answer ("Load
// failed"), the ref's link goes to link, and the page is a GitHub file
// page, read as its line numbers. An address in images answers that JPEG,
// or 404 when it maps to null.
let served: { url: string; type: string; body: Buffer; disposition?: string } = { url: "", type: "", body: Buffer.alloc(0) };
let refuse: string | undefined;
let link = "";
const fetched: string[] = [];
const limited: unknown[][] = [];
const images = new Map<string, Buffer | null>();
const BLOB = "https://github.com/o/r/blob/main/src/a.c";
connect({
  send(data: string) {
    const { id, op, args } = JSON.parse(data) as { id: string; op: string; args: unknown[] };
    const page = op === "relay" ? String(args[1]) : "";
    if (op === "fetchFile") fetched.push(String(args[0]));
    if (op === "fetchLimited") { fetched.push(String(args[0])); limited.push(args); }
    const image = op === "fetchFile" ? images.get(String(args[0])) : undefined;
    const reply = image === null ? { error: "download failed: HTTP 404" }
      : image ? { value: { name: "", type: "image/jpeg", size: image.length, disposition: null, url: String(args[0]), status: 200, data: image.toString("base64") } }
      : op === "fetchFile" && refuse !== undefined ? { error: refuse }
      : op === "fetchFile" ? { value: { name: "", type: served.type, size: served.body.length, disposition: served.disposition ?? null, url: served.url, status: 200, data: served.body.toString("base64") } }
      : op === "fetchLimited" && refuse?.startsWith("download failed: HTTP ") ? { value: {
        status: Number(refuse.split(" ").at(-1)), url: args[0], type: null, ...(args[2] ? { data: "" } : { text: "" }), truncated: false,
      } }
      : op === "fetchLimited" && refuse ? { error: refuse }
      : op === "fetchLimited" ? { value: { status: 200, url: served.url, type: served.type,
        ...(args[2] ? { data: served.body.subarray(0, Number(args[1])).toString("base64") } : { text: served.body.toString("utf8").slice(0, Number(args[1])) }),
        truncated: served.body.length > Number(args[1]), ...(served.body.length <= Number(args[1]) ? { total: served.body.length } : {}) } }
      : op === "tabs.list" ? { value: [{ id: 7, url: "https://developer.apple.com/account/resources/authkeys/list", title: "Keys", windowId: 1, active: true }] }
      : page === "download" || page === "fetchFile" || page === "fetch" ? { error: "Load failed" }
      : page === "element" ? { value: { value: link } }
      : page === "downloadStop" ? { value: { ok: true } }
      : page === "extract" ? { value: { url: BLOB, title: "r/src/a.c at main · o/r", text: "1\n2\n3", truncated: false } }
      : { error: `nothing answers ${op}` };
    queueMicrotask(() => bridge.handleMessage(JSON.stringify({ id, ...reply })));
  },
  close() {},
});

const dir = mkdtempSync(join(tmpdir(), "download-test-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const IMAGE = "https://files.slack.com/files-pri/T1-F1/download/image.png";
const SIGN_IN = "https://acme.slack.com/?redir=%2Ffiles-pri%2FT1-F1%2Fdownload%2Fimage.png";
const PAGE = Buffer.from("<!DOCTYPE html><html><head><title>Sign in</title></head><body>Sign in to Acme</body></html>");
const page = (url: string) => {
  served = { url, type: "text/html; charset=utf-8", body: PAGE };
};

test("download of a page's url saves the page, and so does any url saved at an out ending in .html", async () => {
  page("https://example.com/");
  const saved = await download({ url: "https://example.com/" }, dir);
  expect(readFileSync(saved.path)).toEqual(PAGE);
  page(SIGN_IN);
  const kept = join(dir, "kept.html");
  await download({ url: IMAGE, out: kept }, dir);
  expect(readFileSync(kept)).toEqual(PAGE);
});

// On 11-05 and 11-14 a download with out naming a folder failed EISDIR.
test("a download whose out names a folder saves the file in it under its own name", async () => {
  page("https://example.com/report");
  const folder = join(dir, "into");
  mkdirSync(folder);
  const saved = await download({ url: "https://example.com/report", out: folder }, dir);
  expect(dirname(saved.path)).toBe(folder);
  expect(readFileSync(saved.path)).toEqual(PAGE);
});

const KEY_URL = "https://developer.apple.com/account/auth/key/download?keyId=9FRH7PU7RZ";
const KEY = Buffer.from("the key file's bytes");

// On 10-12 a download by ref of an Apple key failed "Load failed" in 0.7 s,
// and its agent dug the address out of the page to fetch it by url
// (AkylUsage).
test("a download by ref that got no answer is fetched again once from its link, and says so", async () => {
  link = "/account/auth/key/download?keyId=9FRH7PU7RZ";
  refuse = undefined;
  served = { url: KEY_URL, type: "application/octet-stream", body: KEY };
  fetched.length = 0;
  const out = join(dir, "AuthKey_9FRH7PU7RZ.p8");
  expect(await download({ tab: 7, ref: "81", out }, dir)).toEqual({ path: out, name: "AuthKey_9FRH7PU7RZ.p8", size: KEY.length, type: "application/octet-stream", note: `the page's own fetch of the file got no answer (Load failed), so it was fetched again from ${KEY_URL}` });
  expect(readFileSync(out)).toEqual(KEY);
  expect(fetched).toEqual([KEY_URL]);
});

test("a download by ref whose second fetch fails too says both failed and where the link goes, and is not tried a third time", async () => {
  link = "http://127.0.0.1:9/auth/key/download?keyId=9FRH7PU7RZ";
  refuse = "Load failed";
  fetched.length = 0;
  await expect(download({ tab: 7, ref: "81", out: join(dir, "again.p8") }, dir)).rejects.toThrow(`; the link goes to ${link}, and fetching it again failed too: Load failed`);
  expect(fetched).toEqual([link]);
  refuse = undefined;
});

// Until 12-09 the quoted answer was cut to its first 200 bytes.
test("JSON rejected in place of a requested file is saved separately and quoted whole", async () => {
  refuse = undefined;
  const error = JSON.stringify({ resultCode: 35, userString: `This key was already downloaded. ${"Ask the account holder to revoke it and create a new key. ".repeat(5)}` });
  served = { url: KEY_URL, type: "application/json", body: Buffer.from(error) };
  const out = join(dir, "AuthKey_X.p8");
  const result = await download({ url: KEY_URL, out }, dir);
  expect(result).toMatchObject({ ok: false, name: "AuthKey_X.p8.rejected.json", size: error.length, type: "application/json", warning: `the site answered JSON, not a .p8 file; that is most often an error, and it reads: ${error}` });
  expect(existsSync(out)).toBe(false);
  expect(readFileSync(result.path, "utf8")).toBe(error);
  const asked = join(dir, "answer.json");
  expect(await download({ url: KEY_URL, out: asked }, dir)).not.toHaveProperty("warning");
});

test("a rejected PDF does not overwrite an existing file, and PDF read reports the download warning", async () => {
  const url = "https://fixture.example/published.pdf", out = join(dir, "published.pdf");
  const original = "%PDF-1.7 original fixture";
  writeFileSync(out, original);
  served = { url, type: "application/problem+json", body: Buffer.from('{"error":"Report not ready"}') };
  const rejected = await download({ url, out }, dir);
  expect(rejected).toMatchObject({ ok: false, warning: expect.stringContaining("Report not ready") });
  expect(readFileSync(out, "utf8")).toBe(original);
  await expect(pdf({ do: "read", url, out })).rejects.toThrow(`the response was saved separately to ${join(dir, "published.pdf.rejected (1).json")}`);
  expect(readFileSync(out, "utf8")).toBe(original);
});

test.each([
  ['attachment; filename="Rates 100%.csv"', "Rates 100%.csv"],
  ['attachment; filename="fallback.csv"; filename*=UTF-8\'en\'caf%C3%A9.csv', "café.csv"],
  ['attachment; filename="backup.csv"; filename*=UTF-8\'\'bad%QQ.csv', "backup.csv"],
  ["attachment; filename*=unknown''unused.csv", "fallback.csv"],
])("download chooses the usable filename from %s", async (disposition, name) => {
  const url = "https://fixture.example/fallback.csv", body = Buffer.from("rate,100\n");
  served = { url, type: "text/csv", body, disposition };
  const saved = await download({ url }, mkdtempSync(join(dir, "names-")));
  expect(saved.name).toBe(name);
  expect(readFileSync(saved.path)).toEqual(body);
});

// On 10-22 an agent fetched ten product images through ten map calls in
// nine minutes. A later batch, or a file already in the folder, keeps its
// bytes: numbering restarts with each call.
test("download of several urls saves each under its place in the list, reports a failed one in its place, and replaces no file already there", async () => {
  const [a, gone, b, other] = ["https://cdn.example/p/a.jpg", "https://cdn.example/p/gone.jpg", "https://cdn.example/p/b.jpg", "https://other.example/a.jpg"];
  images.set(a, Buffer.from("a's bytes")).set(gone, null).set(b, Buffer.from("b's bytes")).set(other, Buffer.from("the other a"));
  const folder = join(dir, "batch");
  expect(await TOOLS.download.run({ urls: [a, gone, b], out: folder })).toEqual({ folder, files: [
    { path: join(folder, "01-a.jpg"), name: "01-a.jpg", size: 9, type: "image/jpeg" },
    { url: gone, error: "download failed: HTTP 404: nothing is at that address; take a file's address from its page (a ref's link) or the site's API rather than building it" },
    { path: join(folder, "03-b.jpg"), name: "03-b.jpg", size: 9, type: "image/jpeg" },
  ] });
  expect(await TOOLS.download.run({ urls: [other], out: folder })).toEqual({ folder, files: [
    { path: join(folder, "01-a (1).jpg"), name: "01-a (1).jpg", size: 11, type: "image/jpeg" },
  ] });
  expect(Object.fromEntries(readdirSync(folder).sort().map((name) => [name, readFileSync(join(folder, name), "utf8")]))).toEqual({
    "01-a (1).jpg": "the other a",
    "01-a.jpg": "a's bytes",
    "03-b.jpg": "b's bytes",
  });
});

test("concurrent downloads with the same filename preserve both files", async () => {
  const first = "https://first.example/report.jpg";
  const second = "https://second.example/report.jpg";
  images.set(first, Buffer.from("first image")).set(second, Buffer.from("second image"));
  const folder = join(dir, "concurrent");

  await Promise.all([download({ url: first }, folder), download({ url: second }, folder)]);

  expect(readdirSync(folder).map(name => readFileSync(join(folder, name), "utf8")).sort())
    .toEqual(["first image", "second image"]);
});

const RAW = "https://raw.githubusercontent.com/o/r/main/src/a.c";
const SOURCE = "int main(void) {\n  return 0;\n}\n";

// On 10-23 every fetch of raw.githubusercontent.com from a page failed
// "Load failed", 54 pages in 12 maps: the page's rules refused it (K1).
test("a GET the page's rules refuse is asked again by the extension, saying so; a 404 there is a status, and a POST is not asked again", async () => {
  const dns = spyOn(unanswered, "hostAnswer").mockImplementation(async () => "found");
  try {
    served = { url: RAW, type: "text/plain; charset=utf-8", body: Buffer.from(SOURCE) };
    fetched.length = 0;
    limited.length = 0;
    expect(await pageFetch({ tab: 7, url: RAW })).toEqual({ status: 200, url: RAW, type: "text/plain; charset=utf-8", text: SOURCE, truncated: false, total: SOURCE.length, note: "the page's rules refused its own request, so this is the extension's, which carries none of the site's sign-in" });
    refuse = "download failed: HTTP 404";
    expect(await pageFetch({ tab: 7, url: RAW })).toMatchObject({ status: 404, text: "" });
    expect(await pageFetch({ tab: 7, url: RAW, base64: true })).toMatchObject({ status: 404, data: "" });
    refuse = undefined;
    expect(await pageFetch({ tab: 7, url: RAW, maxBytes: 3, base64: true })).toMatchObject({ status: 200, data: "aW50", truncated: true });
    const shortened = await pageFetch({ tab: 7, url: RAW, maxBytes: 3 });
    expect(shortened).not.toHaveProperty("total");
    expect(formatResult(shortened)).toContain("showing the first 3 characters");
    await expect(pageFetch({ tab: 7, url: RAW, method: "POST", body: "{}" })).rejects.toThrow("raw.githubusercontent.com exists");
    await expect(pageFetch({ tab: 7, url: RAW, headers: { Accept: "text/plain" } })).rejects.toThrow("raw.githubusercontent.com exists");
    await expect(pageFetch({ tab: 7, url: RAW, pageOnly: true })).rejects.toThrow("raw.githubusercontent.com exists");
    refuse = "unknown bg op fetchLimited";
    await expect(pageFetch({ tab: 7, url: RAW })).rejects.toThrow("reload the browser extension");
    const whole = Number.MAX_SAFE_INTEGER;
    expect(limited).toEqual([[RAW, whole, false], [RAW, whole, false], [RAW, whole, true], [RAW, 3, true], [RAW, 3, false], [RAW, whole, false]]);
    expect(fetched).toEqual(Array(limited.length).fill(RAW));
  } finally {
    refuse = undefined;
    dns.mockRestore();
  }
});

// On 10-23 eight of 64 GitHub file pages read kept under 15% of the file:
// extract reads the page's line numbers, not its code (K7).
test("extract of a GitHub file page answers with its raw file, saying so; a read of part of the page does not", async () => {
  const dns = spyOn(unanswered, "hostAnswer").mockImplementation(async () => "found");
  try {
    served = { url: RAW, type: "text/plain; charset=utf-8", body: Buffer.from(SOURCE) };
    fetched.length = 0;
    expect(await extract({ tab: 7 })).toMatchObject({ url: BLOB, text: SOURCE, truncated: false, note: "GitHub's file page reads as its line numbers, so this is its raw file, https://github.com/o/r/raw/main/src/a.c" });
    expect(fetched).toEqual(["https://github.com/o/r/raw/main/src/a.c"]);
    expect(await extract({ tab: 7, query: "return" })).toMatchObject({ text: "1\n2\n3" });
  } finally {
    dns.mockRestore();
  }
});

const PDF_URL = "https://jhanley.biostat.mcgill.ca/Reprints/If_Nothing_Goes_1983.pdf";
const PDF = Buffer.from("%PDF-1.3 the scan's bytes");

// On 11-14 download {url, out} of this PDF into a folder failed EISDIR
// (RSI#933).
test("download into an out that is a folder saves the file there under its own name", async () => {
  refuse = undefined;
  served = { url: PDF_URL, type: "application/pdf", body: PDF };
  const folder = join(dir, "lmlp-src");
  mkdirSync(folder);
  const saved = join(folder, "If_Nothing_Goes_1983.pdf");
  expect(await download({ url: PDF_URL, out: folder }, dir)).toEqual({ path: saved, name: "If_Nothing_Goes_1983.pdf", size: PDF.length, type: "application/pdf" });
  expect(readFileSync(saved)).toEqual(PDF);
});

test("PDF text reads and failures remove only their unnamed download", async () => {
  const path = join(dir, "my-pdf.pdf");
  const parsed: string[] = [];
  let broken = false;
  served = { url: PDF_URL, type: "application/pdf", body: PDF };
  const text = spyOn(pdfkit, "pdfText").mockImplementation(async (input) => {
    parsed.push(input);
    if (broken) throw new Error("fixture failed to parse");
    return { pages: 1, text: "a document", truncated: false };
  });
  try {
    const read = await pdf({ do: "read", url: PDF_URL });
    if (!("url" in read)) throw new Error("the PDF read did not identify its download");
    expect(read).toEqual({ url: PDF_URL, pages: 1, text: "a document", truncated: false });
    expect(existsSync(dirname(parsed[0]!))).toBe(false);
    expect(await pdf({ do: "read", url: PDF_URL, out: path })).toMatchObject({ path, text: "a document" });
    expect(readFileSync(path)).toEqual(PDF);
    broken = true;
    await expect(pdf({ do: "read", url: PDF_URL })).rejects.toThrow("fixture failed to parse");
    expect(existsSync(dirname(parsed[2]!))).toBe(false);
    expect(existsSync(path)).toBe(true);
  } finally {
    text.mockRestore();
    for (const input of parsed) if (input !== path) rmSync(dirname(input), { recursive: true, force: true });
  }
});

// On 11-14 and 11-15 pdf reads of four scans, this one among them, answered
// blank lines alone (RSI#926, #1169, #1296, #1307). pdfkit reads a scan's 3
// pages as their page breaks.
test("a pdf read of a PDF with no text layer says so and where the file is", async () => {
  refuse = undefined;
  served = { url: PDF_URL, type: "application/pdf", body: PDF };
  const text = spyOn(pdfkit, "pdfText").mockImplementation(async () => ({ pages: 3, text: "\n\f\n\n\f\n", truncated: false }));
  try {
    const answer = await pdf({ do: "read", url: PDF_URL });
    if (!("path" in answer) || !("note" in answer) || typeof answer.path !== "string" || typeof answer.note !== "string") {
      throw new Error("the scan did not return its saved path");
    }
    const { note, path: kept, ...read } = answer;
    expect(read).toMatchObject({ url: PDF_URL, pages: 3, text: "", truncated: false });
    expect(note).toContain("its 3 pages have no text layer");
    expect(kept).toBe(/the file is at (\S+),/.exec(note)?.[1]);
    expect(readFileSync(kept)).toEqual(PDF);
    rmSync(dirname(kept), { recursive: true, force: true });
  } finally {
    text.mockRestore();
  }
});

// On 11-15 hal.science and econstor.eu answered Anubis's check for a PDF,
// and pdf read blamed a sign-in page (RSI#1113, #1218). The check's page as
// econstor.eu served it on 11-16, its scripts and styles left out.
const ANUBIS = Buffer.from(`<!doctype html><html lang="en"><head><title>Making sure you&#39;re not a bot!</title><meta name="robots" content="noindex,nofollow"><script id="anubis_version" type="application/json">"v1.27.1"</script></head><body id="top"><main><h1 id="title" class="centered-div">Making sure you&#39;re not a bot!</h1><div class="centered-div"><p id="status">Loading...</p><p id="anubis-script-error" style="display:none;">Anubis could not load its JavaScript. The server may be overloaded.</p></div></main></body></html>`);

test("a pdf read answered a bot check in place of the file says so, and a sign-in page is still named as one", async () => {
  refuse = undefined;
  const html = "text/html; charset=utf-8";
  served = { url: "https://www.econstor.eu/bitstream/10419/221450/1/cmsems-dp1094.pdf", type: html, body: ANUBIS };
  await expect(pdf({ do: "read", tab: 7 })).rejects.toThrow("answered a bot check");
  served = { url: "https://acme.example/signin", type: html, body: PAGE };
  await expect(pdf({ do: "read", tab: 7 })).rejects.toThrow("A sign-in page is the usual cause");
});

// On 11-14 a pdf read failed "Load failed" and nothing more (RSI#742).
test("a pdf read whose fetch got no answer says whether its host exists", async () => {
  const dns = spyOn(unanswered, "hostAnswer").mockImplementation(async () => "missing");
  refuse = "Load failed";
  try {
    await expect(pdf({ do: "read", url: "http://www.institutohorus.org.br/download/artigos/Lockwood_et_al__propagule_pressure_2005.pdf" })).rejects.toThrow("Load failed: no such host as www.institutohorus.org.br");
  } finally {
    refuse = undefined;
    dns.mockRestore();
  }
});
