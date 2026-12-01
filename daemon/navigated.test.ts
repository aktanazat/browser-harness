import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";
import { promises as dns } from "node:dns";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bridge } from "./bridge.ts";
import { connect } from "./fake-safari.ts";
import { BROWSER_NAME } from "./front.ts";
import { callTool, download } from "./tools.ts";

// An action whose page navigates while it runs is answered by the extension
// for the page it went to (act in background.js): { ok: true, navigated }.
// page answers the ops relayed to the tab, extension the extension's own
// requests, such as its fetch of a file.
type Answer = { value: unknown } | { error: string };
let page: Record<string, (args: unknown[]) => Answer> = {};
let extension: Record<string, (args: unknown[]) => Answer> = {};
connect({
  send(data: string) {
    const { id, op, args } = JSON.parse(data) as { id: string; op: string; args: unknown[] };
    // relay: [tab, op, args, ms, frame]
    const reply = op === "relay" ? page[String(args[1])]?.(args[2] as unknown[]) : extension[op]?.(args);
    queueMicrotask(() => bridge.handleMessage(JSON.stringify({ id, ...(reply ?? { error: `nothing answers ${op}` }) })));
  },
  close() {},
});

const dir = mkdtempSync("/private/var/tmp/navigated-test-");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const ACCOUNT = { url: "https://shop.example/account", title: "Your account" };
const REPORT = "https://shop.example/report.pdf";
const PDF = Buffer.from("%PDF-1.4 the report");
const went = (to: { url: string; title: string }) => () => ({ value: { ok: true, navigated: to } });
const served = (type: string, body: Buffer) => ({ value: { name: "", type, size: body.length, disposition: null, url: REPORT, data: body.toString("base64") } });

test("download of a ref whose click took the page to a file Safari shows saves that file", async () => {
  page = { download: went({ url: REPORT, title: "report.pdf" }) };
  extension = { fetchFile: ([url]) => (url === REPORT ? served("application/pdf", PDF) : { error: "download failed: HTTP 404" }) };
  const out = join(dir, "clicked.pdf");
  await callTool("download", { tab: 7, ref: "12", out });
  expect(readFileSync(out)).toEqual(PDF);
});

test("download of a ref whose click opened a page fails naming it and ~/Downloads, and saves nothing", async () => {
  page = { download: went(ACCOUNT) };
  extension = { fetchFile: () => served("text/html; charset=utf-8", Buffer.from("<html>account</html>")) };
  const out = join(dir, "page.pdf");
  await expect(callTool("download", { tab: 7, ref: "12", out })).rejects.toThrow(`the click went to the page ${ACCOUNT.url}, not a file; a download the site started itself is saved in ~/Downloads`);
  expect(existsSync(out)).toBe(false);
});

test("download of a url on a page that navigates while it fetches saves the file the extension fetches", async () => {
  page = { fetchFile: went(ACCOUNT) };
  extension = { fetchFile: ([url]) => (url === REPORT ? served("application/pdf", PDF) : { error: "download failed: HTTP 404" }) };
  const out = join(dir, "by-url.pdf");
  await callTool("download", { tab: 7, url: REPORT, out });
  expect(readFileSync(out)).toEqual(PDF);
});

test("a failed download does not claim or move files that appear in the shared folder", async () => {
  extension = { "windows.open": () => ({ value: { windowId: 3, tabId: 300 } }), "tabs.open": ([url]) => ({ value: { id: 31, url, windowId: 3 } }) };
  const { id } = (await callTool("open", { url: ACCOUNT.url, background: true })) as { id: number };
  const folder = join(dir, "Downloads");
  mkdirSync(folder);
  const statement = join(folder, "statement.pdf");
  const other = join(folder, "other.pdf");
  const out = join(dir, "requested.pdf");
  const existing = Buffer.from("%PDF-1.4 existing output");
  writeFileSync(out, existing);
  page = {
    download: () => {
      writeFileSync(statement, PDF);
      writeFileSync(other, Buffer.from("%PDF-1.4 other download"));
      return { error: "the click started no download the page could see" };
    },
  };
  const result = await download({ tab: id, ref: "12", out }, folder).catch((error: unknown) => error);
  expect(readFileSync(out)).toEqual(existing);
  expect(readFileSync(statement)).toEqual(PDF);
  expect(readFileSync(other, "utf8")).toBe("%PDF-1.4 other download");
  expect(result).toBeInstanceOf(Error);
  expect(result).toMatchObject({ message: expect.stringContaining("could not confirm which file") });
});

