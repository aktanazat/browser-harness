import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatResults } from "../daemon/web-api.ts";
import { addressesIn, parsePlan, round, type Call } from "./round.ts";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "round-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

// A web of pages by address, searched by words, with map saving what it reads.
function web(pages: Record<string, string>, found: Record<string, string[]>, opts: { perMap?: number; down?: Set<string>; room?: number; stuck?: Set<string>; late?: Map<string, number> } = {}) {
  const sent: { tool: string; args: Record<string, unknown> }[] = [];
  let n = 0;
  const call: Call = async (tool, args) => {
    sent.push({ tool, args });
    if (tool === "web_search") {
      const query = args.query as string;
      if (opts.down?.has(query)) throw new Error("busy");
      return formatResults("bing", (found[query] ?? []).map((url) => ({ title: `Title of ${url}`, url, site: "", snippet: "words" })), []);
    }
    const urls = args.urls as string[];
    const now = urls.slice(0, opts.perMap ?? urls.length);
    mkdirSync(args.save as string, { recursive: true });
    return {
      pages: now.map((url, i) => {
        // map answers a page it ran out of time on as a failure, not as one left to read
        const late = opts.late?.get(url) ?? 0;
        if (late > 0) opts.late?.set(url, late - 1);
        if (i >= (opts.room ?? now.length) || opts.stuck?.has(url) || late > 0) return { ok: false, url, error: "unfinished when map's 50 s ran out; map it again, in a call with fewer pages" };
        if (!Object.hasOwn(pages, url)) return { ok: false, url, error: "the page did not load" };
        const saved = join(args.save as string, `page-${++n}.txt`);
        writeFileSync(saved, pages[url]);
        return { ok: true, url, title: `Title of ${url}`, value: { saved } };
      }),
      ...(now.length < urls.length ? { urls: urls.slice(now.length) } : {}),
    };
  };
  return { call, sent, searches: () => sent.filter((s) => s.tool === "web_search").map((s) => s.args.query), read: () => sent.filter((s) => s.tool === "map").flatMap((s) => s.args.urls as string[]) };
}

test("the addresses of a search answer are the ones the harness printed", () => {
  const text = formatResults("bing", [
    { title: "1. A title that starts like a row", url: "https://a.test/one?x=1", site: "mirror.test", snippet: "see https://not-a-result.test/ for more" },
    { title: "Second", url: "https://b.test/two", site: "", age: "3 days ago", snippet: "more words" },
  ], ["a note"]);
  expect(addressesIn(text)).toEqual(["https://a.test/one?x=1", "https://b.test/two"]);
});

test("a plan line that is none of the verbs is refused with the verbs", () => {
  expect(() => parsePlan("search: relays\ngrep: relay")).toThrow(/not a plan line: grep: relay[\s\S]*term in pages/);
  expect(parsePlan("# round 2\nterm in pages/ti*: WDI\nprint: pages/a.txt:3-9\nprint: pages/b.txt\nbudget: 900")).toEqual({
    searches: [], reads: [], outlines: [], budget: 900,
    terms: [{ pattern: "WDI", in: "pages/ti*" }],
    prints: [{ file: "pages/a.txt", from: 3, to: 9 }, { file: "pages/b.txt" }],
  });
});

test("a later round sends nothing an earlier round already got, and sends a failed search again", async () => {
  const down = new Set(["relay stock"]);
  const w = web({ "https://a.test/": "relay facts", "https://b.test/": "stock facts" }, { "relay part": ["https://a.test/"], "relay stock": ["https://b.test/"] }, { down });
  const first = await round(parsePlan("search: relay part\nsearch: relay stock"), dir, w.call);
  expect(first).toContain("searches: 2 sent, 1 answered");
  expect(first).toContain("failed, send it again next round: relay stock (busy)");
  down.clear();
  const second = await round(parsePlan("search: relay part\nsearch: relay stock\nread: https://a.test/"), dir, w.call);
  expect(w.searches()).toEqual(["relay part", "relay stock", "relay stock"]);
  expect(w.read()).toEqual(["https://a.test/", "https://b.test/"]);
  expect(second).toContain("1 sent in an earlier round and skipped");
});

test("the pages one map call leaves are read by the next, and a page that fails is named", async () => {
  const pages = Object.fromEntries(["a", "b", "c", "d", "e"].map((x) => [`https://${x}.test/`, `page ${x}`]));
  const w = web(pages, {}, { perMap: 2 });
  const out = await round(parsePlan([...Object.keys(pages), "https://gone.test/"].map((u) => `read: ${u}`).join("\n")), dir, w.call);
  expect(w.sent.filter((s) => s.tool === "map").map((s) => (s.args.urls as string[]).length)).toEqual([6, 4, 2]);
  expect(out).toContain("pages: 5 read and saved whole, 1 not read");
  expect(out).toContain("not read: https://gone.test/ (the page did not load)");
});

test("a term found only now is looked up in the pages of earlier rounds, and no line is printed twice", async () => {
  const w = web({ "https://a.test/": "intro\n\nThe relay C2982926 is Standard Only.\n\nThe fuse is rated 6 V.\n\noutro" }, {});
  const first = await round(parsePlan("read: https://a.test/\nterm: relay"), dir, w.call);
  expect(first).toContain("3: The relay C2982926 is Standard Only.");
  expect(first).not.toContain("5: The fuse is rated 6 V.\n  7:");
  const second = await round(parsePlan("term: relay\nterm: outro"), dir, w.call);
  expect(second).toContain("7: outro");
  expect(second).not.toContain("3: The relay C2982926");
  expect(second).toContain("1 hit lines printed in earlier rounds");
});

