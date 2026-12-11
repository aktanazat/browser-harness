import { afterAll, expect } from "bun:test";
import { benchRows, type Row } from "./bench.ts";

const server = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  fetch(request) {
    if (new URL(request.url).pathname === "/echo") return Response.json({ authorization: request.headers.get("authorization") });
    return new Response(`<!doctype html><p id="state">Loading</p><script>
      fetch('/echo', { headers: { Authorization: 'fixture-only' } }).then(response => response.json()).then(() => document.getElementById('state').textContent = 'Ready');
    </script>`, { headers: { "content-type": "text/html" } });
  },
});
afterAll(() => server.stop(true));

const rows: Row[] = [
  {
    name: "isolated fetch does not expose its request on a page event channel",
    page: "blank.html",
    steps: [
      { pageEval: `(() => { window.fixtureRequests = 0; document.addEventListener('__sh_fetch_ask', () => window.fixtureRequests++); return true; })()` },
      { op: "fetch", args: ["data:text/plain,fixture-response"], answer: { value: { text: "fixture-response", status: 200 } } },
      { pageEval: "window.fixtureRequests", answer: { value: 0 } },
    ],
  },
  {
    name: "retained bodies cross the isolated runtime channel, not page events",
    page: "net-body.html",
    steps: [
      { op: "wait", args: [null, { text: "done" }] },
      { pageEval: `(() => { window.fixtureBodyRequests = 0; document.addEventListener('__sh_net_body_ask', () => window.fixtureBodyRequests++); return true; })()` },
      { op: "netBody", args: [{ url: `data:text/plain,small-${"s".repeat(5000)}`.slice(0, 500) + "…", t: 1000 }], answer: { value: { text: "small-" + "s".repeat(5000), untrusted: true } } },
      { pageEval: "window.fixtureBodyRequests", answer: { value: 0 } },
    ],
  },
  {
    name: "editing a returned network log cannot change the retained observations",
    page: "net-body.html",
    steps: [
      { op: "wait", args: [null, { text: "done" }] },
      { pageEval: `(() => {
        const observe = Object.getOwnPropertyDescriptor(window.fetch, '__safariHarnessObserve').value;
        const first = observe('net', 'read');
        const request = first.entries[0].request;
        const expected = first.entries[0].url;
        first.entries[0].url = 'fixture-only';
        first.entries.length = 0;
        const later = observe('net', 'read');
        return { retained: later.entries.find(row => row.request === request).url === expected, untrusted: later.untrusted };
      })()`, answer: { value: { retained: true, untrusted: true } } },
    ],
  },
  {
    name: "frame binding never sends document proofs through page messages",
    page: "extension-trust-frame.html",
    frames: 1,
    steps: [
      { op: "snapshot", answer: { value: { snapshot: '[1] iframe "Child" @@frame:<frame.html>@@' } } },
      { pageEval: "window.fixtureMessages", answer: { value: [] } },
      { op: "locate", frame: "frame.html", args: ["Frame button"], answer: { value: { x: expect.any(Number), y: expect.any(Number), innerWidth: 1280, innerHeight: 800 } } },
      { pageEval: "window.fixtureMessages", answer: { value: [] } },
    ],
  },
  {
    name: "an isolated fetch never inherits the page's Authorization header",
    page: server.url.href,
    steps: [
      { op: "wait", args: [null, { text: "Ready" }] },
      { op: "fetch", args: [new URL("/echo", server.url).href], answer: { value: { status: 200, text: '{"authorization":null}' } } },
    ],
  },
  {
    name: "stopping capture drops requests that finish after the stop",
    page: "blank.html",
    steps: [{
      pageEval: `(async () => {
        const observe = Object.getOwnPropertyDescriptor(window.fetch, '__safariHarnessObserve').value;
        observe('net', 'start');
        const response = fetch('data:text/plain,fixture-later');
        observe('net', 'stop');
        await (await response).text();
        return observe('net', 'read');
      })()`,
      answer: { value: { entries: [], untrusted: true } },
    }],
  },
  {
    name: "stopping console capture clears the retained lines",
    page: "blank.html",
    steps: [{
      pageEval: `(() => {
        const observe = Object.getOwnPropertyDescriptor(window.fetch, '__safariHarnessObserve').value;
        observe('console', 'start');
        console.log('Fixture line');
        const recorded = observe('console', 'read').entries.map(row => row.text);
        observe('console', 'stop');
        return { recorded, after: observe('console', 'read').entries };
      })()`,
      answer: { value: { recorded: ["Fixture line"], after: [] } },
    }],
  },
  {
    name: "a click reports unavailable pending-request evidence rather than claiming idle",
    page: "blank.html",
    steps: [
      { pageEval: `document.body.innerHTML = '<button>Review</button>'` },
      { op: "click", args: ["Review"], answer: { value: { ok: true, receipt: { pending: null } } } },
    ],
  },
  {
    name: "frame placement refuses CSS zoom instead of returning unscaled coordinates",
    page: "extension-trust-frame.html",
    frames: 1,
    steps: [
      { pageEval: "document.querySelector('iframe').style.zoom = '2'" },
      { op: "locate", frame: "frame.html", args: ["Frame button"], answer: { error: "could not place this frame on the page" } },
    ],
  },
  {
    name: "frame placement independently checks whether the parent covers the target",
    page: "extension-trust-frame.html",
    frames: 1,
    steps: [
      { pageEval: `(() => { document.body.insertAdjacentHTML('beforeend', '<div style="position:fixed;inset:0;z-index:999;background:white">Cover</div>'); return true; })()` },
      { op: "locate", frame: "frame.html", args: ["Frame button"], answer: { error: "could not place this frame on the page" } },
    ],
  },
];
benchRows("extension trust boundaries", rows);
