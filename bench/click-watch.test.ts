import { afterAll, expect } from "bun:test";
import { basename, join } from "node:path";
import { benchRows } from "./bench.ts";

// Serves click-late.html, with what it loads late: ?ms= holds a response
// back, and the socket answers 600 ms after each message. The delays are
// real because the watch under test runs on the web view's own clock.
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req, srv) {
    const url = new URL(req.url);
    if (url.pathname === "/socket") return srv.upgrade(req) ? undefined : new Response(null, { status: 400 });
    await Bun.sleep(Number(url.searchParams.get("ms") ?? 0));
    if (url.pathname === "/chunk.js") return new Response("out.textContent = 'Chunk ran after 800 ms';", { headers: { "content-type": "text/javascript" } });
    if (url.pathname === "/image") return new Response(null, { status: 404 });
    return new Response(Bun.file(join(import.meta.dir, "fixtures", basename(url.pathname))));
  },
  websocket: {
    async message(ws, message) {
      await Bun.sleep(600);
      ws.send(String(message));
    },
  },
});
afterAll(() => server.stop(true));

const page = `http://127.0.0.1:${server.port}/click-late.html`;
const drew = (said: string) => ({ value: { receipt: { changed: 1, said: [said] } } });

benchRows("a click's watch", [
  {
    // Watched the 2 s a slow page gets, the click would not answer in time.
    name: "a click that changes nothing on a page with nothing out answers well inside 2 s",
    page,
    steps: [{ op: "click", args: ["Nothing"], timeout: 1200, answer: { value: { receipt: { added: 0, removed: 0, changed: 0, said: [] } } } }],
  },
  {
    name: "a click whose page draws from a timer 800 ms later reports the drawing, not none",
    page,
    steps: [{ op: "click", args: ["Late 800"], answer: drew("Changed after 800 ms") }],
  },
  {
    name: "a click whose page draws from an interval 700 ms later reports the drawing",
    page,
    steps: [{ op: "click", args: ["Poll"], answer: drew("Polled after 700 ms") }],
  },
  {
    name: "a click whose page draws from a script it put in, loaded 800 ms later, reports the drawing",
    page,
    steps: [{ op: "click", args: ["Chunk"], answer: drew("Chunk ran after 800 ms") }],
  },
  {
    name: "a click whose page draws once an image it asked for fails 800 ms later reports the drawing",
    page,
    steps: [{ op: "click", args: ["Image"], answer: drew("Image came after 800 ms") }],
  },
  {
    name: "a click whose page draws a WebSocket answer 600 ms later reports the drawing",
    page,
    steps: [
      { pageEval: `socket.readyState === WebSocket.OPEN || new Promise((resolve, reject) => {
        socket.addEventListener("open", () => resolve(true), { once: true });
        socket.addEventListener("error", () => reject(new Error("fixture could not connect")), { once: true });
      })`, answer: { value: true } },
      { op: "click", args: ["Socket"], answer: drew("Socket answered after 600 ms") },
    ],
  },
  {
    name: "a page whose world cannot tell its timers keeps the 2 s and reports a drawing 800 ms later",
    page: `${page}#old`,
    steps: [{ op: "click", args: ["Late 800"], answer: drew("Changed after 800 ms") }],
  },
  {
    name: "a click releases both image listeners when its receipt is returned",
    page,
    steps: [{ op: "eval", timeout: 3000, args: [`(async () => {
      const added = HTMLImageElement.prototype.addEventListener;
      const imageListeners = [];
      HTMLImageElement.prototype.addEventListener = function (type, fn, options) {
        if (type === "load" || type === "error") imageListeners.push({ type, signal: options?.signal });
        return added.call(this, type, fn, options);
      };
      try {
        const button = document.createElement("button");
        button.textContent = "Load image into page";
        button.onclick = () => {
          const img = document.createElement("img");
          img.setAttribute("src", "/image?ms=100");
          document.body.append(img);
        };
        document.body.append(button);
        const reply = await window.__safariHarnessRun({ op: "click", args: ["Load image into page"] });
        return { ok: reply.value.ok, live: imageListeners.filter(({ signal }) => !signal?.aborted).length, events: imageListeners.map(({ type }) => type).sort() };
      } finally { HTMLImageElement.prototype.addEventListener = added; }
    })()`], answer: { value: { result: { ok: true, live: 0, events: ["error", "load"] } } } }],
  },
  {
    name: "an action watches each shadow root once and hears changes inside a root attached to an existing host",
    page,
    steps: [{ op: "eval", timeout: 3000, args: [`(async () => {
      const body = document.body;
      const existing = body.appendChild(document.createElement("div")).attachShadow({ mode: "open" });
      const attachedLater = body.appendChild(document.createElement("div"));
      const button = body.appendChild(document.createElement("button"));
      button.textContent = "Show deferred result";
      const observe = MutationObserver.prototype.observe;
      let late;
      let showResult;
      const watched = new Map();
      MutationObserver.prototype.observe = function (target, options) {
        const result = observe.call(this, target, options);
        if (target === existing || target === late) {
          watched.set(target, (watched.get(target) || 0) + 1);
          if (target === late && watched.get(target) === 1) queueMicrotask(showResult);
        }
        return result;
      };
      button.onclick = () => {
        late = attachedLater.attachShadow({ mode: "open" });
        const out = late.appendChild(document.createElement("p"));
        showResult = () => { out.textContent = "Result inside the deferred root"; };
        button.setAttribute("aria-expanded", "true");
      };
      try {
        const { value } = await window.__safariHarnessRun({ op: "click", args: ["Show deferred result"] });
        return { existing: watched.get(existing), late: watched.get(late), said: value.receipt.said };
      } finally { MutationObserver.prototype.observe = observe; }
    })()`], answer: { value: { result: { existing: 1, late: 1, said: ["Result inside the deferred root"] } } } }],
  },
  {
    name: "completing a hover does not disarm another action's pending dialog",
    page,
    steps: [
      { pageEval: `(() => {
        const button = document.createElement("button");
        button.id = "asks";
        button.textContent = "Ask confirmation";
        button.onclick = () => {
          window.addEventListener("test-ask", () => window.confirm("Leave this page?"), { once: true });
        };
        document.body.append(button);
        return true;
      })()`, answer: { value: true } },
      { op: "eval", timeout: 3000, args: [`(async () => {
        const run = (op, ...args) => window.__safariHarnessRun({ id: op, op, args });
        const waiting = run("click", "#asks");
        await run("hover", "#asks");
        window.dispatchEvent(new Event("test-ask"));
        return (await waiting).value.dialogs;
      })()`], answer: { value: { result: [expect.objectContaining({ type: "confirm", message: "Leave this page?", answer: false })] } } },
    ],
  },
  {
    name: "a click reports its confirmation after older dialogs fill the history",
    page,
    steps: [
      { pageEval: `(() => {
        const fill = document.body.appendChild(document.createElement("button"));
        fill.textContent = "Fill past dialog history";
        fill.onclick = () => { for (let i = 0; i < 50; i++) window.confirm("Earlier confirmation"); };
        const latest = document.body.appendChild(document.createElement("button"));
        latest.textContent = "Ask again";
        latest.onclick = () => window.confirm("This action only");
        return true;
      })()`, answer: { value: true } },
      { op: "click", args: ["Fill past dialog history"] },
      { op: "click", args: ["Ask again"], answer: { value: {
        dialogs: [expect.objectContaining({ type: "confirm", message: "This action only", answer: false })],
        receipt: { dialog: null },
      } } },
      { pageEval: `(() => {
        const visible = document.body.appendChild(document.createElement("button"));
        visible.textContent = "Show a dialog in the document";
        visible.onclick = () => {
          const dialog = document.body.appendChild(document.createElement("dialog"));
          dialog.setAttribute("aria-label", "Shipping details");
          dialog.showModal();
        };
        return true;
      })()`, answer: { value: true } },
      { op: "click", args: ["Show a dialog in the document"], answer: { value: {
        receipt: { dialog: 'dialog "Shipping details"' },
      } } },
    ],
  },
]);
