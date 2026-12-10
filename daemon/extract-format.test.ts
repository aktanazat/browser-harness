import { expect, test } from "bun:test";
import { formatResult } from "./tools.ts";

test("a gathered read labels dialog reports as coming from the page", () => {
  const url = "http://feed.example/";
  const text = formatResult({
    url,
    title: "Feed",
    text: "Item 1",
    harvested: "scrolled 18 times, 150 items, stopped: nothing new",
    dialogs: [
      { type: "alert", message: "Batch three arrived", answer: null, url },
      { type: "confirm", message: "Keep loading?", answer: false, url },
      { type: "prompt", message: "Your name?", answer: "Ann", url },
    ],
  });
  expect(text).toContain('Page-reported dialogs: alert "Batch three arrived"');
  expect(text).toContain('confirm "Keep loading?", dismissed');
  expect(text).toContain('prompt "Your name?", answered "Ann"');
});

test("an open prints its tab on one line, without a state that judges nothing", () => {
  const opened = {
    id: 577636,
    url: "https://x.com/avec/status/1",
    title: "X",
    windowId: 577173,
    pageState: { kind: "unjudged", next: "read a whole-page snapshot or extract before judging what is available." },
    note: "loaded in your tab 577636 on x.com, in place of https://x.com/home; new: true opens a second tab",
  };
  expect(formatResult(opened)).toBe('{"id":577636,"url":"https://x.com/avec/status/1","title":"X","windowId":577173}\nnote: loaded in your tab 577636 on x.com, in place of https://x.com/home; new: true opens a second tab');
});

test("an open keeps a state the agent acts on and an error page's warning", () => {
  const opened = {
    id: 9,
    url: "https://www.ebay.com/sch",
    title: "Error Page | eBay",
    ok: false,
    warning: "www.ebay.com answered with its error page",
    loading: true,
    challenge: { where: "page", kind: "cloudflare" },
    pageState: { kind: "unjudged", next: "the page shows a bot check; wait for it to clear in Safari, solve it if it stands (browser guide reference bot checks), then read again." },
  };
  expect(JSON.parse(formatResult(opened))).toEqual(opened);
  const loading = { url: "https://a.example/", title: "", ready: "loading", pageState: { kind: "loading", next: "wait for expected page text, then read the page again." } };
  expect(JSON.parse(formatResult(loading))).toEqual(loading);
});

test("eval prints the script's result without the envelope, and a failure whole", () => {
  expect(formatResult({ ok: true, result: { clicked: true, inputs: ["Username"] } })).toBe('{\n "clicked": true,\n "inputs": [\n  "Username"\n ]\n}');
  expect(formatResult({ ok: true, result: null })).toBe("null");
  expect(JSON.parse(formatResult({ ok: false, error: "ReferenceError: x is not defined" }))).toEqual({ ok: false, error: "ReferenceError: x is not defined" });
  expect(JSON.parse(formatResult({ ok: true, result: { ok: false, error: "not signed in" } }))).toEqual({ ok: true, result: { ok: false, error: "not signed in" } });
});

// 11-17: five imessage_history answers headed "# undefined — undefined".
test("a Messages history heads with its chat and keeps each message's time, rowid and file ids", () => {
  const text = formatResult({
    chat: "iMessage;-;fixture@example.com",
    name: "Fixture Person",
    service: "iMessage",
    group: false,
    participants: ["Fixture Person"],
    messages: [
      { rowid: 41, at: "2026-11-17T10:00:00.000Z", from: "Fixture Person", text: "see attached", files: [{ id: "local", name: "photo.jpg", downloaded: true, path: "/tmp/photo.jpg" }, { id: "cloud", name: "cloud.jpg", downloaded: false }] },
      { rowid: 42, at: "2026-11-17T10:01:00.000Z", from: "me", text: "thanks" },
    ],
  });
  expect(text).not.toContain("undefined");
  expect(text.split("\n")[0]).toBe("# messages with Fixture Person (iMessage), chat iMessage;-;fixture@example.com");
  expect(text).toContain("Fixture Person (2026-11-17T10:00:00.000Z, #41): see attached [photo.jpg: id local, /tmp/photo.jpg; cloud.jpg: id cloud, not downloaded]");
  expect(text).toContain("me (2026-11-17T10:01:00.000Z, #42): thanks");
});

// Until 12-09 a table, image or field list cut by the caller's maxBytes said to narrow the read, not that maxBytes cut it.
test("a list read cut by maxBytes says the read is whole without it", () => {
  for (const value of [
    { url: "https://shop.example/", title: "Shop", tables: [[["a"]]], truncated: true },
    { url: "https://shop.example/", title: "Shop", images: [{ src: "https://shop.example/a.png" }], truncated: true },
    { url: "https://shop.example/", title: "Shop", fields: {}, rows: [{ price: "$1" }], truncated: true },
  ]) expect(formatResult(value)).toContain("truncated at the maxBytes you set; without maxBytes, or with save, the read is whole");
});