test("a refused download still reports why it was refused when the folder changes", async () => {
  extension = {
    "tabs.list": () => ({ value: [] }),
    "windows.open": () => ({ value: { windowId: 3, tabId: 300 } }),
    "tabs.open": ([url]) => ({ value: { id: 32, url, windowId: 3 } }),
  };
  const { id } = (await callTool("open", { url: ACCOUNT.url, background: true })) as { id: number };
  const folder = join(dir, "Refused");
  mkdirSync(folder);
  page = {
    download: () => {
      writeFileSync(join(folder, "other.pdf"), PDF);
      return { error: "ref is no longer on this page" };
    },
  };
  const out = join(dir, "refused.pdf");

  await expect(download({ tab: id, ref: "12", out }, folder)).rejects.toThrow("ref is no longer on this page");
  expect(existsSync(out)).toBe(false);
});

test("pdf save of a page that keeps navigating while it is read asks to save it once it settles", async () => {
  page = { eval: went(ACCOUNT) };
  await expect(callTool("pdf", { tab: 7, out: join(dir, "moving.pdf") })).rejects.toThrow("the page kept navigating while it was read; save it once it settles");
});

// On 10-04 an agent spent three minutes finding that the network's DNS
// block list stopped chat.z.ai, which Safari reported as a site that did
// not answer (01a10612). The resolver is a fake: the network is not the
// test's to change.
afterEach(() => mock.restore());
const BLOCKED = [{ address: "::", family: 6 }, { address: "0.0.0.0", family: 4 }];
test.each([
  ["a host the DNS block list stops is named as blocked", () => Promise.resolve(BLOCKED), `${BROWSER_NAME} could not open https://chat.z.ai/: a DNS block list on this network answers 0.0.0.0 for chat.z.ai, so ${BROWSER_NAME} never reached the site; opening it again will not help`],
  ["a host no DNS server knows is named as not resolving", () => Promise.reject(Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" })), `${BROWSER_NAME} could not open https://chat.z.ai/: chat.z.ai does not resolve to any address: the address is wrong, the site is gone, or this Mac is offline; opening it again will not help`],
  ["a host that resolves keeps Safari's own words", () => Promise.resolve([{ address: "155.102.177.17", family: 4 }]), "Safari could not open https://chat.z.ai/: the site did not answer"],
])("an open the browser could not load: %s", async (_, lookup, error) => {
  spyOn(dns, "lookup").mockImplementation(lookup as typeof dns.lookup);
  extension = { "tabs.list": () => ({ value: [] }), "windows.open": () => ({ value: { windowId: 3, tabId: 300 } }), "tabs.open": ([url]) => ({ error: `Safari could not open ${url}: the site did not answer` }) };
  await expect(callTool("open", { url: "https://chat.z.ai/", background: true })).rejects.toThrow(error);
});

// On 10-05 a URL filter on the Mac kept Safari from opening omp's sign-in
// server by the name localhost, though it listened there and loaded by
// 127.0.0.1; the agent spent minutes on curl before trying the address
// (01a10ea8). The server here is real: the check is whether one listens.
const refused = () => ({ "tabs.list": () => ({ value: [] }), "windows.open": () => ({ value: { windowId: 3, tabId: 300 } }), "tabs.open": ([url]: unknown[]) => ({ error: `Safari could not open ${url}: the site did not answer` }) });
test.each([["view=main", "view=main"], ["code=x", "code=..."]])("a refused localhost address is explained without exposing a callback code (%s)", async (query, expected) => {
  const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  try {
    extension = refused();
    const url = `http://localhost:${server.port}/callback?${query}`;
    await expect(callTool("open", { url, background: true })).rejects.toThrow(`Open http://127.0.0.1:${server.port}/callback?${expected} instead`);
  } finally {
    server.stop(true);
  }
});

test("an open of a localhost page nothing listens for keeps Safari's own words", async () => {
  const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const url = `http://localhost:${server.port}/`;
  server.stop(true);
  extension = refused();
  await expect(callTool("open", { url, background: true })).rejects.toThrow(`Safari could not open ${url}: the site did not answer`);
});