test("a rare term is printed whole when a common one would fill the budget, and the rest is counted", async () => {
  const noise = Array.from({ length: 400 }, (_, i) => `voltage reading number ${i} on the bench supply`).join("\n\n");
  const w = web({ "https://big.test/": `${noise}\n\nThe instrument has no interlock input.\n\n${noise}` }, {});
  const out = await round(parsePlan("read: https://big.test/\nterm: voltage\nterm: interlock input\nbudget: 2000"), dir, w.call);
  expect(out).toContain("The instrument has no interlock input.");
  expect(out).toMatch(/interlock input\s+1 \/ 1 {3}1 of 1\n/);
  const left = Number(/voltage\s+800 \/ 1 {3}\d+ of \d+ {3}<- (\d+) left/.exec(out)?.[1]);
  expect(left).toBeGreaterThan(0);
  const more = /\| (\d+) more hits from line ([\d, ]+)\n/.exec(out);
  expect(Number(more?.[1])).toBe(left);
  expect(more?.[2].split(", ")).toHaveLength(left);
});

test("without a budget every hit line and its neighbours print whole, however long", async () => {
  const neighbour = `context ${"x".repeat(2_000)}`;
  const page = `${"word ".repeat(3_000)}the needle sits here ${"word ".repeat(300)}`;
  const w = web({ "https://long.test/": `${neighbour}\n\n${page}\n\n${neighbour}` }, {});
  const out = await round(parsePlan("read: https://long.test/\nterm: needle"), dir, w.call);
  expect(out).toContain(`  3: ${page}\n`);
  expect(out).toContain(`  1: ${neighbour}\n`);
  expect(out).toContain(`  5: ${neighbour}`);
});

test("a term scoped to a glob is looked up only in the documents the glob names", async () => {
  mkdirSync(join(dir, "docs"));
  writeFileSync(join(dir, "docs", "datasheet.txt"), "WDI must toggle within 200 ms");
  const w = web({ "https://a.test/": "WDI is mentioned on this forum page too" }, {});
  const out = await round(parsePlan("read: https://a.test/\nterm in docs/*: WDI"), dir, w.call);
  expect(out).toContain("WDI must toggle within 200 ms");
  expect(out).not.toContain("1: WDI is mentioned on this forum page too");
  expect(out).toMatch(/WDI in docs\/\*\s+1 \/ 1/);
});

test("an outline lists a document's headings with their lines, and a print gives the lines asked for", async () => {
  const text = ["Absolute maximum ratings", "", "The input must stay below 6 V.", "", "# Watchdog", "", "and a sentence that is not a heading", "", "WDI falling edges are counted."].join("\n");
  const w = web({ "https://a.test/": text }, {});
  await round(parsePlan("read: https://a.test/"), dir, w.call);
  const out = await round(parsePlan("outline: pages/page-1.txt\nprint: pages/page-1.txt:3-5"), dir, w.call);
  expect(out).toContain("== outline of pages/page-1.txt (9 lines, 2 headings)\n  1: Absolute maximum ratings\n  5: # Watchdog");
  expect(out).toContain("== pages/page-1.txt lines 3-5 of 9\n  3: The input must stay below 6 V.\n  4: \n  5: # Watchdog");
});

test("an empty plan is refused with the verbs, not run as a round of nothing", () => {
  expect(() => parsePlan("\n# nothing yet\n")).toThrow(/the plan is empty[\s\S]*search: words/);
});

test("a page map ran out of time on is read in a smaller call, and one that never finishes, even alone, is named once", async () => {
  const pages = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`https://site-${i}.test/`, `page ${i}`]));
  const stuck = new Set(["https://site-7.test/"]);
  const w = web(pages, {}, { room: 9, stuck });
  const out = await round(parsePlan(Object.keys(pages).map((u) => `read: ${u}`).join("\n")), dir, w.call);
  const sizes = w.sent.filter((s) => s.tool === "map").map((s) => (s.args.urls as string[]).length);
  expect(Math.max(...sizes)).toBe(12);
  expect(sizes.slice(3).every((n) => n <= 4)).toBe(true);
  expect(sizes.at(-1)).toBe(1);
  expect(out).toContain("pages: 29 read and saved whole, 1 not read");
  expect(out).toContain("not read: https://site-7.test/ (unfinished when map's 50 s ran out");
  expect(w.read().filter((u) => u === "https://site-7.test/")).toHaveLength(3);
});

test("pages map runs out of time on twice are sent again until they are read", async () => {
  const pages = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`https://site-${i}.test/`, `page ${i}`]));
  const w = web(pages, {}, { late: new Map([["https://site-2.test/", 2], ["https://site-3.test/", 2]]) });
  const out = await round(parsePlan(Object.keys(pages).map((u) => `read: ${u}`).join("\n")), dir, w.call);
  expect(out).toContain("pages: 6 read and saved whole, 0 not read");
  expect(w.read().filter((u) => u === "https://site-2.test/")).toHaveLength(3);
});

test("a term is looked up in a saved document of any extension, and a file that is not text is named", async () => {
  mkdirSync(join(dir, "docs"));
  writeFileSync(join(dir, "docs", "spec.html"), "<p>WDI must toggle within 200 ms</p>");
  writeFileSync(join(dir, "docs", "export.tsv"), "pin\tWDI\twatchdog input");
  writeFileSync(join(dir, "docs", "scan.pdf"), Buffer.from([0x25, 0x50, 0x44, 0x46, 0, 1, 2]));
  const out = await round(parsePlan("term: WDI"), dir, web({}, {}).call);
  expect(out).toContain("<p>WDI must toggle within 200 ms</p>");
  expect(out).toContain("pin\tWDI\twatchdog input");
  expect(out).toMatch(/WDI\s+2 \/ 2/);
  expect(out).toContain("not looked up, not text: docs/scan.pdf");
});
