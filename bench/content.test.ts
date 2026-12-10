import { expect } from "bun:test";
import { PROBE } from "../daemon/challenge.ts";
import { COLLECT as bingCollector } from "../daemon/sites/bing-search.ts";
import { COLLECT as googleCollector } from "../daemon/sites/google-search.ts";
import { benchRows, type Row } from "./bench.ts";

// net-body.html's two response bodies, and how the request log names each:
// its address's first 500 characters, and the page's stopped clock.
const SMALL_BODY = "small-" + "s".repeat(5000);
const LARGE_BODY = "large-" + "l".repeat(100_000);
const loggedAs = (body: string) => ({ url: `data:text/plain,${body}`, t: 1000 });

// A search result's snippet past the 600 characters collectors once kept.
const LONG_SNIPPET = Array.from({ length: 40 }, (_, i) => `Sentence ${i} of a long result snippet.`).join(" ");

// long.html's text.
const LONG = Array.from({ length: 3000 }, (_, i) => `Line ${i + 1} of the long page.`).join(" ");

function fillArgs(form: "login" | "code" | "change", op: string, args: unknown[], override = {}) {
  return [`window.__safariHarnessRun({ op: ${JSON.stringify(op)}, args: [{ ...window.__safariHarnessProbe.${form}(), ...${JSON.stringify(override)} }, ...${JSON.stringify(args)}] }).then(({ error, failure, value }) => error ? { error, failure } : value)`];
}

// Counts, in content.js's world, the names it reads from here on: it reads
// a link's name from the link's innerText.
const COUNT_NAMES = `(() => {
  const d = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "innerText");
  window.__names = 0;
  Object.defineProperty(HTMLElement.prototype, "innerText", { ...d, get() { window.__names++; return d.get.call(this); } });
  return true;
})()`;

// content.js as it answers in Safari's WebKit, one page per behavior in
// bench/fixtures. Refs count from 1 in each fresh page; a comment on a
// setup snapshot names the refs the steps after it use.

const COUNT_PSEUDOS = `(() => {
  const read = window.getComputedStyle;
  window.__pseudos = 0;
  window.getComputedStyle = (el, pseudo) => {
    if (pseudo) window.__pseudos++;
    return read(el, pseudo);
  };
  return true;
})()`;
benchRows("content.js in WebKit", [
  {
    name: "typing waits for the page to keep the text without observing unrelated mutations",
    page: "type.html",
    steps: [
      { op: "snapshot" },
      { op: "eval", args: [`(() => {
        const Observer = window.MutationObserver;
        window.typeObservers = 0;
        window.MutationObserver = class extends Observer {
          constructor(callback) { super(callback); ++window.typeObservers; }
        };
        return true;
      })()`] },
      { op: "type", args: ["1", "Typed by the fixture", {}], answer: { value: { ok: true, kept: true } } },
      { op: "eval", args: ["window.typeObservers"], answer: { value: { result: 0 } } },
    ],
  },
  {
    name: "event-driven waits distinguish a hidden locator and an unfinished document from a match",
    page: "blank.html",
    steps: [{
      op: "eval", args: [`(async () => {
        const run = (op, args) => window.__safariHarnessRun({op, args}).then((reply) => reply.value);
        const button = document.createElement("button");
        button.textContent = "Continue";
        button.style.display = "none";
        document.body.append(button);
        let state = "interactive";
        Object.defineProperty(document, "readyState", { configurable: true, get: () => state });
        const before = async (spec, id) => {
          const pending = run("wait", [null, spec, id]);
          await run("waitStop", [id]);
          return (await pending).found;
        };
        const hidden = await before({visible: "button"}, "hidden");
        const loading = await before({ready: true}, "loading");
        const visible = run("wait", [null, {visible: "button"}, "visible"]);
        const ready = run("wait", [null, {ready: true}, "ready"]);
        button.style.display = "block";
        const drawn = (await visible).found;
        state = "complete";
        document.dispatchEvent(new Event("readystatechange"));
        return { hidden, loading, drawn, ready: (await ready).found };
      })()`], answer: { value: { result: { hidden: false, loading: false, drawn: true, ready: true } } },
    }],
  },
  {
    name: "an isolated eval reports the document before its script changes the title",
    page: "blank.html",
    steps: [
      { op: "eval", args: ["(document.title = 'Original fixture', true)"] },
      { op: "eval", args: ["(document.title = '404 - Not Found', 17)", false, true],
        answer: { value: { result: 17, evalSource: { url: expect.stringContaining("blank.html"), title: "Original fixture" } } } },
      { op: "tabInfo", answer: { value: { title: "404 - Not Found" } } },
    ],
  },
  {
    name: "snapshot and lookalike reads do not walk sibling paths for fingerprints",
    page: "blank.html",
    steps: [
      { op: "eval", args: [`(() => {
        document.body.innerHTML = '<div id="controls"><button>Red</button><button>Blue</button><button>Green</button></div>';
        const sibling = Object.getOwnPropertyDescriptor(Element.prototype, "previousElementSibling");
        window.__fingerprintSiblingReads = 0;
        Object.defineProperty(Element.prototype, "previousElementSibling", {
          ...sibling,
          get() { window.__fingerprintSiblingReads++; return sibling.get.call(this); }
        });
        return true;
      })()`], answer: { value: { ok: true, result: true } } },
      { op: "snapshot", answer: { value: { snapshot: '[1] button "Red"\n[2] button "Blue"\n[3] button "Green"' } } },
      { op: "lookalikes", args: [{ role: "button", name: "Green", tag: "button" }], answer: { value: [expect.objectContaining({ ref: "3", name: "Green" })] } },
      { op: "eval", args: ["window.__fingerprintSiblingReads"], answer: { value: { ok: true, result: 0 } } },
    ],
  },
  {
    name: "snapshot fingerprints reuse names and still count a hidden lookalike",
    page: "blank.html",
    steps: [
      { op: "eval", args: [`(() => {
        document.body.innerHTML = '<button aria-label="Archive"></button><button aria-label="Save"></button><button aria-label="Save" hidden></button>';
        const controls = [...document.querySelectorAll("button")];
        window.controlNameReads = [0, 0, 0];
        const attr = Element.prototype.getAttribute;
        Element.prototype.getAttribute = function (name) {
          if (name === "aria-label") {
            const at = controls.indexOf(this);
            if (at !== -1) window.controlNameReads[at]++;
          }
          return attr.call(this, name);
        };
        return true;
      })()`], answer: { value: { ok: true, result: true } } },
      { op: "snapshot", answer: { value: { snapshot: '[1] button "Archive"\n[2] button "Save"',
        fingerprints: { "1": { count: 1 }, "2": { count: 2 } } } } },
      { op: "eval", args: ["window.controlNameReads"], answer: { value: { result: [1, 1, 1] } } },
    ],
  },
  {
    name: "the page receipt leaves out native sends that did not start",
    page: "type.html",
    steps: [
      { pageEval: `(() => {
        const req = new XMLHttpRequest();
        req.open("GET", location.href);
        let xhr, websocket;
        try { req.send(Symbol("not a request body")); } catch (e) { xhr = e.name; }
        const socket = new WebSocket("ws://127.0.0.1:1/");
        try { socket.send("synthetic text"); } catch (e) { websocket = e.name; }
        socket.close();
        socket.send("discarded while closing");
        let receipt;
        document.addEventListener("__sh_receipt_answer", e => { receipt = JSON.parse(e.detail); }, { once: true });
        document.dispatchEvent(new CustomEvent("__sh_receipt_ask", { detail: '{"since":0}' }));
        return { xhr, websocket, pending: receipt.pending, loads: receipt.loads };
      })()`, answer: { value: { xhr: "TypeError", websocket: "InvalidStateError", pending: [], loads: 0 } } },
    ],
  },
  {
    name: "capture scans generated text only when there is a secret and it needs a mask",
    page: "type.html",
    steps: [
      { op: "eval", args: [COUNT_PSEUDOS] },
      { op: "capturePrivacy", args: ["plain", "start"], answer: { value: { ok: true } } },
      { op: "capturePrivacy", args: ["plain", "prepare"], answer: { value: { masked: 0 } } },
      { op: "capturePrivacy", args: ["plain", "check"], answer: { value: { ok: true } } },
      { op: "eval", args: ["window.__pseudos"], answer: { value: { result: 0 } } },
      { op: "capturePrivacy", args: ["plain", "restore"], answer: { value: { ok: true } } },
      { pageEval: `document.title = 'fixture-word'; document.body.insertAdjacentHTML('beforeend', '<input type="password" value="fixture-word"><i id="pseudo"></i><style>#pseudo::before{content:"fixture-word"}</style>'); true`, answer: { value: null } },
      { op: "capturePrivacy", args: ["private", "start"], answer: { value: { source: { title: "..." } } } },
      { op: "eval", args: ["window.__pseudos"], answer: { value: { result: 0 } } },
      { op: "capturePrivacy", args: ["private", "prepare"], answer: { value: { masked: 2, regions: [{ x: 0, y: 0, width: expect.any(Number), height: expect.any(Number) }, expect.any(Object)] } } },
      { op: "capturePrivacy", args: ["private", "check"], answer: { value: { ok: true } } },
      { op: "eval", args: ["window.__pseudos > 0"], answer: { value: { result: true } } },
      { op: "capturePrivacy", args: ["private", "restore"], answer: { value: { ok: true } } },
    ],
  },
  {
    name: "a hidden borrowed receipt uses one bounded clock subscription without running page timers",
    page: "type.html#bench-borrowed",
    steps: [
      { op: "eval", args: [`(() => {
        Object.defineProperty(document, "hidden", { configurable: true, value: true });
        window.__watchProof = { channels: 0, opened: [], closed: 0, pageTicks: 0 };
        document.addEventListener("__sh_tick", () => window.__watchProof.pageTicks++);
        window.MessageChannel = new Proxy(MessageChannel, { construct(target, args) { window.__watchProof.channels++; return Reflect.construct(target, args); } });
        browser.runtime.connect = ({ name }) => {
          window.__watchProof.opened.push(name);
          return { onMessage: { addListener: () => {} }, onDisconnect: { addListener: () => {} }, disconnect() { window.__watchProof.closed++; } };
        };
        return true;
      })()`] },
      { op: "type", args: ["input", "Fixture name"], answer: { value: { ok: true } } },
      { op: "eval", args: ["window.__watchProof"], answer: { value: { result: { channels: 0, opened: ["deadline"], closed: 1, pageTicks: 0 } } } },
    ],
  },
  {
    name: "a snapshot excludes text that is not yet visibly drawn",
    page: "hidden.html",
    steps: [{ op: "snapshot", answer: { value: { snapshot: "This sentence is shown on the page." } } }],
  },
  {
    name: "a text target that begins an element's longer text names the innermost element holding it, as Playwright's getByText does",
    page: "hidden.html",
    steps: [{ op: "element", args: ["This sentence is shown", "text"], answer: { value: { value: "This sentence is shown on the page." } } }],
  },
  {
    name: "a text= target names the element with that text even when it is digits, which alone name a ref",
    page: "numbers.html",
    steps: [
      { op: "snapshot" }, // [1] the listbox, [2] 10 ... [7] 15 ... [15] 23
      { op: "element", args: ["text=15", "text"], answer: { value: { value: "15" } } },
      { op: "element", args: ["15", "text"], answer: { value: { value: "23" } } },
    ],
  },
  {
    name: "a target's nth match counts a selector's matches in page order, shown or not, and from the end when negative",
    page: "nth.html",
    steps: [
      { op: "element", args: ["input[type=radio] >> nth=2", "attr", "value"], answer: { value: { value: "5pm" } } },
      { op: "element", args: [".item >> nth=-1", "text"], answer: { value: { value: "Three" } } },
      { op: "element", args: [".price", "count"], answer: { value: { value: 4 } } },
      { op: "element", args: [".item >> nth=3", "text"], answer: { error: "nothing on the page matches .item >> nth=3" } },
    ],
  },
  {
    name: "a text target's matches are the shown controls of that name, so its count counts them and nth clicks the one in that place",
    page: "nth.html",
    steps: [
      { op: "element", args: ["See price", "count"], answer: { value: { value: 3 } } },
      { op: "click", args: ["See price >> nth=1"] },
      { op: "extract", answer: { value: { text: expect.stringContaining("Pressed price 2") } } },
    ],
  },
  {
    name: "texts answers every match's textContent and innerTexts every match's shown text, in page order",
    page: "nth.html",
    steps: [
      { op: "element", args: [".item", "texts"], answer: { value: { value: ["One", "Two (sold out)", "Three"] } } },
      { op: "element", args: [".item", "innerTexts"], answer: { value: { value: ["One", "Two", "Three"] } } },
    ],
  },
  {
    name: "a snapshot that keeps hidden text still leaves out script, style, and noscript source",
    page: "source.html",
    steps: [{ op: "snapshot", args: [{ showHidden: true }], answer: { value: { snapshot: "Shown text. · Collapsed menu text." } } }],
  },
  {
    name: "a snapshot leaves out words no one sees, keeps a shown child of a hidden wrapper, and names a control by its screen-reader label",
    page: "unseen.html",
    steps: [{ op: "snapshot", answer: { value: { snapshot: 'Workspace shown inside a hidden wrapper.\nh2 "Gradient heading"\n[1] button "Close dialog"\nShown words.' } } }],
  },
  {
    name: "extract leaves out words no one sees and keeps a shown child of a hidden wrapper",
    page: "unseen.html",
    steps: [{ op: "extract", answer: { value: { text: "Workspace shown inside a hidden wrapper.\n\nGradient heading\n\nShown words." } } }],
  },
  {
    name: "a snapshot reads open shadow roots, with slotted text where its slot is drawn",
    page: "shadow.html",
    steps: [{ op: "snapshot", answer: { value: { snapshot: 'h2 "Ada Lovelace"\n[1] button "Follow"' } } }],
  },
  {
    name: "a snapshot reads nested slot fallbacks and assigned controls once",
    page: "shadow.html",
    steps: [
      { pageEval: `(() => {
        const host = document.createElement("section");
        host.innerHTML = '<button slot="action">Continue</button>';
        host.attachShadow({ mode: "open" }).innerHTML =
          '<slot name="absent"><p>Fallback words</p><slot name="action"><button>Unused fallback</button></slot></slot>';
        document.body.replaceChildren(host);
        return true;
      })()`, answer: { value: true } },
      { op: "snapshot", answer: { value: { snapshot: 'Fallback words\n[1] button "Continue"' } } },
    ],
  },
  {
    name: "a nested shadow control can be clicked with one check of each unrelated host per pass",
    page: "shadow.html",
    steps: [
      { op: "eval", args: [`(() => {
        const spare = document.createElement("div");
        const outer = document.createElement("section");
        const inner = document.createElement("section");
        const button = document.createElement("button");
        button.id = "nested-continue";
        button.textContent = "Continue";
        button.onclick = () => { document.body.dataset.clicked = "yes"; };
        outer.attachShadow({ mode: "open" }).append(inner);
        inner.attachShadow({ mode: "open" }).append(button);
        document.body.replaceChildren(spare, outer);
        window.hostReads = 0;
        Object.defineProperty(spare, "shadowRoot", { get() { window.hostReads++; return null; } });
        return true;
      })()`], answer: { value: { result: true } } },
      { op: "click", args: ["#nested-continue", { noWaitAfter: true }], answer: { value: { ok: true } } },
      { op: "eval", args: ["[document.body.dataset.clicked, window.hostReads]"], answer: { value: { result: ["yes", 2] } } },
    ],
  },
  {
    name: "a snapshot names an image-only link by its picture's label, past an icon whose label is empty",
    page: "icon-links.html",
    steps: [{ op: "snapshot", answer: { value: { snapshot: '[1] link "Cart"\n[2] link "Help"' } } }],
  },
  {
    name: "interactive snapshots spend their line budget on controls, not preceding prose or unbound labels",
    page: "blank.html",
    steps: [
      { pageEval: "(document.body.innerHTML = '<h1>Some prose</h1>' + '<p>More background information.</p>'.repeat(30) + '<label>Unbound label</label><div role=\"spinbutton\" aria-label=\"Guests\"></div><button>Continue</button>', true)" },
      { op: "snapshot", args: [{ maxNodes: 2, interactive: true }], answer: { value: { nodes: 2, truncated: false, snapshot: expect.stringMatching(/^\[1\] spinbutton "Guests"[^\n]*\n\[2\] button "Continue"$/) } } },
    ],
  },
  {
    name: "a required-field asterisk does not duplicate the field's name in the snapshot",
    page: "blank.html",
    steps: [
      { pageEval: "(document.body.innerHTML = '<label for=\"email\">Email *</label><input id=\"email\" aria-label=\"Email\" required>', true)" },
      { op: "snapshot", answer: { value: { nodes: 1, snapshot: expect.stringMatching(/^\[1\] textbox "Email"(?: \{.*\})?$/) } } },
    ],
  },
  {
    name: "a fetch cut at maxBytes says how long the whole text was",
    page: "hidden.html",
    steps: [{ op: "fetch", args: [`data:text/plain,${"x".repeat(100_006)}`, { maxBytes: 50_000 }], answer: { value: { truncated: true, total: 100_006 } } }],
  },
  // Safari's side of this, a census lost to a microtask in the middle of a
  // read, is checked live (scripts/check-live.ts): this web view runs none
  // there.
  {
    name: "a snapshot reads each link's name once, not once for each ref it prints",
    page: "many-links.html",
    steps: [
      { op: "eval", args: [COUNT_NAMES], answer: { value: { ok: true, result: true } } },
      { op: "snapshot", args: [{ maxNodes: 100 }], answer: { value: { nodes: 100 } } },
      { op: "eval", args: ["Math.round(window.__names / 2000)"], answer: { value: { ok: true, result: 1 } } },
    ],
  },
  {
    name: "a snapshot gives each field's state, and a password field's value never; a label prints no line of its own over its field",
    page: "form.html",
    steps: [{
      op: "snapshot",
      answer: {
        value: {
          snapshot: [
            '[1] textbox "Email" {value="ada@example.com"}',
            '[2] textbox "Password" {filled}',
            '[3] checkbox "Remember me" {checked}',
            '[4] combobox "Plan" {value="Pro", options=["Free","Pro"]}',
            '[5] button "Sign in"',
          ].join("\n"),
        },
      },
    }],
  },
  {
    name: "a label keeps its line over a field no one sees, as the label is what a person clicks",
    page: "styled-checkbox.html",
    steps: [{ op: "snapshot", answer: { value: { snapshot: '[1] label "Accept terms"\n  [2] checkbox "Accept terms"\n[3] label "Share data"\n  [4] checkbox "Share data"\n[5] checkbox "Newsletter"' } } }],
  },
  {
    name: "a radio drawn transparent inside the label a person clicks prints under it with its state, so a query for radios finds every one of a group",
    page: "labelled-controls.html",
    steps: [{
      op: "snapshot",
      args: [{ query: "radio" }],
      answer: {
        value: {
          snapshot: [
            '[1] radio "Email address" {value="0"}',
            '[2] radio "Mobile number" {checked, value="1"}',
            '[3] radio "Add mobile number or email" {value="2"}',
            '[4] radio "One time" {checked, value="once"}',
            '[5] radio "Repeating"',
            '[6] radio "Standard"',
            '[7] radio "Instant" {checked}',
          ].join("\n"),
        },
      },
    }],
  },
  {
    name: "a box named by a label elsewhere that opens a list prints the choice it shows as its value, on its own line",
    page: "labelled-controls.html",
    steps: [{ op: "snapshot", args: [{ query: "Sell in|Order type" }], answer: { value: { snapshot: '[1] label "Sell in"\n[2] combobox "Sell in" {value="Dollars"}\nOrder type\n[3] button "Order type" {value="Market order"}' } } }],
  },
  {
    name: "a combobox wrapping its input and its list shows no choice of its own, not its options' text run together",
    page: "labelled-controls.html",
    steps: [{ op: "snapshot", args: [{ query: "Fruit" }], answer: { value: { snapshot: 'Fruit\n[1] combobox "Fruit" {expanded}\n[2] textbox "Fruit"' } } }],
  },
  {
    name: "a click on the ref of a radio its label draws clicks that label and checks the radio, in one call",
    page: "labelled-controls.html",
    steps: [
      { op: "snapshot", args: [{ query: "radio" }] }, // [1] radio "Email address"
      { op: "click", args: ["1"], answer: { value: { ok: true } } },
      { op: "eval", args: ["document.getElementById('radio_0').checked"], answer: { value: { ok: true, result: true } } },
    ],
  },
  {
    name: "a radio named only by its group keeps its value, which alone tells it from the others",
    page: "radio-values.html",
    steps: [{ op: "snapshot", answer: { value: { snapshot: 'Size\n[1] radio "size" {value="s"}\n[2] radio "size" {value="m"}\n[3] radio "Pro plan"' } } }],
  },
  {
    name: "a new password fills a form that shows it as text, into the field marked new-password and the repeat field named so",
    page: "shown-password.html",
    steps: [
      { op: "eval", args: fillArgs("change", "fillNewPassword", [null, "correct horse"]), answer: { value: { result: { ok: true, filled: ["new password", "confirm password"] } } } },
      { op: "click", args: ["Change password"] },
      { op: "extract", answer: { value: { text: expect.stringContaining("Password changed") } } },
    ],
  },
  {
    name: "password change receipts distinguish acceptance, rejection, and a general reset heading",
    page: "shown-password.html",
    steps: [
      { op: "eval", args: ["window.__safariHarnessProbe.change()"], answer: { value: { result: { changeReceipt: true, fresh: 2 } } } },
      { op: "eval", args: ["(() => { document.body.innerText = 'Password reset'; return window.__safariHarnessProbe.change().outcome ?? null; })()"], answer: { value: { result: null } } },
      { op: "eval", args: ["(() => { document.body.innerText = 'Password Change Completed'; return window.__safariHarnessProbe.change(); })()"], answer: { value: { result: { changeReceipt: true, fresh: 0, outcome: "accepted" } } } },
      { op: "eval", args: ["(() => { document.body.innerText = 'Password could not be changed'; return window.__safariHarnessProbe.change().outcome; })()"], answer: { value: { result: "rejected" } } },
    ],
  },
  {
    name: "a new password fills a reset form whose only marked field is the repeat, into the unmarked field before it too",
    page: "repeat-only.html",
    steps: [
      { op: "eval", args: fillArgs("change", "fillNewPassword", [null, "correct horse"]), answer: { value: { result: { ok: true, filled: ["new password", "confirm password"] } } } },
      { op: "click", args: ["Reset password"] },
      { op: "extract", answer: { value: { text: expect.stringContaining("Password reset") } } },
    ],
  },
  {
    name: "a new password fills a lone field that only its placeholder calls new",
    page: "new-password-placeholder.html",
    steps: [
      { op: "eval", args: fillArgs("change", "fillNewPassword", [null, "correct horse"]), answer: { value: { result: { ok: true, filled: ["new password"] } } } },
      { op: "click", args: ["Save"] },
      { op: "extract", answer: { value: { text: expect.stringContaining("New password saved") } } },
    ],
  },
  {
    name: "a login fills the login form, not a sign-up form before it whose repeat password is unmarked",
    page: "signup-login.html",
    steps: [
      { op: "eval", args: fillArgs("login", "fillLogin", ["ada@example.com", "hunter2"]), answer: { value: { result: { ok: true, filled: ["username", "password"] } } } },
      { op: "click", args: ["Sign in"] },
      { op: "extract", answer: { value: { text: expect.stringContaining("Signed in as ada@example.com") } } },
    ],
  },
  {
    name: "a login fills a form that takes each field's value only as it loses focus, as Angular's updateOn blur does",
    page: "blur-login.html",
    steps: [
      { op: "eval", args: fillArgs("login", "fillLogin", ["aktanazat", "hunter2"]), answer: { value: { result: { ok: true, filled: ["username", "password"] } } } },
      { op: "click", args: ["Sign In"] },
      { op: "extract", answer: { value: { text: expect.stringContaining("Signed in as aktanazat") } } },
    ],
  },
  ...[{ origin: "https://different.example.test" }, { document: "old-fixture-document" }].map((target) => ({
    name: `a fill refuses a mismatched ${Object.keys(target)[0]} before editing the field`,
    page: "signup-login.html",
    steps: [
      { op: "eval", args: fillArgs("login", "fillLogin", ["test@example.com", "sample"], target), answer: { value: { result: { failure: { code: "stale_view", effect: "none" } } } } },
      { op: "eval", args: ["[...document.querySelectorAll('input')].every(field => field.value === '')"], answer: { value: { result: true } } },
    ],
  })),
  {
    name: "a code typed as a secret into the first of six digit boxes with no length limit goes one digit to a box, and no box shows its digit",
    page: "digit-boxes.html",
    steps: [
      { op: "snapshot" }, // [1] Digit 1 of 6
      { op: "type", args: ["1", "402913", { secret: true }], answer: { value: { ok: true, kept: true } } },
      { op: "snapshot", answer: { value: { snapshot: expect.not.stringContaining("value=") } } },
      { op: "click", args: ["Submit"] },
      { op: "extract", answer: { value: { text: expect.stringContaining("Code accepted") } } },
    ],
  },
  {
    name: "a code typed as a secret into the first of six one-character boxes goes one digit to a box",
    page: "code-boxes.html",
    steps: [
      { op: "snapshot" }, // [1] Digit 1 of 6
      { op: "type", args: ["1", "402913", { secret: true }], answer: { value: { ok: true, kept: true } } },
      { op: "click", args: ["Submit"] },
      { op: "extract", answer: { value: { text: expect.stringContaining("Code accepted") } } },
    ],
  },
  {
    name: "a code field marked one-time-code and drawn transparent over its digit boxes is found and filled",
    page: "code-overlay.html",
    steps: [
      { op: "eval", args: ["window.__safariHarnessProbe.code()"], answer: { value: { ok: true, result: { found: true } } } },
      { op: "eval", args: fillArgs("code", "fillCode", ["402913"]), answer: { value: { result: { ok: true, filled: ["code"] } } } },
      { op: "click", args: ["Verify"] },
      { op: "extract", answer: { value: { text: expect.stringContaining("Code accepted") } } },
    ],
  },
  {
    name: "a shown code field is filled in place of a marked one faded out before it",
    page: "code-faded-panel.html",
    steps: [
      { op: "eval", args: fillArgs("code", "fillCode", ["402913"]), answer: { value: { result: { ok: true, filled: ["code"] } } } },
      { op: "click", args: ["Verify"] },
      { op: "extract", answer: { value: { text: expect.stringContaining("Code accepted") } } },
    ],
  },
  {
    name: "a code typed as a secret is cut from what the page answers, where the page repeats it in the field's name and its text, and a longer number holding its digits stays whole",
    page: "echo-code.html",
    steps: [
      { op: "snapshot" }, // [2] textbox "Secure Verification Code* required"
      { op: "type", args: ["2", "402913", { secret: true }], answer: { value: { ok: true, kept: true } } },
      { op: "snapshot", answer: { value: { snapshot: expect.not.stringContaining("required 402913") } } },
      { op: "extract", answer: { value: { text: expect.not.stringContaining("required 402913") } } },
      { op: "extract", answer: { value: { text: expect.stringContaining("Case 1402913; balance 402913.50") } } },
    ],
  },
  {
    name: "a field named for a code that holds digits the page put there shows only as filled, its name without them, and a ZIP code and a text area stay readable",
    page: "filled-code.html",
    steps: [
      { op: "snapshot", answer: { value: { snapshot: expect.not.stringContaining("402913") } } },
      { op: "snapshot", answer: { value: { snapshot: expect.stringContaining("95616") } } },
      { op: "snapshot", answer: { value: { snapshot: expect.stringContaining("width=560") } } },
    ],
  },
  {
    name: "complete extract hides a user-filled one-time code echoed in its control label and preserves ordinary control names",
    page: "filled-code.html",
    steps: [
      {
        op: "eval",
        args: [`(() => {
          const code = document.getElementById("code");
          code.autocomplete = "one-time-code";
          code.value = "731692";
          code.setAttribute("aria-label", "Verification code 731692");
          document.getElementById("zip").setAttribute("aria-label", "ZIP code 95616");
          const instruction = document.createElement("p");
          instruction.textContent = "Enter the verification code to continue.";
          document.body.append(instruction);
          return true;
        })()`],
        answer: { value: { ok: true, result: true } },
      },
      {
        op: "extract",
        answer: {
          value: {
            text: "Enter the verification code to continue.",
            controls: [
              { role: "textbox", label: "Verification code ..." },
              { role: "textbox", label: "ZIP code 95616" },
              { role: "textbox", label: "Embed code" },
            ],
          },
        },
      },
    ],
  },
  {
    name: "typing on a label types into the field it labels",
    page: "form.html",
    steps: [
      { op: "type", args: ["form > label:nth-of-type(1)", "grace@example.com"], answer: { value: { ok: true, kept: true } } },
    ],
  },
  {
    name: "select on a label picks from the list it labels",
    page: "form.html",
    steps: [
      { op: "select", args: ["form > label:nth-of-type(4)", "Free"], answer: { value: { ok: true, value: "Free" } } },
    ],
  },
  {
    name: "a snapshot reads a srcdoc frame as part of the page, as Safari runs no script in one",
    page: "srcdoc.html",
    steps: [{ op: "snapshot", answer: { value: { snapshot: '[1] iframe "Inline"\n  Inline frame text\n  [2] button "Inline button"' } } }],
  },
  {
    name: "a snapshot marks an embedded frame with its public routing label",
    page: "frames.html",
    frames: 1,
    steps: [{ op: "snapshot", answer: { value: { snapshot: '[1] iframe "Child" @@frame:<frame.html>@@' } } }],
  },
  {
    name: "the public routing label differs from the embedded document's proof",
    page: "frames.html",
    frames: 1,
    steps: [{
      op: "eval", frame: "frame.html",
      args: ["window.__safariHarnessFrame !== window.__safariHarnessFrameLink && /^[a-f0-9]{32}$/.test(window.__safariHarnessFrame) && /^[a-f0-9]{32}$/.test(window.__safariHarnessFrameLink)"],
      answer: { value: { result: true } },
    }],
  },
  {
    name: "a frame's own copy snapshots its document, its refs carrying the frame's prefix",
    page: "frames.html",
    frames: 1,
    steps: [{ op: "snapshot", args: [{ refPrefix: "f1:" }], frame: "frame.html", answer: { value: { snapshot: '[f1:1] button "Frame button"' } } }],
  },
  // Safari's manifest puts start.js, not content.js, in every frame of
  // every page (11-11): a tab gets content.js once an agent comes to it,
  // its page long loaded.
  {
    name: "a tab no agent works in drops its request log, and says when its page opens a tab",
    page: "popup.html",
    untouched: true,
    steps: [
      { pageEval: "window[Symbol.for('browser-harness.page')].net.on", answer: { value: false } },
      // window.open, then a click on a link to a new tab
      { pageEval: "document.querySelector('button').click(), true" },
      { pageEval: "document.getElementById('newtab').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })), true" },
      { sent: true, answer: { value: [{ load: 1, message: { __safariHarnessStart: 1 } }, { load: 1, message: { __safariHarnessPopup: 1 } }, { load: 1, message: { __safariHarnessPopup: 1, url: "https://example.com/next" } }] } },
    ],
  },
  // Safari runs no script again in a page it puts back from its
  // back-forward cache.
  {
    name: "a page put back from the back-forward cache reports in again while it holds no copy of content.js",
    page: "type.html",
    untouched: true,
    steps: [
      { sent: true, answer: { value: [{ load: 1, message: { __safariHarnessStart: 1 } }] } },
      { pageEval: "dispatchEvent(new PageTransitionEvent('pageshow', { persisted: false })), dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })), true" },
      { sent: true, answer: { value: [{ load: 1, message: { __safariHarnessStart: 1 } }] } },
      { adopt: true },
      { sent: true },
      { pageEval: "dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })), true" },
      { sent: true, answer: { value: [] } },
    ],
  },
  {
    name: "a tab an agent comes to after it loaded gets a copy in each frame, each frame where its parent's snapshot marks it",
    page: "frames.html",
    frames: 1,
    untouched: true,
    steps: [
      { adopt: true },
      { op: "snapshot", answer: { value: { snapshot: '[1] iframe "Child" @@frame:<frame.html>@@' } } },
      { op: "snapshot", args: [{ refPrefix: "f1:" }], frame: "frame.html", answer: { value: { snapshot: '[f1:1] button "Frame button"' } } },
      { op: "click", args: ["Frame button"], frame: "frame.html", answer: { value: { ok: true } } },
    ],
  },
  {
    name: "typing in a tab an agent came to after it loaded gives the page the input it listens for",
    page: "type.html",
    untouched: true,
    steps: [
      { adopt: true },
      { op: "snapshot" }, // [1] Name
      { op: "type", args: ["1", "Ada"], answer: { value: { ok: true, kept: true } } },
      { op: "extract", answer: { value: { text: expect.stringContaining("Page saw Ada") } } },
    ],
  },
  {
    name: "typing into a button or a list is refused as unsent before the control is focused, naming what it is",
    page: "type-button.html",
    steps: [
      { op: "type", args: ["#act", "hello", { noWaitAfter: true }], answer: { error: expect.stringContaining("is a button, not a text field"), failure: { code: "stale_view", effect: "none" } } },
      { op: "type", args: ["#size", "Large", { noWaitAfter: true }], answer: { error: expect.stringContaining("is a select, not a text field"), failure: { code: "stale_view", effect: "none" } } },
      { pageEval: "document.body.dataset.focused ?? 'no'", answer: { value: "no" } },
    ],
  },
  {
    name: "a confirm the page raises as an agent clicks, in a tab it came to after it loaded, is answered and reported",
    page: "confirm.html",
    untouched: true,
    steps: [
      { adopt: true },
      { op: "click", args: ["Delete"], answer: { value: { ok: true, dialogs: [{ type: "confirm", message: "Delete the draft?", answer: false }] } } },
      { op: "extract", answer: { value: { text: expect.stringContaining("Kept") } } },
    ],
  },
  {
    name: "a control that disables on pointerdown reports a partially dispatched click and receives no final click",
    page: "blank.html",
    steps: [
      { pageEval: `(() => {
        document.body.innerHTML = '<button>Start</button><output></output>';
        const button = document.querySelector("button"), status = document.querySelector("output");
        button.addEventListener("pointerdown", () => { status.textContent = "Started"; button.disabled = true; });
        button.addEventListener("click", () => { status.textContent = "Finished"; });
        return true;
      })()` },
      { op: "click", args: ["Start"], answer: { error: expect.stringMatching(/^the click started but did not finish:/), failure: { code: "effect_unknown", effect: "possibly_effected", retryable: false } } },
      { op: "extract", answer: { value: { text: expect.stringContaining("Started") } } },
    ],
  },
  {
    name: "a bot check is named in a tab an agent came to after it loaded",
    page: "aws-waf.html",
    untouched: true,
    steps: [
      { adopt: true },
      { op: "wait", args: [null, { text: "Solve the puzzle" }], timeout: 2000, answer: { value: { found: true } } },
      { op: "eval", args: [`window.__safariHarnessProbe.challenge(${JSON.stringify(PROBE)})`], answer: { value: { ok: true, result: { markers: ["#captcha-container .amzn-captcha-modal", ".amzn-captcha-modal"] } } } },
    ],
  },
  // On 10-19 SheerID's form sat in a frame inside a dialog over Adorama's
  // page: extract read the page behind it, a wait for its text to go
  // answered at once, and its lower button stayed below the dialog's fold.
  {
    name: "extract reads a dialog that shows only an embedded frame, and names that frame for its own copy to read",
    page: "frame-dialog.html",
    frames: 1,
    steps: [{ op: "extract", answer: { value: { frames: [{ token: "<frame-tall.html>", name: 'iframe "Form"' }] } } }],
  },
  {
    name: "a frame waits for its own text to go, rather than answering at once that the top page decides",
    page: "frame-dialog.html",
    frames: 1,
    steps: [{ op: "wait", args: [null, { gone: "Add documents" }], frame: "frame-tall.html", timeout: 300, answer: { error: "bench: wait did not answer within 300 ms" } }],
  },
  {
    name: "an element of a frame below a dialog's fold is scrolled into the dialog's view as it is located",
    page: "frame-dialog.html",
    frames: 1,
    steps: [
      { op: "snapshot", frame: "frame-tall.html" }, // [1] button "Upload"
      { op: "locate", args: ["1"], frame: "frame-tall.html" },
      { op: "eval", args: ["(s => s > 600 && s < 1000)(document.querySelector('[role=dialog]').scrollTop)"], answer: { value: { ok: true, result: true } } },
    ],
  },
  {
    name: "a native location refuses a framed control whose center is covered in the parent document",
    page: "frame-dialog.html",
    frames: 1,
    steps: [
      {
        op: "eval",
        args: ["(() => { const cover = document.createElement('div'); cover.style.cssText = 'position:fixed;inset:0;z-index:2147483647'; document.body.append(cover); return true; })()"],
        answer: { value: { result: true } },
      },
      { op: "snapshot", frame: "frame-tall.html" },
      { op: "locate", args: ["1"], frame: "frame-tall.html", answer: { error: expect.stringContaining("could not place this frame") } },
    ],
  },
  {
    name: "a native location uses the viewport of each readable inline frame",
    page: "blank.html",
    steps: [{
      op: "eval",
      args: [`(async () => {
        const add = (doc, style, content) => new Promise((resolve) => {
          const frame = doc.createElement("iframe");
          frame.style.cssText = "display:block;border:0;" + style;
          frame.onload = () => resolve(frame.contentDocument);
          frame.srcdoc = '<body style="margin:0">' + content;
          doc.body.append(frame);
        });
        document.body.style.margin = "0";
        const outer = await add(document, "margin:100px 0 0 150px;width:400px;height:300px", "");
        const inner = await add(outer, "margin:50px 0 0 40px;width:220px;height:180px",
          '<button style="position:absolute;left:20px;top:30px;width:100px;height:40px">Place</button>');
        await window.__safariHarnessRun({ op: "snapshot", args: [{}] });
        const ref = sh.refOf(inner.querySelector("button"));
        const result = await window.__safariHarnessRun({ op: "locate", args: [ref] });
        return result.value ? [result.value.x, result.value.y] : result.error;
      })()`],
      answer: { value: { result: [210, 180] } },
    }],
  },
  {
    name: "a click on a ref presses the element the snapshot gave that ref",
    page: "click.html",
    steps: [
      { op: "snapshot" }, // [1] Press
      { op: "click", args: ["1"], answer: { value: { ok: true } } },
      { op: "extract", answer: { value: { text: expect.stringContaining("Pressed 1 times") } } },
    ],
  },
  {
    name: "a click with noWaitAfter presses the element and answers without watching the page settle",
    page: "click.html",
    steps: [
      { op: "snapshot" }, // [1] Press
      { op: "click", args: ["1", { noWaitAfter: true }], answer: { value: expect.not.objectContaining({ receipt: expect.anything() }) } },
      { op: "extract", answer: { value: { text: expect.stringContaining("Pressed 1 times") } } },
    ],
  },
  {
    name: "a click on a ref whose element left the page says the ref is stale",
    page: "click.html",
    steps: [
      { op: "snapshot" }, // [2] Remove the next button, [3] Doomed
      { op: "click", args: ["2"] },
      { op: "click", args: ["3"], answer: { error: "stale ref 3; re-run snapshot" } },
    ],
  },
  {
    name: "a click on a ref whose element the page drew anew presses the element that took its place, and says so",
    page: "heal.html",
    steps: [
      { op: "snapshot" }, // [1] Save, [4] Redraw
      { op: "click", args: ["4"] },
      { op: "click", args: ["1"], answer: { value: { ok: true, healed: { ref: "1", now: "7" } } } },
      { op: "extract", answer: { value: { text: expect.stringContaining("Saved") } } },
    ],
  },
  {
    name: "a ref drawn anew finds its own row's control by the text beside it, after the rows moved",
    page: "heal.html",
    steps: [
      { op: "snapshot" }, // [3] Bob's Delete, [6] Sort (Bob before Alice)
      { op: "click", args: ["6"] },
      { op: "click", args: ["3"], answer: { value: { ok: true, healed: { ref: "3", now: "7" } } } },
      { op: "extract", answer: { value: { text: expect.stringContaining("Deleted Bob") } } },
    ],
  },
  {
    name: "a recycled record control gets a fresh ref without redirecting the old one",
    page: "heal.html",
    steps: [
      { op: "snapshot" }, // [2] Alice's Delete
      { pageEval: "(() => { const row = document.querySelector('#people li'); row.firstChild.data = 'Eve '; row.querySelector('button').onclick = () => { said.textContent = 'Deleted Eve'; }; return true; })()" },
      { op: "snapshot", answer: { value: { snapshot: expect.stringContaining('[7] button "Delete"') } } },
      { op: "click", args: ["2"], answer: { failure: { code: "stale_view", effect: "none" } } },
      { op: "extract", answer: { value: { text: expect.stringContaining("Nothing done yet") } } },
      { op: "click", args: ["7"], answer: { value: { ok: true } } },
      { op: "extract", answer: { value: { text: expect.stringContaining("Deleted Eve") } } },
    ],
  },
  {
    name: "an article whose only text is its action still gives the action a usable ref",
    page: "heal.html",
    steps: [
      { pageEval: "document.body.insertAdjacentHTML('beforeend', '<article><button onclick=\"said.textContent = `Pressed article`\">Article action</button></article>'), true" },
      { op: "snapshot", answer: { value: { snapshot: expect.stringContaining('[7] button "Article action"') } } },
      { op: "click", args: ["7"], answer: { value: { ok: true } } },
    ],
  },
  {
    name: "a ref drawn anew as one of lookalikes it cannot tell apart stays stale",
    page: "heal.html",
    steps: [
      { op: "snapshot" }, // [1] Save, [5] Redraw twice
      { op: "click", args: ["5"] },
      { op: "click", args: ["1"], answer: { error: "stale ref 1; re-run snapshot" } },
    ],
  },
  // On 10-07 Akyl's audit agents reloaded a page with goto and clicked a ref
  // from their snapshot of it; each click failed as a stale ref.
  // background.js sends such an action again with the ref's fingerprint
  // from the tab's latest snapshot (kept).
  {
    name: "a ref from a snapshot taken before the page loaded anew presses its element, and the new page's refs count on past the snapshot's",
    page: "reload.html",
    steps: [
      { op: "snapshot" }, // [1] Cancel, [2] Save
      { load: "reload.html" },
      { op: "click", args: ["2"], kept: true, answer: { value: { ok: true, healed: { ref: "2", now: "3" } } } },
      { op: "extract", answer: { value: { text: expect.stringContaining("Saved") } } },
      // counted from 1, Save would be 1 now, and the agent's 1 (Cancel) would press it
      { op: "click", args: ["1"], kept: true, answer: { value: { ok: true, healed: { ref: "1", now: "4" } } } },
      { op: "extract", answer: { value: { text: expect.stringContaining("Cancelled") } } },
    ],
  },
  {
    name: "a ref from a snapshot taken before a load stays stale at another address, on a page alike in every way, and heals at the snapshot's address with another hash",
    page: "reload.html",
    steps: [
      { op: "snapshot" }, // [2] Save
      { load: "reload.html?other" },
      { op: "click", args: ["2"], kept: true, answer: { error: "stale ref 2; re-run snapshot" } },
      { load: "reload.html#later" },
      { op: "click", args: ["2"], kept: true, answer: { value: { ok: true, healed: { ref: "2", now: "3" } } } },
    ],
  },
  {
    name: "typing replaces a text field's value, with the input event the page listens for",
    page: "type.html",
    steps: [
      { op: "snapshot" }, // [1] Name
      { op: "type", args: ["1", "Ada"], answer: { value: { ok: true, kept: true } } },
      { op: "extract", answer: { value: { text: expect.stringContaining("Page saw Ada") } } },
    ],
  },
  {
    name: "an environment fill leaves a mismatched document untouched",
    page: "type.html",
    steps: [
      { op: "snapshot" },
      { op: "typeApprovedSecret", args: ["1", "synthetic value", "https://different.example.test"], answer: {
        error: "the approved fill origin does not match this document; nothing was typed", failure: { effect: "none" },
      } },
      { pageEval: "document.querySelector('input').value", answer: { value: "Old name" } },
      { op: "eval", args: [`window.__safariHarnessRun({ op: "typeApprovedSecret", args: ["1", "synthetic value", location.origin] }).then(({ value }) => value)`],
        answer: { value: { result: { ok: true, kept: true } } } },
      { pageEval: "document.querySelector('input').value", answer: { value: "synthetic value" } },
    ],
  },
  {
    name: "typing ends with the keyup a page validates the field on, as USC's date of birth does, so the page accepts the text",
    page: "keyup.html",
    steps: [
      { op: "snapshot" }, // [1] Date of birth
      { op: "type", args: ["1", "05/23/2005"], answer: { value: { ok: true, kept: true } } },
      { op: "extract", answer: { value: { text: "Date accepted: 05/23/2005" } } },
    ],
  },
  {
    name: "typing replaces a contenteditable's text",
    page: "type.html",
    steps: [
      { op: "snapshot" }, // [2] Notes
      { op: "type", args: ["2", "New notes"], answer: { value: { ok: true, kept: true } } },
    ],
  },
  {
    name: "typing into a Flutter field reaches the page's own model once the page has taken the field, so its Log In sees the text",
    page: "flutter-field.html",
    steps: [
      { op: "snapshot" }, // [1] User ID, [3] Log In
      { op: "type", args: ["1", "ada"], answer: { value: { ok: true, kept: true } } },
      { op: "click", args: ["3"] },
      { op: "extract", answer: { value: { text: expect.stringContaining("Signed in as ada") } } },
    ],
  },
  {
    name: "a login filled into Flutter fields reaches the page's own model",
    page: "flutter-field.html",
    steps: [
      { op: "eval", args: fillArgs("login", "fillLogin", ["ada", "hunter2"]), answer: { value: { result: { ok: true, filled: ["username", "password"] } } } },
      { op: "click", args: ["Log In"] },
      { op: "extract", answer: { value: { text: expect.stringContaining("Signed in as ada with a password") } } },
    ],
  },
  {
    name: "a Flutter field the page holds already, after a click or a type, takes more text at once",
    page: "flutter-field.html",
    steps: [
      { op: "snapshot" }, // [1] User ID, [3] Log In
      { op: "click", args: ["1"] },
      { op: "type", args: ["1", "ada"], answer: { value: { ok: true, kept: true } } },
      { op: "type", args: ["1", " lovelace", { append: true }], answer: { value: { ok: true, kept: true } } },
      { op: "click", args: ["3"] },
      { op: "extract", answer: { value: { text: expect.stringContaining("Signed in as ada lovelace") } } },
    ],
  },
  {
    name: "a new password filled into a Flutter field reaches the page's own model",
    page: "flutter-field.html",
    steps: [
      { op: "eval", args: fillArgs("change", "fillNewPassword", [null, "correct horse"]), answer: { value: { result: { ok: true, filled: ["new password"] } } } },
      { op: "click", args: ["Save"] },
      { op: "extract", answer: { value: { text: expect.stringContaining("New password saved") } } },
    ],
  },
  {
    name: "a rich editor's contenteditable with no role or label is a textbox with a ref, and typing on the ref reaches it",
    page: "prosemirror.html",
    steps: [
      { op: "snapshot", answer: { value: { snapshot: "[1] textbox\n  First line · Second line" } } },
      { op: "type", args: ["1", "New notes"], answer: { value: { ok: true, kept: true } } },
    ],
  },
  {
    name: "a Slate date shows which question each dropdown belongs to and answers to the displayed names",
    page: "slate-form.html",
    steps: [
      { op: "snapshot", args: [{ query: "California residency start Month|Previous lease start Month" }], answer: { value: { snapshot: [
        '[1] combobox "California residency start Month" {value="Month", options=["Month","April","May"], required empty}',
        '[2] combobox "Previous lease start Month" {value="Month", options=["Month","April","May"]}',
      ].join("\n") } } },
      { op: "select", args: ["California residency start Month", "May"], answer: { value: { ok: true, value: "May" } } },
      { op: "snapshot", args: [{ query: "California residency start Month|Previous lease start Month" }], answer: { value: { snapshot: [
        '[1] combobox "California residency start Month" {value="May", options=["Month","April","May"], required}',
        '[2] combobox "Previous lease start Month" {value="Month", options=["Month","April","May"]}',
      ].join("\n") } } },
    ],
  },
  {
    name: "a Slate snapshot identifies empty required answers without marking optional or hidden fields",
    page: "slate-form.html",
    steps: [{ op: "snapshot", args: [{ query: "required empty" }], answer: { value: { snapshot: [
      '[1] combobox "California residency start Month" {value="Month", options=["Month","April","May"], required empty}',
      '[2] combobox "California residency start Day" {value="Day", options=["Day","17","18"], required empty}',
      '[3] combobox "California residency start Year" {value="Year", options=["Year","2022","2023"], required empty}',
      '[4] textbox "Locality" {required empty}',
      '[5] textbox "Postal code" {required empty}',
    ].join("\n") } } }],
  },
  {
    name: "a Slate snapshot associates newly shown validation messages with their fields",
    page: "slate-form.html",
    steps: [
      { op: "snapshot", args: [{ query: "invalid" }], answer: { value: { snapshot: "" } } },
      { op: "click", args: ["Continue"] },
      { op: "snapshot", args: [{ query: "invalid" }], answer: { value: { snapshot: expect.stringMatching(
        /^\[\d+\] textbox "Locality" \{required empty, invalid "Enter the city where you live\."\}\n\[\d+\] textbox "Postal code" \{required empty, invalid "Enter your five-digit postal code\."\}$/,
      ) } } },
    ],
  },
  {
    name: "a saved playbook still finds and fills a field by its original identity after its snapshot gains a question name",
    page: "slate-form.html",
    steps: [
      { op: "snapshot", args: [{ query: "Locality" }] },
      { op: "lookalikes", args: [{ role: "textbox", name: "q_d21", tag: "input" }], answer: { value: [expect.objectContaining({ ref: "1", name: "q_d21" })] } },
      { op: "type", args: ["1", "Davis"], answer: { value: { ok: true, kept: true } } },
      { op: "snapshot", args: [{ query: "Davis" }], answer: { value: { snapshot: expect.stringMatching(/^\[1\] textbox "Locality" \{(?:focused, )?value="Davis", required\}$/) } } },
    ],
  },
  {
    name: "a snapshot shows native and ARIA form state without borrowing hidden messages or flagging a disabled field",
    page: "form-validation.html",
    steps: [
      { op: "snapshot", args: [{ query: "required empty" }], answer: { value: { snapshot: [
        '[1] textbox "Applicant email" {required empty}',
        '[2] textbox "Confirm email" {required empty, invalid "The email addresses must match."}',
        '[3] textbox "Appointment time" {required empty}',
      ].join("\n") } } },
      { op: "click", args: ["Check contact details"] },
      { op: "snapshot", args: [{ query: "invalid" }], answer: { value: { snapshot: expect.stringMatching(
        /^\[1\] textbox "Applicant email" \{(?:focused, )?required empty, invalid "[^"\n]+"\}\n\[2\] textbox "Confirm email" \{required empty, invalid "The email addresses must match\."\}$/,
      ) } } },
    ],
  },
  {
    name: "select picks an option by its label, with the change event the page listens for",
    page: "select.html",
    steps: [
      { op: "snapshot" }, // [1] Plan
      { op: "select", args: ["1", "Pro"], answer: { value: { ok: true, value: "Pro" } } },
      { op: "extract", answer: { value: { text: expect.stringContaining("Page saw pro") } } },
    ],
  },
  {
    name: "select applies the named option even when two options share a value",
    page: "blank.html",
    steps: [
      { pageEval: `(() => {
        document.body.innerHTML = '<label>Plan <select><option value="shared">Basic</option><option value="shared">Team</option></select></label><p></p>';
        const select = document.querySelector("select");
        select.onchange = () => document.querySelector("p").textContent = "Page chose " + select.selectedOptions[0].label;
        return true;
      })()` },
      { op: "select", args: ["Plan", "Team"], answer: { value: { ok: true, value: "Team" } } },
      { op: "extract", answer: { value: { text: expect.stringContaining("Page chose Team") } } },
    ],
  },
  {
    name: "select refuses an option inside a disabled group without changing the choice",
    page: "blank.html",
    steps: [
      { pageEval: `(document.body.innerHTML = '<label>Plan <select><option>Basic</option><optgroup label="Unavailable" disabled><option>Team</option></optgroup></select></label>', true)` },
      { op: "select", args: ["Plan", "Team"], answer: { error: expect.stringContaining("disabled"), failure: { effect: "none" } } },
      { pageEval: "document.querySelector('select').selectedOptions[0].label", answer: { value: "Basic" } },
    ],
  },
  {
    name: "scripted typing leaves a read-only text field unchanged",
    page: "blank.html",
    steps: [
      { pageEval: `(document.body.innerHTML = '<input aria-label="Record" readonly value="original">', true)` },
      { op: "type", args: ["Record", "replacement"], answer: { error: expect.stringContaining("read-only"), failure: { effect: "none" } } },
      { pageEval: "document.querySelector('input').value", answer: { value: "original" } },
    ],
  },
  {
    name: "scripted typing refuses a field its focus handler replaced before writing",
    page: "blank.html",
    steps: [
      { pageEval: `(() => {
        document.body.innerHTML = '<input aria-label="Note">';
        const note = document.querySelector("input");
        note.onfocus = () => note.replaceWith(note.cloneNode(true));
        note.oninput = () => { document.title = "typed into the old input"; };
        return true;
      })()` },
      { op: "type", args: ["Note", "hello"], answer: { failure: { effect: "none" } } },
      { pageEval: "[document.title, document.querySelector('input').value]", answer: { value: ["Blank", ""] } },
    ],
  },
  {
    name: "a rich editor that restores its text does not report a successful clear",
    page: "blank.html",
    steps: [
      { pageEval: `(() => {
        document.body.innerHTML = '<div contenteditable aria-label="Note">Existing note</div>';
        const note = document.querySelector("div");
        note.oninput = () => { note.textContent = "Existing note"; };
        return true;
      })()` },
      { op: "type", args: ["Note", ""], answer: { value: { ok: true, kept: false } } },
      { pageEval: "document.querySelector('div').textContent", answer: { value: "Existing note" } },
    ],
  },
  ...[[ "42", "-42" ], [ "-42", "42" ]].map(([asked, changed]) => ({
    name: `a price that changes ${asked} to ${changed} is not kept`,
    page: "blank.html",
    steps: [
      { pageEval: `(() => {
        document.body.innerHTML = '<input aria-label="Price">';
        document.querySelector("input").onchange = (e) => e.currentTarget.value = ${JSON.stringify(changed)};
        return true;
      })()` },
      { op: "type", args: ["Price", asked], answer: { value: { ok: true, kept: false } } },
    ],
  })),
  {
    name: "a section-derived name shared by another field cannot silently target it",
    page: "blank.html",
    steps: [
      { pageEval: `(document.body.innerHTML = '<fieldset><legend>Mailing city</legend><input></fieldset><label>Mailing city <input></label>', true)` },
      { op: "type", args: ["Mailing city", "Davis"], answer: { error: expect.stringContaining("more than one"), failure: { effect: "none" } } },
      { pageEval: "[...document.querySelectorAll('input')].map(el => el.value)", answer: { value: ["", ""] } },
    ],
  },
  {
    name: "snapshot reports inherited disabled controls and native required valueMissing",
    page: "blank.html",
    steps: [
      { pageEval: `(document.body.innerHTML = '<fieldset disabled><input aria-label="Unavailable" required></fieldset><button aria-disabled="true">Unavailable action</button><label>Plan <select required><option>Basic</option><option value="" selected>No plan</option></select></label>', true)` },
      { op: "snapshot", answer: { value: { snapshot: expect.stringMatching(/textbox "Unavailable" \{disabled\}[\s\S]*button "Unavailable action" \{disabled\}[\s\S]*combobox "Plan" \{value="No plan", options=\["Basic","No plan"\], required\}/) } } },
    ],
  },
  {
    name: "select with noWaitAfter picks the option and answers without watching the page settle",
    page: "select.html",
    steps: [
      { op: "snapshot" }, // [1] Plan
      { op: "select", args: ["1", "Pro", { noWaitAfter: true }], answer: { value: expect.not.objectContaining({ receipt: expect.anything() }) } },
      { op: "extract", answer: { value: { text: expect.stringContaining("Page saw pro") } } },
    ],
  },
  {
    name: "select with an option the list lacks names the options it has",
    page: "select.html",
    steps: [
      { op: "snapshot" }, // [1] Plan
      { op: "select", args: ["1", "Team"], answer: { error: 'no option "Team"; options: Free | Pro', failure: { code: "invalid_argument", effect: "none" } } },
    ],
  },
  {
    name: "select with no option lists every option of a <select> and picks none",
    page: "select.html",
    steps: [
      { op: "snapshot" }, // [1] Plan
      { op: "selectOptions", args: ["1"], answer: { value: { options: ["Free", "Pro"] } } },
      { op: "extract", answer: { value: { text: expect.not.stringContaining("Page saw") } } },
    ],
  },
  {
    name: "select on a transparent native overlay still changes the native dropdown",
    page: "select.html",
    steps: [
      { pageEval: `document.querySelector('select').style.opacity = '0'` },
      { op: "select", args: ["select", "Pro"], answer: { value: { ok: true, value: "Pro" } } },
      { op: "extract", answer: { value: { text: expect.stringContaining("Page saw pro") } } },
    ],
  },
  {
    name: "select on a combobox the page draws opens it, waits for its list, and clicks the option its label names, not one of another list",
    page: "combobox.html",
    steps: [
      { op: "snapshot" }, // [3] the nationality box
      { op: "select", args: ["3", "Kyrgyzstan"], answer: { value: { ok: true, value: "KIRGHIZIA (KYRGYZSTAN) (KG)" } } },
      { op: "extract", answer: { value: { text: expect.stringContaining("Page saw KG") } } },
    ],
  },
  {
    name: "select with noWaitAfter on a combobox still waits for its list, then answers without watching the page settle",
    page: "combobox.html",
    steps: [
      { op: "snapshot" }, // [3] the nationality box
      { op: "select", args: ["3", "Kyrgyzstan", { noWaitAfter: true }], answer: { value: expect.not.objectContaining({ receipt: expect.anything() }) } },
      { op: "extract", answer: { value: { text: expect.stringContaining("Page saw KG") } } },
    ],
  },
  {
    name: "select on a combobox whose list is open already picks from the list it names",
    page: "combobox.html",
    steps: [
      { op: "snapshot" }, // [4] City
      { op: "select", args: ["4", "lyon"], answer: { value: { ok: true, value: "Lyon" } } },
      { op: "extract", answer: { value: { text: expect.stringContaining("Page saw Lyon") } } },
    ],
  },
  {
    name: "select on a combobox with an option its list lacks names the options it has, and a second select picks from the list left open",
    page: "combobox.html",
    steps: [
      { op: "snapshot" }, // [3] the nationality box
      { op: "select", args: ["3", "Peru"], answer: { error: expect.stringContaining("BRAZIL (BR) | CANADA (CA) | KIRGHIZIA (KYRGYZSTAN) (KG)"), failure: { code: "invalid_argument", effect: "possibly_effected" } } },
      { op: "select", args: ["3", "canada"], answer: { value: { ok: true, value: "CANADA (CA)" } } },
      { op: "extract", answer: { value: { text: expect.stringContaining("Page saw CA") } } },
    ],
  },
  {
    name: "select lists open options but does not open a closed combobox",
    page: "combobox.html",
    steps: [
      { op: "selectOptions", args: ['[aria-autocomplete]'], answer: { error: expect.stringContaining("no options are visible"), failure: { code: "invalid_argument", effect: "none" } } },
      { pageEval: `document.querySelector('[aria-autocomplete]').getAttribute('aria-expanded')`, answer: { value: "false" } },
      { op: "selectOptions", args: ["City"], answer: { value: { options: ["Lyon", "Paris"] } } },
      { op: "extract", answer: { value: { text: expect.not.stringContaining("Page saw") } } },
    ],
  },
  {
    name: "a listbox button chooses only from the list inside its named container",
    page: "blank.html",
    steps: [
      { pageEval: `document.body.innerHTML = '<button aria-haspopup="listbox" aria-controls="wrapper" aria-expanded="true">Choose</button><section id="wrapper"><div role="listbox"><div role="option" onclick="this.textContent=\\'Chosen\\'">Blue</div></div></section><div role="listbox"><div role="option">Blue</div></div>'` },
      { op: "select", args: ["Choose", "Blue"], answer: { value: { ok: true, value: "Blue" } } },
      { pageEval: `document.querySelector('#wrapper [role=option]').textContent`, answer: { value: "Chosen" } },
    ],
  },
  {
    name: "an ARIA autocomplete can filter by typing without framework-specific classes",
    page: "blank.html",
    steps: [
      { pageEval: `(() => {
        document.body.innerHTML = '<input id="city" role="combobox" aria-label="City" aria-autocomplete="both" aria-controls="choices" aria-expanded="false"><div id="choices" role="listbox"></div>';
        const city = document.getElementById('city');
        city.addEventListener('input', () => {
          if (city.value !== 'Ly') return;
          city.setAttribute('aria-expanded', 'true');
          document.getElementById('choices').innerHTML = '<p role="option">Lyon</p>';
          document.querySelector('[role=option]').onclick = () => {
            city.value = 'Lyon';
            city.setAttribute('aria-expanded', 'false');
          };
        });
        return true;
      })()` },
      { op: "select", args: ["City", "Ly"], answer: { value: { ok: true, value: "Lyon" } } },
      { pageEval: "document.getElementById('city').value", answer: { value: "Lyon" } },
    ],
  },
  {
    name: "select on a label that names its combobox through aria-labelledby, as getByLabel reaches it, picks from that combobox's list",
    page: "combobox.html",
    steps: [
      { op: "select", args: ["Sell in", "Shares"], answer: { value: { ok: true, value: "Shares" } } },
      { op: "extract", answer: { value: { text: expect.stringContaining("Page saw Shares") } } },
    ],
  },
  {
    name: "a dropdown the page draws itself gives each option floating over the page a ref, and a click on one picks it, while text under a hand cursor with no control behind it stays text",
    page: "dropdown.html",
    steps: [
      { op: "snapshot" }, // [2] the list's trigger
      { op: "click", args: ["2"] },
      {
        op: "snapshot",
        answer: {
          value: {
            snapshot: [
              '[1] label "Housing Status Choose"',
              "  [2] div",
              "    Choose",
              "Plain text under a hand cursor.",
              "A banner under the same hand.",
              "[3] div",
              "  Mortgage",
              "[4] div",
              "  Rent",
              "[5] div",
              "  Other",
            ].join("\n"),
          },
        },
      },
      { op: "click", args: ["4"] },
      { op: "extract", answer: { value: { text: expect.stringContaining("Page saw Rent") } } },
    ],
  },
  {
    name: "a thread row named by a summary hidden in it gets a ref with that name, its checkbox stays a control of its own, and a click on the row opens the thread with the box left unticked",
    page: "gmail-row.html",
    steps: [
      { op: "snapshot", answer: { value: { snapshot: expect.stringMatching(/\[1\] row "unread, Ada Parker, Garden plans for the weekend, 10:15 AM, [^"\n]*"\n\s*\[2\] checkbox\n/) } } },
      { op: "click", args: ["1"] },
      { op: "extract", answer: { value: { text: expect.stringContaining("Opened thread") } } },
      { op: "snapshot", args: [{ query: "checkbox" }], answer: { value: { snapshot: "[2] checkbox" } } },
    ],
  },
  {
    name: "a click on a disabled button says it is disabled rather than that it pressed it",
    page: "disabled.html",
    steps: [
      { op: "snapshot" }, // [3] button "Authorize" {disabled}
      { op: "click", args: ["3"], answer: { error: expect.stringContaining("disabled") } },
    ],
  },
  {
    name: "typing into a disabled field says it is disabled rather than that the text was kept",
    page: "disabled.html",
    steps: [
      { op: "snapshot" }, // [1] textbox "Name" {disabled}
      { op: "type", args: ["1", "Ada"], answer: { error: expect.stringContaining("disabled") } },
    ],
  },
  {
    name: "select on a disabled list says it is disabled rather than that the option was chosen",
    page: "disabled.html",
    steps: [
      { op: "snapshot" }, // [2] combobox "Plan" {disabled}
      { op: "select", args: ["2", "Pro"], answer: { error: expect.stringContaining("disabled") } },
    ],
  },
  {
    name: "a click on a submit still disabled after type filled its form says the page did not take scripted typing",
    page: "typed-disabled.html",
    steps: [
      { op: "snapshot" }, // [1] Email, [2] Reset password {disabled}
      { op: "type", args: ["1", "ada@example.com"], answer: { value: { ok: true, kept: true } } },
      { op: "click", args: ["2"], answer: { error: expect.stringContaining("real_input type") } },
    ],
  },
  {
    name: "a button made of an input is named by its value, and an image button by its alt",
    page: "input-buttons.html",
    steps: [
      { op: "snapshot", answer: { value: { snapshot: '[1] button "Place order"\n[2] button "Add to cart"\n[3] button "Search"' } } },
      { op: "click", args: ["Add to cart"] },
      { op: "extract", answer: { value: { text: expect.stringContaining("Added to cart") } } },
    ],
  },
  {
    name: "a price field that rewrites the typed figures as dollars and cents keeps them",
    page: "currency.html",
    steps: [
      { op: "snapshot" }, // [1] Price
      { op: "type", args: ["1", "1234"], answer: { value: { ok: true, kept: true } } },
    ],
  },
  {
    name: "a field the page marks invalid a moment after typing says what the page said",
    page: "card-field.html",
    steps: [
      { op: "snapshot" }, // [1] Card number
      { op: "type", args: ["1", "4111"], answer: { value: { ok: true, kept: true, invalid: "Invalid card number" } } },
    ],
  },
  {
    name: "type with noWaitAfter answers once the field holds the text, before the page checks it",
    page: "card-field.html",
    steps: [
      { op: "snapshot" }, // [1] Card number
      { op: "type", args: ["1", "4111", { noWaitAfter: true }], answer: { value: expect.not.objectContaining({ invalid: expect.anything() }) } },
      { op: "wait", args: [null, { text: "Invalid card number" }], answer: { value: { found: true } } },
    ],
  },
  {
    name: "a selector matching a field behind an open dialog and one in it types into the dialog's",
    page: "dialog-field.html",
    steps: [
      { op: "type", args: ["input[type=email]", "ada@example.com"], answer: { value: { ok: true, kept: true } } },
      { op: "extract", answer: { value: { text: expect.stringContaining("Dialog saw ada@example.com") } } },
    ],
  },
  {
    name: "a text wait reads the title when none of its words are in the body",
    page: "title-only.html",
    steps: [
      { op: "wait", args: [null, { any: ["Search results", "No messages matched"] }], timeout: 300, answer: { value: { found: true, which: "Search results" } } },
      { op: "wait", args: [null, { gone: "Search results" }], answer: { value: { found: true } } },
    ],
  },
  {
    name: "a text wait ignores invisible mail padding and soft hyphens",
    page: "padded.html",
    steps: [{ op: "wait", args: [null, { text: "USCIS told many people" }], timeout: 300, answer: { value: { found: true } } }],
  },
  {
    name: "a snapshot query ignores invisible mail padding in both the page and query",
    page: "padded.html",
    steps: [{ op: "snapshot", args: [{ query: "USCIS told\u200B many people" }], answer: { value: { snapshot: expect.stringContaining("USCIS") } } }],
  },
  {
    name: "a snapshot query that keeps no line of a page with lines gives no hint (the daemon answers with the page), apart from a page that drew nothing",
    page: "modal.html",
    steps: [
      { op: "snapshot", args: [{ query: "words" }], answer: { value: expect.not.objectContaining({ hint: expect.any(String) }) } },
      { load: "empty.html" },
      { op: "snapshot", args: [{ query: "words" }], answer: { value: { nodes: 0, hint: expect.stringContaining("drawn nothing yet") } } },
    ],
  },
  {
    name: "an extract query ignores invisible mail padding in both the page and query",
    page: "padded.html",
    steps: [{ op: "extract", args: [{ query: "USCIS told\u2060 many people" }], answer: { value: { text: expect.stringContaining("USCIS") } } }],
  },
  {
    name: "a missed wait reports the changed title and new and removed lines",
    page: "wait-late.html",
    steps: [
      // The fixture reacts at 3 s, past the 2 s the click watches for a
      // timer it set (10-05, 11-09), during this wait. The receipt must
      // not consume the change it summarizes.
      { op: "click", args: ["Search"] },
      { op: "wait", args: [null, { text: "Case details" }], timeout: 3000, answer: { error: "bench: wait did not answer within 3000 ms" } },
      { takeover: true },
      { sent: true, answer: { value: [
        { load: 1, message: { __safariHarnessStart: 1 } },
        { load: 1, message: { __safariHarnessReady: 1 } },
        { load: 2, message: { __safariHarnessReady: 1 } },
        { load: 1, answer: { value: { found: false, meanwhile: ["title was: Request pending", "new: No case found", "gone: Checking the request"] } } },
      ] } },
    ],
  },
  {
    name: "a missed wait's summary names every change, the latest addition first",
    page: "wait-late.html",
    steps: [
      // The later address and lines belong to this wait, not the click.
      { op: "click", args: ["Move"] },
      { op: "wait", args: [null, { text: "Case details" }], timeout: 3000, answer: { error: "bench: wait did not answer within 3000 ms" } },
      { takeover: true },
      { sent: true, answer: { value: [
        { load: 1, message: { __safariHarnessStart: 1 } },
        { load: 1, message: { __safariHarnessReady: 1 } },
        { load: 2, message: { __safariHarnessReady: 1 } },
        { load: 1, answer: { value: { found: false, meanwhile: [expect.stringMatching(/^url was: .*\/wait-late.html$/), "title was: Request pending", "new: Last update", "new: Third update", "new: Second update", "new: First update", "gone: Checking the request"] } } },
      ] } },
    ],
  },
  {
    name: "a wait after a no-op action does not mistake the old heading for a result",
    page: "no-op-submit.html",
    steps: [
      { op: "wait", args: [null, { look: "submit" }] },
      { op: "click", args: ["Submit"] },
      { op: "wait", args: [null, { any: ["Case Information", "No case found"], after: "submit" }], timeout: 100, answer: { error: "bench: wait did not answer within 100 ms" } },
    ],
  },
  {
    name: "a wait after an action finds new text even when it arrived during the action",
    page: "no-op-submit.html",
    steps: [
      { op: "wait", args: [null, { look: "respond" }] },
      { op: "click", args: ["Respond"] },
      { op: "wait", args: [null, { any: ["Case Information", "No case found"], after: "respond" }], answer: { value: { found: true, which: "No case found" } } },
    ],
  },
  {
    name: "a strict receipt does not match visible text after its earlier look was lost",
    page: "no-op-submit.html",
    steps: [
      { op: "wait", args: [null, { look: "my-send" }] },
      { op: "wait", args: [null, { look: "another-read" }] },
      { op: "wait", args: [null, { text: "Case Information", after: "my-send", requireLook: true }], answer: { value: { found: false } } },
    ],
  },
  {
    name: "a wait for text answers found once the page's timer has added it",
    page: "wait.html",
    steps: [
      { op: "click", args: ["Search"] }, // adds "Results are ready" 300 ms later
      { op: "wait", args: [null, { text: "results are ready" }], answer: { value: { found: true } } },
      { op: "extract", answer: { value: { text: expect.stringContaining("Results are ready") } } },
    ],
  },
  {
    name: "a text wait sees a later change inside readable srcdoc",
    page: "blank.html",
    steps: [{
      op: "eval", args: [`(async () => {
        const frame = document.createElement('iframe');
        frame.srcdoc = '<p>Pending</p>';
        const loaded = new Promise(resolve => frame.addEventListener('load', resolve, {once:true}));
        document.body.append(frame);
        await loaded;
        const waiting = window.__safariHarnessRun({ op: 'wait', args: [null, { text: 'Confirmed in frame' }, 'inline'] });
        frame.contentDocument.querySelector('p').textContent = 'Confirmed in frame';
        return (await waiting).value;
      })()`], answer: { value: { result: { found: true } } },
    }],
  },
  {
    name: "a wait for a new address notices pushState without the Navigation API",
    page: "blank.html",
    steps: [{
      op: "eval", args: [`(async () => {
        Object.defineProperty(window, 'navigation', { value: undefined, configurable: true });
        const waiting = window.__safariHarnessRun({ op: 'wait', args: [null, { url: '#confirmed' }, 'url-only'] });
        history.pushState({}, '', '#confirmed');
        return (await waiting).value;
      })()`], answer: { value: { result: { found: true } } },
    }],
  },
  {
    name: "a wait whose text shows when it begins says it held already",
    page: "wait.html",
    steps: [{ op: "wait", args: [null, { text: "Search" }], answer: { value: { found: true, already: true } } }],
  },
  {
    name: "a wait for text to go that was never on the page says so rather than that it went",
    page: "wait.html",
    steps: [{ op: "wait", args: [null, { gone: "never on this page" }], answer: { value: { found: true, already: true } } }],
  },
  {
    name: "a wait for text with a bar in it waits for any of its parts, and says which showed",
    page: "wait.html",
    steps: [
      { op: "click", args: ["Search"] }, // adds "Results are ready" 300 ms later
      { op: "wait", args: [null, { text: "nothing here|results are ready" }], timeout: 2000, answer: { value: { found: true, which: "results are ready" } } },
    ],
  },
  {
    name: "a changed wait answers the chat's reply, not the line the agent sent, a typing note, or a read receipt",
    page: "chat.html",
    steps: [
      { op: "type", args: ["Message", "please waive the fee"] },
      { op: "click", args: ["Send"] }, // echoes the line 1 s later, then a receipt, then the reply
      { op: "wait", args: [null, { changed: true }], timeout: 3000, answer: { value: { found: true, added: ["Agent: Your fee was waived"] } } },
    ],
  },
  {
    name: "a click's receipt carries the lines it brought up, and none the page showed before",
    page: "refusal.html",
    steps: [{ op: "click", args: ["Next"], answer: { value: { receipt: { said: ["Maximum number of attempts reached. Try again later."] } } } }],
  },
  {
    name: "a click's receipt carries the requests that failed and the errors the page threw before it",
    page: "no-op-review.html",
    steps: [{ op: "click", args: ["Review transfer"], answer: { value: { receipt: { changed: 1, requests: [], errors: [], earlier: {
      requests: [{ method: "GET", url: expect.stringMatching(/\/missing\/unified\/$/), error: expect.any(String) }],
      errors: ["unhandled rejection: Unsuccessful HTTP response"],
    } } } } }],
  },
  {
    name: "a click's earlier failures outlast a page's polling past the request log, and leave out requests the page cancelled",
    page: "no-op-review-busy.html",
    steps: [
      { op: "wait", args: [null, { text: "polled" }] },
      { op: "click", args: ["Review transfer"], answer: { value: { receipt: { changed: 1, earlier: {
        requests: [{ method: "GET", url: expect.stringMatching(/\/missing\/unified\/$/), error: expect.any(String) }],
      } } } } },
    ],
  },
  {
    name: "an eval whose fetch got no answer names the request, and how many more failed, in place of Safari's bare Load failed",
    page: "blank.html",
    steps: [
      { op: "eval", args: ["(async () => { await fetch('data:text/plain,ok'); await Promise.allSettled([fetch('http://127.0.0.1:9/b.js')]); return (await fetch('http://127.0.0.1:9/a.js')).text(); })()"], answer: { error: "Load failed for http://127.0.0.1:9/a.js and 1 more" } },
      { op: "eval", args: ["fetch('data:text/plain,ok').then((r) => r.status)"], answer: { value: { ok: true, result: 200 } } },
      // a failure the code caught is not the one that failed it, and a fetch
      // the harness did not hand the code goes unnamed
      { op: "eval", args: ["(async () => { try { await fetch('http://127.0.0.1:9/a.js'); } catch {} await window.fetch('http://127.0.0.1:9/b.js'); })()"], answer: { error: "Load failed" } },
    ],
  },
  {
    name: "a changed wait counts a reply that came between two waits",
    page: "chat.html",
    steps: [
      { op: "type", args: ["Message", "hello"] },
      { op: "click", args: ["Send"] },
      { op: "wait", args: [null, { changed: true }], timeout: 3000, answer: { value: { found: true, added: ["Agent: Your fee was waived"] } } },
      { op: "click", args: ["Later"] }, // replies 300 ms later
      { op: "wait", args: [null, { text: "A second reply" }], timeout: 2000 },
      { op: "wait", args: [null, { changed: true }], timeout: 2000, answer: { value: { found: true, added: ["Agent: A second reply"] } } },
    ],
  },
  {
    name: "a chat read as who said what names the agent's own line even where the page draws it on the left, a message on the right as the agent's, and a notice across the middle as the page's",
    page: "chat-thread.html",
    steps: [
      { op: "type", args: ["Message", "it stopped charging after a week"] },
      { op: "click", args: ["Send"] }, // draws the line on the left, as the page's own are
      {
        op: "extract",
        args: [{ as: "chat" }],
        answer: { value: { title: "Help chat", messages: [
          { from: "page", text: "Resham has joined the chat" },
          { from: "them", text: "Messaging Assistant: Which item is this about?" },
          { from: "you", text: "The shaver, order 1234" },
          { from: "them", text: "Resham: Let me check that with my lead.\nOne moment." },
          { from: "you", text: "it stopped charging after a week" },
        ] } },
      },
      { op: "extract", args: [{ as: "chat", maxBytes: 60 }], answer: { value: { messages: [{ from: "you", text: "it stopped charging after a week" }], earlier: 4 } } },
    ],
  },
  {
    name: "a wait for text on a Flutter page finds words that only its semantics labels hold",
    page: "flutter-label.html",
    steps: [{ op: "wait", args: [null, { text: "Get an Email" }], timeout: 2000, answer: { value: { found: true } } }],
  },
  {
    name: "a snapshot of a page still drawing, with only a control no one sees on it yet, waits for the page to draw",
    page: "drawing.html",
    // the page draws 800 ms after it loads
    steps: [{ op: "snapshot", answer: { value: { snapshot: '[1] link "Skip to main content"\nh1 "Verify your identity"\n[2] button "Next"' } } }],
  },
  {
    name: "a snapshot of a page with nothing on it yet waits for the page to draw",
    page: "blank.html",
    // the page draws its form 800 ms after it loads
    steps: [{ op: "snapshot", answer: { value: { snapshot: '[1] button "Sign in"' } } }],
  },
  {
    name: "a snapshot of a page that never draws answers, with nothing, once the wait runs out",
    page: "empty.html",
    steps: [{ op: "snapshot", answer: { value: { nodes: 0, snapshot: "" } } }],
  },
  {
    name: "a snapshot of a Flutter page clicks its Enable accessibility placeholder and waits for the controls Flutter then builds",
    page: "flutter.html",
    // Flutter builds them 50 ms after the click; the page shows words meanwhile
    steps: [{ op: "snapshot", answer: { value: { snapshot: 'Code editor text.\n[1] button "Log In"' } } }],
  },
  {
    name: "a query read of a page still drawing waits for the page to draw what it asks for",
    page: "drawing.html",
    steps: [{ op: "snapshot", args: [{ query: "next" }], answer: { value: { snapshot: '[1] button "Next"' } } }],
  },
  {
    name: "a root read of a page with nothing on it yet waits for the root to be drawn",
    page: "blank.html",
    steps: [{ op: "snapshot", args: [{ root: "button" }], answer: { value: { snapshot: '[1] button "Sign in"' } } }],
  },
  {
    name: "extract reads the main region as drawn: shadow text in, hidden text and one-pixel decoys out",
    page: "extract.html",
    steps: [{ op: "extract", answer: { value: { text: "Pricing\n\nPro costs $12 a month.\n\nCode: BENCH\n\nBilled yearly" } } }],
  },
  {
    name: "extract keeps visible duplicates beside their labels across inline, block, and shadow content",
    page: "extract-duplicate-text.html",
    steps: [{ op: "extract", answer: { value: { text: "Records\n\nFirst: Orchard sample\n\nNext record\n\nInline left right\n\nFirst item\nSecond item\n\nShadow: Spring sample\n\nNext shadow record" } } }],
  },
  // On 10-29 default reads kept 3.8 to 21.7% of long pages, and the rest
  // was lost. A read is whole unless the caller sets maxBytes; past one, the
  // daemon saves the whole from the same read (tools.ts fit).
  {
    name: "extract of a long page answers its whole text, and past a maxBytes its start, the whole text's length, and the whole for the daemon to save",
    page: "long.html",
    steps: [
      { op: "extract", answer: { value: { text: LONG, truncated: false } } },
      { op: "extract", args: [{ maxBytes: 20_000 }], answer: { value: { text: LONG.slice(0, 20_000), truncated: true, total: LONG.length } } },
      { op: "extract", args: [{ maxBytes: 20_000, whole: true }], answer: { value: { text: LONG, truncated: true, total: LONG.length } } },
    ],
  },
  {
    name: "a snapshot of a page past 600 lines answers every line",
    page: "long.html",
    steps: [
      { op: "eval", args: [`(() => { document.body.replaceChildren(...Array.from({ length: 700 }, (_, i) => Object.assign(document.createElement("button"), { textContent: "Button " + (i + 1) }))); return true; })()`] },
      { op: "snapshot", answer: { value: { truncated: false, snapshot: expect.stringContaining("button \"Button 700\"") } } },
    ],
  },
  {
    name: "extract of a page that builds its body after it loads waits for the body",
    page: "body-late.html",
    steps: [{ op: "extract", answer: { value: { text: "Release notes\n\nVersion 4 ships today." } } }],
  },
  {
    name: "a snapshot of a page that builds its body after it loads waits for the body",
    page: "body-late.html",
    steps: [{ op: "snapshot", answer: { value: { snapshot: 'h1 "Release notes"\nVersion 4 ships today.' } } }],
  },
  {
    name: "extract of an address with a #fragment reads the section it names, as far as the next heading of its level",
    page: "fragment.html#plain",
    steps: [
      { op: "extract", answer: { value: { text: "Plain heading\n\nPlain section text.\n\nSub\n\nSub text.", note: expect.stringContaining("#plain") } } },
      { op: "extract", args: [{ query: "text" }], answer: { value: { text: "Plain section text.\nSub text." } } },
    ],
  },
  {
    name: "extract of a #fragment naming a section element reads that section",
    page: "fragment.html#globaltimer",
    steps: [{ op: "extract", answer: { value: { text: "globaltimer\n\nA 64-bit global nanosecond timer." } } }],
  },
  {
    name: "extract of a #fragment naming an empty anchor reads from the heading after it",
    page: "fragment.html#legacy",
    steps: [{ op: "extract", answer: { value: { text: "Legacy anchor\n\nLegacy text." } } }],
  },
  {
    name: "extract as images lists each picture once at its largest address, icons marked, then the page's own images",
    page: "images.html",
    steps: [{
      op: "extract",
      args: [{ as: "images" }],
      answer: { value: { title: "Wool coat", truncated: false, images: [
        { src: "https://img.invalid/coat-1600.jpg", alt: "Front of the coat", width: 1600, height: 2400 },
        { src: "https://img.invalid/coat-side.jpg?w=1200", alt: "Side" },
        { src: "https://img.invalid/avatar.jpg?w=32&h=32&dpr=2", alt: "Go to Ann's profile", icon: true },
        { src: "https://img.invalid/badge.png?width=40&height=40", alt: "Award badge", icon: true },
        { src: "https://img.invalid/coat-lining.jpg", alt: "Lining" },
        { src: "https://img.invalid/coat-back-full.jpg", alt: "Back" },
        { src: expect.stringMatching(/\/icon\.svg$/), alt: "Cart", icon: true },
        { src: "https://img.invalid/banner.jpg" },
        { src: "https://img.invalid/og/cover.jpg", from: "og:image" },
        { src: "https://img.invalid/ld/coat-front.jpg", from: "json-ld" },
        { src: "https://img.invalid/ld/coat-back.jpg", from: "json-ld" },
      ] } },
    }],
  },
  {
    name: "extract reads a transcript a custom element shows through a named slot, and a selector that misses it says where it is",
    page: "transcript.html",
    steps: [
      { op: "extract", args: [{ query: "testosterone" }], answer: { value: { text: "Desire is modulated by the hormone testosterone." } } },
      { op: "extract", args: [{ selector: "main", query: "testosterone" }], answer: { value: { text: "", note: expect.stringContaining("1 line elsewhere on the page") } } },
    ],
  },
  {
    name: "a snapshot leaves out a consent dialog slid below the window once dismissed",
    page: "consent-away.html",
    steps: [{ op: "snapshot", answer: { value: { snapshot: 'main\n  h1 "Contact us"\n  [1] button "Send"' } } }],
  },
  {
    name: "extract reads the dialog open over the page, and says how to read the page behind it",
    page: "modal.html",
    steps: [{ op: "extract", answer: { value: { text: expect.stringMatching(/^Billing\s+Max plan, renews Oct 1\.\s+Close$/), note: expect.any(String) } } }],
  },
  {
    name: "extract reads the page behind a consent dialog open over it, and names the dialog in its note",
    page: "consent-modal.html",
    steps: [{ op: "extract", answer: { value: { text: expect.stringMatching(/^Your accounts\s+Cash account: interest paid monthly\.$/), note: expect.stringContaining('dialog "Web tracking consent preferences" is open over the page; this is the page behind it') } } }],
  },
  {
    name: "extract reads a dialog of cookie switches the agent opened, like any other dialog over the page",
    page: "privacy-settings.html",
    steps: [{ op: "extract", answer: { value: { text: expect.stringContaining("Analytics cookies"), note: expect.stringContaining('selector "body" reads the page behind it') } } }],
  },
  {
    name: "a root or selector of dialog reads the dialog open over the page, a div, and neither a closed dialog element nor the page behind it",
    page: "slate-dialog.html",
    steps: [
      { op: "snapshot", args: [{ root: "dialog" }], answer: { value: { snapshot: expect.stringMatching(/^(?![\s\S]*(fund|expire))[\s\S]*Parent\/Guardian Details 2027[\s\S]*Save/) } } },
      { op: "extract", args: [{ selector: "dialog" }], answer: { value: { text: expect.stringMatching(/^(?![\s\S]*(fund|expire))[\s\S]*Parent\/Guardian Details 2027[\s\S]*Occupation/) } } },
    ],
  },
  {
    name: "a root of [role=dialog] reads the dialog open over the page, not the first one left in it",
    page: "two-dialogs.html",
    steps: [{ op: "snapshot", args: [{ root: "[role=dialog]" }], answer: { value: { snapshot: expect.stringMatching(/^(?![\s\S]*Pick a plan)[\s\S]*Your card is charged today/) } } }],
  },
  {
    name: "a snapshot marks a date field's type and gives a long value whole",
    page: "typed-fields.html",
    steps: [{ op: "snapshot", answer: { value: { snapshot: expect.stringMatching(/type=date, value="2027-01-04"[\s\S]*value="I grew up repairing radios with my grandfather, and that habit of opening things up to see how they work led me to engineering\."/) } } }],
  },
  {
    name: "a root named as a click's answer names a dialog reads that dialog beneath a second one, which a root of dialog reads",
    page: "slate-dialog.html",
    steps: [
      { op: "click", args: ["Save"] }, // opens "1 required field was not completed." over the popup
      { op: "snapshot", args: [{ root: "dialog" }], answer: { value: { snapshot: expect.stringMatching(/^(?![\s\S]*Parent)[\s\S]*1 required field/) } } },
      { op: "snapshot", args: [{ root: 'dialog "Parent/Guardian Details 2027"' }], answer: { value: { snapshot: expect.stringMatching(/^(?![\s\S]*required field)[\s\S]*Occupation/) } } },
    ],
  },
  {
    name: "a root given as a ref from the latest snapshot, bracketed or not, reads that element alone",
    page: "slate-dialog.html",
    steps: [
      { op: "snapshot" }, // [4] button "Save"
      { op: "snapshot", args: [{ root: "[4]" }], answer: { value: { snapshot: expect.stringMatching(/^(?![\s\S]*Cancel)[\s\S]*Save/) } } },
      { op: "extract", args: [{ selector: "4" }], answer: { value: { text: expect.stringMatching(/^(?![\s\S]*Cancel)[\s\S]*Save/) } } },
    ],
  },
  {
    name: "extract reads the whole page when its main region holds little of its text, and says so",
    page: "thin-main.html",
    steps: [{ op: "extract", answer: { value: { text: expect.stringContaining("renews October 12"), note: expect.any(String) } } }],
  },
  {
    name: "extract of a page whose lines hold only placeholder characters waits for its text",
    page: "filler.html",
    // the page puts its text in 800 ms after it loads
    steps: [{ op: "extract", answer: { value: { text: "Reports\n\nReport 1234 was resolved." } } }],
  },
  {
    name: "an open of a page with a few lone invisible lines among its text does not wait on them",
    page: "word-joiner.html",
    steps: [{ op: "loaded", args: [3000], timeout: 1000, answer: { value: { loading: false } } }],
  },
  {
    name: "AWS's token script on a page tells no bot check, and its puzzle tells one once drawn",
    page: "aws-waf.html",
    // the page draws AWS's puzzle 500 ms after it loads
    steps: [
      { op: "eval", args: [`window.__safariHarnessProbe.challenge(${JSON.stringify(PROBE)})`], answer: { value: { ok: true, result: { markers: [] } } } },
      { op: "wait", args: [null, { text: "Solve the puzzle" }], timeout: 2000, answer: { value: { found: true } } },
      {
        op: "eval",
        args: [`window.__safariHarnessProbe.challenge(${JSON.stringify(PROBE)})`],
        answer: { value: { ok: true, result: { markers: ["#captcha-container .amzn-captcha-modal", ".amzn-captcha-modal"] } } },
      },
    ],
  },
  {
    name: "a sign-in step that asks how to send the code lists the ways it offers",
    page: "two-factor-choice.html",
    steps: [{ op: "eval", args: ["window.__safariHarnessProbe.code()"], answer: { value: { ok: true, result: { found: false, methods: ["Authentication app", "Text message", "WhatsApp"] } } } }],
  },
  {
    name: "extract of a page that says it is loading waits for its text, and leaves the loading line out",
    page: "loading.html",
    // the case comes 1 s after the page loads
    steps: [{ op: "extract", answer: { value: { text: expect.stringMatching(/^(?![\s\S]*loading)[\s\S]*Case was received\./) } } }],
  },
  {
    name: "an open waits while the page says it is loading, and says when it no longer is",
    page: "loading.html",
    steps: [{ op: "loaded", args: [3000], answer: { value: { loading: false } } }],
  },
  {
    name: "a page still busy at the limit is read, and said to be still loading",
    page: "busy.html",
    steps: [
      { op: "extract", answer: { value: { text: "Your cases", loading: true } } },
      { op: "loaded", args: [300], answer: { value: { loading: true } } },
    ],
  },
  {
    name: "an extract query that matches no line returns no text, a leading (?i) is dropped, and a query written as a regex is treated as plain text",
    page: "click.html",
    steps: [
      { op: "extract", args: [{ query: "nothing like this" }], answer: { value: { text: "" } } },
      { op: "snapshot", args: [{ query: "(?i)pressed" }], answer: { value: { snapshot: expect.stringContaining("Pressed 0 times") } } },
      { op: "snapshot", args: [{ query: "^Pressed" }], answer: { value: { nodes: 0 } } },
    ],
  },
  {
    name: "a root or selector that matches nothing on a drawn page is refused rather than reading the whole page",
    page: "click.html",
    steps: [
      { op: "snapshot", args: [{ root: "main" }], answer: { error: expect.stringContaining('root "main"') } },
      { op: "extract", args: [{ selector: "main" }], answer: { error: expect.stringContaining('selector "main"') } },
      { op: "extract", args: [{ selector: "main", as: "table" }], answer: { error: expect.stringContaining('selector "main"') } },
    ],
  },
  {
    name: "strict source extraction reads one email and leaves the older threaded message intact",
    page: "threaded-codes.html",
    steps: [
      { op: "extract", args: [{ selector: "#current-email", strict_selector: true }], answer: { value: { text: "New code: 402913" } } },
      { op: "extract", answer: { value: { text: expect.stringMatching(/118822[\s\S]*402913/) } } },
    ],
  },
  {
    name: "strict source extraction refuses a selector matching several emails rather than reading the first",
    page: "threaded-codes.html",
    steps: [
      { op: "extract", args: [{ selector: ".email", strict_selector: true }], answer: { error: "source selector matches 2 elements, not one" } },
      { op: "extract", args: [{ selector: ".email" }], answer: { value: { text: "Old code: 118822" } } },
    ],
  },
  {
    name: "strict source extraction refuses a missing email",
    page: "threaded-codes.html",
    steps: [{ op: "extract", args: [{ selector: "#missing-email", strict_selector: true }], answer: { error: "source selector matches 0 elements, not one" } }],
  },
  {
    name: "strict source extraction refuses an empty selector rather than reading the whole thread",
    page: "threaded-codes.html",
    steps: [{ op: "extract", args: [{ selector: "", strict_selector: true }], answer: { error: "source selector must be a nonempty string" } }],
  },
  {
    name: "strict source extraction refuses a whitespace selector",
    page: "threaded-codes.html",
    steps: [{ op: "extract", args: [{ selector: "  ", strict_selector: true }], answer: { error: "source selector must be a nonempty string" } }],
  },
  {
    name: "strict source extraction refuses invalid css without repeating the selector",
    page: "threaded-codes.html",
    steps: [{ op: "extract", args: [{ selector: "[402913", strict_selector: true }], answer: { error: "source selector is not valid CSS" } }],
  },
  {
    name: "strict source extraction keeps an empty email empty instead of reading another",
    page: "threaded-codes.html",
    steps: [{ op: "extract", args: [{ selector: "#empty-email", strict_selector: true }], answer: { value: { text: "" } } }],
  },
  {
    name: "after a takeover, a window the page opens is announced to the extension once, by the fresh copy",
    page: "popup.html",
    steps: [
      { takeover: true },
      { op: "click", args: ["Open"] },
      {
        sent: true,
        answer: {
          value: [
            { load: 1, message: { __safariHarnessStart: 1 } },
            { load: 1, message: { __safariHarnessReady: 1 } },
            { load: 2, message: { __safariHarnessReady: 1 } },
            { load: 2, message: { __safariHarnessPopup: 1 } },
          ],
        },
      },
    ],
  },
  {
    name: "a link the page clicks from script without putting it in the page announces the tab it opens",
    page: "popup.html",
    steps: [
      { op: "click", args: ["Follow"], answer: { value: { expect: "tab" } } },
      {
        sent: true,
        answer: {
          value: [
            { load: 1, message: { __safariHarnessStart: 1 } },
            { load: 1, message: { __safariHarnessReady: 1 } },
            { load: 1, message: { __safariHarnessPopup: 1, url: "https://example.com/" } },
          ],
        },
      },
    ],
  },
  // A click no action wraps stands in for a real input click.
  {
    name: "a click on a link that opens a tab, outside any action, announces the tab",
    page: "popup.html",
    steps: [
      { op: "eval", args: ["document.getElementById('newtab').click(), true"], answer: { value: { ok: true, result: true } } },
      { sent: true, answer: { value: [{ load: 1, message: { __safariHarnessStart: 1 } }, { load: 1, message: { __safariHarnessReady: 1 } }, { load: 1, message: { __safariHarnessPopup: 1, url: "https://example.com/next" } }] } },
    ],
  },
  // In the 11-16 work sessions 9 shots right after an eval that reloaded
  // its page failed, the page reloading under them.
  {
    name: "an eval whose code sends the page elsewhere says a load is coming",
    page: "blank.html",
    steps: [{ op: "eval", args: ["(location.href = 'empty.html', 1)"], answer: { value: { ok: true, result: 1, expect: "load" } } }],
  },
  {
    name: "an eval whose awaited code sends the page elsewhere says a load is coming",
    page: "blank.html",
    steps: [{ op: "eval", args: ["Promise.resolve().then(() => { location.href = 'empty.html'; return 2; })"], answer: { value: { ok: true, result: 2, expect: "load" } } }],
  },
  {
    name: "an eval that reloads its page says a load is coming",
    page: "blank.html",
    steps: [{ op: "eval", args: ["(location.reload(), 3)"], answer: { value: { ok: true, result: 3, expect: "load" } } }],
  },
  {
    name: "an eval that only sets a handler that reloads the page says no load is coming",
    page: "blank.html",
    steps: [{ op: "eval", args: ["(document.body.onclick = () => location.reload(), 4)"], answer: { value: expect.not.objectContaining({ expect: expect.anything() }) } }],
  },
  {
    name: "an eval that reloads an embedded frame says no load of the tab is coming",
    page: "click-safety-frame-parent.html",
    frames: 1,
    steps: [{ op: "eval", frame: "click-safety-frame-child.html", args: ["(location.reload(), 5)"], answer: { value: expect.not.objectContaining({ expect: expect.anything() }) } }],
  },
  {
    name: "the harness's click on a link that opens a tab announces it once",
    page: "popup.html",
    steps: [
      { op: "click", args: ["New tab"], answer: { value: { expect: "tab" } } },
      { sent: true, answer: { value: [{ load: 1, message: { __safariHarnessStart: 1 } }, { load: 1, message: { __safariHarnessReady: 1 } }, { load: 1, message: { __safariHarnessPopup: 1, url: "https://example.com/next" } }] } },
    ],
  },
  {
    name: "a script popup announces the address resolved from its page base",
    page: "popup.html",
    steps: [
      { pageEval: "(() => { document.head.insertAdjacentHTML('beforeend', '<base href=\"https://example.com/path/\">'); window.open('../next'); return true; })()" },
      { sent: true, answer: { value: [{ load: 1, message: { __safariHarnessStart: 1 } }, { load: 1, message: { __safariHarnessReady: 1 } }, { load: 1, message: { __safariHarnessPopup: 1, url: "https://example.com/next" } }] } },
    ],
  },
  {
    name: "a GET form that opens a tab announces the address with submitted values",
    page: "popup.html",
    steps: [
      { pageEval: "(document.body.insertAdjacentHTML('beforeend', '<form action=\"https://example.com/next?old=1\" target=\"_blank\"><input name=\"action\" value=\"two words\"><input name=\"method\" value=\"test\"><button>Search</button></form>'), true)" },
      { op: "click", args: ["Search"], answer: { value: { expect: "tab" } } },
      { sent: true, answer: { value: [{ load: 1, message: { __safariHarnessStart: 1 } }, { load: 1, message: { __safariHarnessReady: 1 } }, { load: 1, message: { __safariHarnessPopup: 1, url: "https://example.com/next?action=two+words&method=test" } }] } },
    ],
  },
  {
    name: "a scripted link in a closed shadow root announces its popup",
    page: "popup.html",
    steps: [
      { pageEval: "(() => { const root = document.body.appendChild(document.createElement('div')).attachShadow({mode:'closed'}); root.innerHTML = '<a target=\"_blank\" href=\"https://example.com/next\">Link</a>'; root.firstChild.click(); return true; })()" },
      { sent: true, answer: { value: [{ load: 1, message: { __safariHarnessStart: 1 } }, { load: 1, message: { __safariHarnessReady: 1 } }, { load: 1, message: { __safariHarnessPopup: 1, url: "https://example.com/next" } }] } },
    ],
  },
  {
    name: "a wait the old copy still held ends at a takeover, and stops watching the page",
    page: "popup.html",
    steps: [
      // the extension gives up on the answer; the wait stays open in the page
      { op: "wait", args: [null, { text: "never on this page" }], timeout: 100, answer: { error: "bench: wait did not answer within 100 ms" } },
      { takeover: true },
      {
        sent: true,
        answer: {
          value: [
            { load: 1, message: { __safariHarnessStart: 1 } },
            { load: 1, message: { __safariHarnessReady: 1 } },
            { load: 2, message: { __safariHarnessReady: 1 } },
            { load: 1, answer: { value: { found: false } } },
          ],
        },
      },
    ],
  },
  {
    name: "a secret typed before a takeover stays hidden after it, in its field and where the page repeats it",
    page: "type.html",
    steps: [
      { op: "snapshot" }, // [1] textbox "Name"
      { op: "type", args: ["1", "hunter2-secret", { secret: true }], answer: { value: { ok: true, kept: true } } },
      { takeover: true },
      { op: "snapshot", answer: { value: { snapshot: expect.stringContaining('[1] textbox "Name" {focused, filled}') } } },
      { op: "extract", answer: { value: { text: expect.stringContaining("Page saw ...") } } },
    ],
  },
  {
    name: "a snapshot returns the already parsed portion of a loading page after one parser deadline",
    page: "blank.html",
    steps: [
      { op: "eval", args: [`(() => {
        document.body.innerHTML = "<main>First part of the report</main>";
        Object.defineProperty(document, "readyState", { get: () => "loading" });
        const startTimer = globalThis.setTimeout;
        globalThis.setTimeout = (f, ms, ...args) => startTimer(f, ms === 5000 ? 20 : ms, ...args);
        return true;
      })()`], answer: { value: { result: true } } },
      { op: "snapshot", timeout: 1000, answer: { value: { truncated: true, snapshot: expect.stringContaining("First part of the report"), hint: expect.stringContaining("still loading") } } },
    ],
  },
  ...[true, false].map((scroll): Row => ({
    name: `harvest obeys max on an already populated list with scroll ${scroll}`,
    page: "blank.html",
    steps: [
      { pageEval: `(document.body.innerHTML = '<main><article>First sample</article><article>Second sample</article><article>Third sample</article></main>', true)` },
      { op: "harvest", args: [{ selector: "main", item: "article", max: 1, scroll, ms: 3000 }], answer: {
        value: { items: [{ text: "First sample" }], harvested: expect.stringContaining("stopped: at the limit") },
      } },
    ],
  })),
  {
    name: "table row spans stop at the end of their own row groups",
    page: "blank.html",
    steps: [
      { pageEval: `(document.body.innerHTML = '<table><thead><tr><th>Region</th><th>Count</th></tr></thead><tbody><tr><td rowspan="0">North</td><td>1</td></tr><tr><td>2</td></tr></tbody><tbody><tr><td rowspan="5">South</td><td>3</td></tr></tbody><tbody><tr><td>West</td><td>4</td></tr></tbody></table>', true)` },
      { op: "extract", args: [{ as: "table" }], answer: { value: { tables: [{
        kind: "table", headers: ["Region", "Count"], rows: [["North", "1"], ["North", "2"], ["South", "3"], ["West", "4"]],
      }] } } },
    ],
  },
  // Until 12-09 a table, image or chat read kept 20,000 characters of JSON unless maxBytes was set.
  {
    name: "a table, image or chat read past 20,000 characters answers every row, picture and message",
    page: "blank.html",
    steps: [
      { pageEval: `(document.body.innerHTML = '<table><thead><tr><th>Item</th><th>Note</th></tr></thead><tbody>' + Array.from({ length: 1000 }, (_, i) => '<tr><td>Item ' + i + '</td><td>' + 'n'.repeat(30) + '</td></tr>').join('') + '</tbody></table>', true)` },
      { op: "extract", args: [{ as: "table" }], answer: { value: { truncated: false, tables: [{ kind: "table", rows: Array.from({ length: 1000 }, (_, i) => [`Item ${i}`, "n".repeat(30)]) }] } } },
      { pageEval: `(document.body.innerHTML = Array.from({ length: 600 }, (_, i) => '<img width="400" height="400" alt="Picture ' + i + ' ' + 'a'.repeat(40) + '" src="https://img.invalid/' + i + '.jpg">').join(''), true)` },
      { op: "extract", args: [{ as: "images" }], answer: { value: { truncated: false, images: Array.from({ length: 600 }, (_, i) => ({ src: `https://img.invalid/${i}.jpg` })) } } },
      { pageEval: `(document.body.innerHTML = '<div role="log">' + Array.from({ length: 300 }, (_, i) => '<p>Message ' + i + ' ' + 'm'.repeat(100) + '</p>').join('') + '</div>', true)` },
      { op: "extract", args: [{ as: "chat" }], answer: { value: { messages: Array.from({ length: 300 }, (_, i) => ({ text: `Message ${i} ${"m".repeat(100)}` })) } } },
    ],
  },
  {
    name: "a card list reads every card, one with an extra field too, each field in a column of its own by where it sits",
    page: "cards.html",
    steps: [{
      op: "extract",
      args: [{ as: "table" }],
      answer: {
        value: {
          truncated: false,
          tables: [{
            kind: "cards",
            headers: ["p.sponsored", "a.card-link href", "a.card-link > h3.title", "div.drop > span.val", "div.info > span.val", "div.pricing > span.val", "span.spec", "span.spec 2"],
            rows: [
              ["", "file:///cars/101", "2021 BMW M340i", "", "24,100 mi", "$38,900", "AWD", "Automatic"],
              ["", "file:///cars/102", "2022 BMW M340i", "Price drop", "18,020 mi", "$41,250", "RWD", "Automatic"],
              ["", "file:///cars/103", "2020 BMW M340i", "", "40,870 mi", "$33,500", "AWD", "Manual"],
              ["Sponsored", "file:///cars/104", "2023 BMW M340i", "", "9,310 mi", "$47,995", "AWD", "Automatic"],
            ],
          }],
        },
      },
    }],
  },
  {
    name: "extract keeps the text a scrolled box has moved above the window, and not a box placed above the page that the box does not hold",
    page: "inner-scroll.html",
    steps: [
      { pageEval: "(document.querySelector('main').scrollTop = 2000, true)" },
      { op: "extract", answer: { value: { text: "Top of the list." } } },
    ],
  },
  {
    name: "download on a link to the page itself clicks it and saves the file the page's script makes",
    page: "js-download.html",
    steps: [{ op: "download", args: ["Statement"], answer: { value: { name: "statement.pdf", type: "application/pdf" } } }],
  },
  {
    name: "download on a button that opens a web page says so and what to do, rather than saving the page",
    page: "js-download.html",
    steps: [{ op: "download", args: ["Policy"], answer: { error: expect.stringContaining("opens a web page, not a file") } }],
  },
  {
    name: "page-generated downloads do not fetch a destination on another origin",
    page: "js-download.html",
    steps: [
      { pageEval: `(() => { document.body.insertAdjacentHTML("beforeend", '<button id="remote">External export</button>');
        document.getElementById("remote").addEventListener("click", () => window.open("https://downloads.example.test/export.pdf")); return true; })()` },
      { op: "eval", args: [`(() => { window.downloadFetches = 0; window.fetch = () => { window.downloadFetches++; throw new Error("unexpected network request"); }; return true; })()`] },
      { op: "download", args: ["External export"], answer: { error: expect.stringContaining("choose its direct download link") } },
      { op: "eval", args: ["window.downloadFetches"], answer: { value: { result: 0 } } },
    ],
  },
  {
    name: "the generic fetch tool leaves Slack API calls to its approved client and still reads files",
    page: "blank.html",
    steps: [
      { op: "eval", args: [`(() => {
        window.slackFixtureRequests = [];
        window.fetch = (url) => {
          window.slackFixtureRequests.push(url.hostname);
          return Promise.resolve(new Response("fixture file"));
        };
        return true;
      })()`], answer: { value: { result: true } } },
      { op: "fetch", args: ["https://app.slack.com/api/fixtures.info", { method: "GET" }],
        answer: { error: expect.stringContaining("draft approval"), failure: { code: "blocked", effect: "none" } } },
      { op: "fetch", args: ["https://files.slack.com/fixture-file", { method: "POST" }],
        answer: { error: expect.stringContaining("draft approval"), failure: { code: "blocked", effect: "none" } } },
      { op: "fetch", args: ["https://files.slack.com/fixture-file"], answer: { value: { status: 200, text: "fixture file" } } },
      { op: "eval", args: ["window.slackFixtureRequests"], answer: { value: { result: ["files.slack.com"] } } },
    ],
  },
  {
    name: "a response body longer than the log's start comes back whole",
    page: "net-body.html",
    steps: [
      { pageEval: `(() => {
        window.observedBodyReplies = 0;
        document.addEventListener("__sh_net_body_answer", () => window.observedBodyReplies++);
        return true;
      })()` },
      { op: "wait", args: [null, { text: "done" }] }, // both bodies read by the page
      { op: "netBody", args: [loggedAs(SMALL_BODY)], answer: { value: { text: SMALL_BODY, truncated: false, arriving: false } } },
      { pageEval: "window.observedBodyReplies", answer: { value: 0 } },
    ],
  },
  {
    name: "console capture keeps its records off window and preserves uncaught errors across a stop",
    page: "blank.html",
    steps: [
      { pageEval: `new Promise((resolve) => {
        addEventListener("error", () => resolve(true), { once: true });
        queueMicrotask(() => { throw new Error("fixture startup error"); });
      })`, answer: { value: true } },
      { pageEval: `(() => {
        const capture = window[Symbol.for("browser-harness.page")].captureConsole;
        if (!capture) return null;
        const before = capture("read").entries;
        capture("start");
        const push = Array.prototype.push;
        let liveRow = false;
        Array.prototype.push = function (...rows) {
          if (rows.some((row) => row?.text === "fixture warning")) liveRow = true;
          return push.apply(this, rows);
        };
        try { console.warn("fixture warning"); } finally { Array.prototype.push = push; }
        const during = capture("read").entries;
        capture("stop");
        console.warn("not retained");
        const after = capture("read").entries;
        return { before, during, liveRow, unchanged: JSON.stringify(before) === JSON.stringify(after),
          exposed: Object.hasOwn(window, Symbol.for("browser-harness.capture")) };
      })()`, answer: { value: {
        before: [expect.objectContaining({ uncaught: true, text: expect.any(String) })],
        during: [expect.objectContaining({ uncaught: true }), expect.objectContaining({ level: "warn", text: "fixture warning" })],
        unchanged: true,
        liveRow: false,
        exposed: false,
      } } },
    ],
  },
  {
    name: "a network response repeating protected input is redacted after the content script reloads",
    page: "type.html",
    steps: [
      { op: "snapshot" },
      { op: "type", args: ["1", "fixture-secret-text", { secret: true }], answer: { value: { ok: true } } },
      { pageEval: `(() => {
        Date.now = () => 1000;
        const address = "data:text/plain,begin%3Afixture-secret-t%65xt%3Aend";
        return fetch(address).then((response) => response.text()).then((text) => text === "begin:fixture-secret-text:end");
      })()`, answer: { value: true } },
      { takeover: true },
      { op: "eval", args: [`(browser.runtime.sendMessage = () => Promise.reject(new Error("the extension reloaded")), true)`] },
      { op: "netBody", args: [{ url: "data:text/plain,begin%3Afixture-secret-t%65xt%3Aend", t: 1000 }],
        answer: { value: { text: "begin:...:end", truncated: false, arriving: false } } },
    ],
  },
  {
    name: "the page can read event-stream responses without retaining their bodies in the request log",
    page: "blank.html",
    steps: [
      { pageEval: "(() => { Date.now = () => 1000; return fetch('data:text/event-stream,data%3A%20fixture').then((response) => response.text()); })()", answer: { value: "data: fixture" } },
      { op: "netBody", args: [{ url: "data:text/event-stream,data%3A%20fixture", t: 1000 }], answer: { error: expect.stringContaining("no longer kept") } },
    ],
  },
  {
    name: "two responses with the same address prefix retain different request bodies, and one address and timestamp twice is ambiguous",
    page: "net-body.html",
    steps: [
      { op: "wait", args: [null, { text: "done" }] },
      {
        pageEval: `(async () => {
          const twin = "data:text/plain,twin-" + "x".repeat(600);
          await Promise.all([fetch(twin).then((r) => r.text()), fetch(twin).then((r) => r.text())]);
          const net = window[Symbol.for("browser-harness.page")].net;
          const entries = net.log.filter(row => row.url.startsWith("data:text/plain,same-"));
          document.body.dataset.requestKeys = JSON.stringify(entries.map(({ request }) => ({ request })));
          const twins = net.log.filter(row => row.url === twin);
          document.body.dataset.legacyKey = JSON.stringify({ url: twins[0].url, t: twins[0].t });
          return true;
        })()`,
        answer: { value: true },
      },
      { op: "eval", args: [`(async () => {
        const read = key => __benchSend(JSON.stringify({ op: "netBody", args: [key] })).then(JSON.parse);
        const answers = await Promise.all(JSON.parse(document.body.dataset.requestKeys).map(read));
        const pieces = answers.map(({ value }) => value.text.split("-").at(-1)).sort();
        const ambiguous = (await read(JSON.parse(document.body.dataset.legacyKey))).error;
        return { pieces, ambiguous };
      })()`], answer: { value: { result: { pieces: ["first", "second"], ambiguous: expect.stringContaining("ambiguous") } } } },
      { pageEval: `(() => {
        const state = window[Symbol.for("browser-harness.page")];
        const diagnostic = state.net.log;
        const original = diagnostic[0].request;
        diagnostic[0].request = "local-copy";
        diagnostic.length = 0;
        return { controls: ["armed", "accept", "text", "catching"].filter((key) => Object.hasOwn(state, key)),
          kept: state.net.log[0]?.request === original };
      })()`, answer: { value: { controls: [], kept: true } } },
      { pageEval: "(window[Symbol.for('browser-harness.page')].setNet(false), true)" },
      { op: "eval", args: [`__benchSend(JSON.stringify({ op: "netBody", args: [JSON.parse(document.body.dataset.requestKeys)[0]] })).then((answer) => JSON.parse(answer).error)`],
        answer: { value: { result: expect.stringContaining("no longer kept") } } },
    ],
  },
  {
    name: "a response body past 90,000 characters comes back whole",
    page: "net-body.html",
    steps: [
      { op: "wait", args: [null, { text: "done" }] },
      { op: "netBody", args: [loggedAs(LARGE_BODY)], answer: { value: { text: LARGE_BODY, truncated: false, arriving: false } } },
    ],
  },
  {
    name: "the body of a request thirty requests back still comes back whole",
    page: "net-many.html",
    steps: [
      { op: "wait", args: [null, { text: "done" }] },
      { op: "netBody", args: [loggedAs(`body-0-${"x".repeat(1000)}`)], answer: { value: { text: `body-0-${"x".repeat(1000)}`, truncated: false } } },
    ],
  },
  {
    name: "past 2 million characters of bodies the oldest still comes back whole",
    page: "net-budget.html",
    steps: [
      { op: "wait", args: [null, { text: "done" }], timeout: 15000 },
      { op: "netBody", args: [loggedAs(`big-00-${"b".repeat(89_993)}`)], answer: { value: { text: `big-00-${"b".repeat(89_993)}`, truncated: false } } },
      { op: "netBody", args: [loggedAs(`big-24-${"b".repeat(89_993)}`)], answer: { value: { text: `big-24-${"b".repeat(89_993)}`, truncated: false } } },
    ],
  },
  {
    name: "fillCard puts the card's number, expiry in the field's own shape, code, name, and billing ZIP in a checkout, leaves a gift card and the shipping ZIP alone, and no answer holds the number or code",
    page: "card-form.html",
    steps: [
      { op: "fillCard", args: ["", { number: "4242424242424242", month: 7, year: 2029, csc: "123", name: "Ada Lovelace", zip: "94107" }, ["4242424242424242", "123"]], answer: { value: { ok: true, filled: ["number", "expiry", "security code", "name", "zip"] } } },
      { op: "snapshot", answer: { value: { snapshot: expect.not.stringMatching(/4242424242424242|value="123"/) } } },
      { op: "click", args: ["Check"] },
      { op: "extract", answer: { value: { text: expect.stringMatching(/ending 4242, expiring 07 \/ 29, code (?!123)\S*, for Ada Lovelace, billing ZIP 94107\. Gift card "", shipping ZIP ""\./) } } },
      { op: "extract", answer: { value: { text: expect.not.stringContaining("4242424242424242") } } },
    ],
  },
  {
    name: "fillCard on a page no longer on the site the card was sent for fills nothing",
    page: "card-form.html",
    steps: [
      { op: "fillCard", args: ["shop.example", { number: "4242424242424242", month: 7, year: 2029, csc: "123", name: "Ada Lovelace", zip: "94107" }, []], answer: { error: expect.stringContaining("nothing was filled") } },
      { op: "click", args: ["Check"] },
      { op: "extract", answer: { value: { text: expect.stringMatching(/Got card\s+ending , expiring , code , for , billing ZIP \./) } } },
    ],
  },
  {
    name: "fillCard picks the month and year in lists, splits the name into first and last, finds an unmarked number field by its label, and leaves a birth year alone",
    page: "card-lists.html",
    steps: [
      { op: "fillCard", args: ["", { number: "4242424242424242", month: 7, year: 2029, csc: "123", name: "Ada Lovelace", zip: "94107" }, ["4242424242424242", "123"]], answer: { value: { ok: true, filled: ["first name", "last name", "number", "expiry month", "expiry year", "security code"] } } },
      { op: "click", args: ["Check"] },
      { op: "extract", answer: { value: { text: expect.stringContaining('Card ending 4242, month 07 - July, year 2029, code length 3, holder Ada / Lovelace, birth year "".') } } },
    ],
  },
  {
    name: "fillCard fills a card processor's frame, the expiry as its MM/YYYY, and the page around it, which holds no card fields, takes nothing",
    page: "card-frames.html",
    frames: 1,
    steps: [
      { op: "fillCard", args: ["", { number: "4242424242424242", month: 7, year: 2029, csc: "123", name: "Ada Lovelace", zip: "94107" }, ["4242424242424242", "123"]], answer: { error: "the card fields are gone; nothing was filled" } },
      { op: "fillCard", args: ["", { number: "4242424242424242", month: 7, year: 2029, csc: "123", zip: "94107" }, ["4242424242424242", "123"]], frame: "card-processor.html", answer: { value: { ok: true, filled: ["number", "expiry", "security code", "zip"] } } },
      { op: "click", args: ["Check"], frame: "card-processor.html" },
      { op: "extract", frame: "card-processor.html", answer: { value: { text: expect.stringContaining("Card ending 4242, expiring 07/2029, code length 3, ZIP 94107.") } } },
    ],
  },
  // On 09-30 (01a0f14c) a[href="/apply/frm?…"], copied from a snapshot,
  // matched nothing on Slate, whose links say href="frm?…": the snapshot
  // shows where a link goes, and CSS compared the attribute as written.
  {
    name: "a selector's href matches a link written relative, by the address it resolves to, in either form a snapshot shows",
    page: "relative-link.html",
    steps: [
      { op: "snapshot", answer: { value: { snapshot: expect.stringContaining('link "Activities" /apply/frm?6c134363') } } },
      { op: "click", args: ['a[href="/apply/frm?6c134363"]'] },
      { op: "extract", answer: { value: { text: expect.stringContaining("Opened Activities") } } },
      { op: "click", args: ["nav a[href='file:///apply/frm?b8062e25']"] },
      { op: "extract", answer: { value: { text: expect.stringContaining("Opened Read This First") } } },
      { op: "click", args: ['a[href="/apply/frm?0000"]'], answer: { error: expect.stringMatching(/^nothing on the page matches/) } },
    ],
  },
  // On 11-09 a quarter of spiegel.de's snapshot was addresses a line above
  // had already given: a teaser's picture, title, and kicker link alike.
  {
    name: "a link to the address a line above gave reads that line's ref, still acts on its own element, and a query's lines and a read for a file keep the address",
    page: "repeat-links.html",
    steps: [
      { op: "snapshot", answer: { value: { snapshot: expect.stringContaining('[3] link "2 hours ago" /item?id=1\n[4] link "30 comments" =[3]\n[5] link "Story two" https://example.org/two\n87 points by\n[6] link "ada" =[2]\n') } } },
      // the same path under different long queries: each prints its whole address
      { op: "snapshot", answer: { value: { snapshot: expect.stringContaining('[9] link "Free Shipping" /s?k=usb+c+charger&rh=n%3A2407761011%2Cp_n_feature_four_browse-bin%3A1\n  [10] link "Get It Tomorrow" /s?k=usb+c+charger&rh=n%3A2407761011%2Cp_n_feature_four_browse-bin%3A2') } } },
      { op: "click", args: ["4"] },
      { op: "extract", answer: { value: { text: expect.stringContaining("Opened 30 comments") } } },
      { op: "snapshot", args: [{ query: "item?id=1" }], answer: { value: { snapshot: '[3] link "2 hours ago" /item?id=1\n[4] link "30 comments" /item?id=1' } } },
      { op: "snapshot", args: [{ everyAddress: true }], answer: { value: { snapshot: expect.stringContaining('[3] link "2 hours ago" /item?id=1\n[4] link "30 comments" /item?id=1\n') } } },
    ],
  },
  {
    name: "extract bypasses an auto-opened empty search overlay and an anchor-based cookie banner while naming both",
    page: "empty.html",
    steps: [
      {
        pageEval: `(document.body.innerHTML = '<main><h1>Gemma Models</h1><p>' + 'Real documentation text about Gemma open models. '.repeat(10) + '</p></main><div role="dialog" aria-label="Search"><button>Close</button><input type="search" placeholder="Search"></div>', true)`,
      },
      {
        op: "extract",
        answer: {
          value: {
            text: expect.stringMatching(/Gemma Models[\s\S]*Real documentation text about Gemma open models/),
            note: expect.stringContaining('dialog "Search" is open over the page'),
          },
        },
      },
      {
        pageEval: `(document.body.innerHTML = '<main><h1>Kaggle Competition</h1><p>' + 'Competition overview and evaluation metric details. '.repeat(10) + '</p></main><div role="dialog"><p>We use cookies on Kaggle to deliver our services and analyze web traffic.</p><a tabindex="0">OK, Got it.</a></div>', true)`,
      },
      {
        op: "extract",
        answer: {
          value: {
            text: expect.stringMatching(/Kaggle Competition[\s\S]*Competition overview and evaluation metric details/),
            note: expect.stringContaining("open over the page; this is the page behind it"),
          },
        },
      },
    ],
  },
  {
    name: "extract as chat reads Discord chat-messages logs with date separators and grouped follow-up authors",
    page: "empty.html",
    steps: [
      {
        pageEval: `(document.body.innerHTML = '<ol data-list-id="chat-messages"><li role="separator"><span>December 1, 2026</span></li><li id="chat-messages-1-1"><h3><span id="message-username-1" class="username_abc">alice</span><time datetime="2026-12-01T18:00:00.000Z">10:00 AM</time></h3><div id="message-content-1">Hello everyone</div></li><li id="chat-messages-1-2"><time datetime="2026-12-01T18:01:00.000Z">10:01 AM</time><div id="message-content-2">Follow-up message</div></li></ol>', true)`,
      },
      {
        op: "extract",
        args: [{ as: "chat" }],
        answer: {
          value: {
            messages: [
              { from: "page", text: "December 1, 2026" },
              { from: "alice (10:00 AM)", text: "Hello everyone" },
              { from: "alice (10:01 AM)", text: "Follow-up message" },
            ],
          },
        },
      },
    ],
  },
  {
    name: "clicking or pressing Space on an unchanged toggle records unchangedToggle in the receipt, while a toggling switch does not",
    page: "empty.html",
    steps: [
      {
        pageEval: `(() => {
          document.body.innerHTML = '<div role="checkbox" aria-checked="false" tabindex="0">Accept terms</div><div role="switch" aria-checked="false" tabindex="0">Dark mode</div>';
          const sw = document.querySelector('[role="switch"]');
          sw.onclick = () => sw.setAttribute("aria-checked", sw.getAttribute("aria-checked") === "true" ? "false" : "true");
          return true;
        })()`,
      },
      {
        op: "click",
        args: ["Accept terms"],
        answer: { value: { ok: true, receipt: { unchangedToggle: { kind: "checkbox", who: 'checkbox "Accept terms"', state: "unchecked" } } } },
      },
      {
        op: "press",
        args: ["Accept terms", " "],
        answer: { value: { ok: true, receipt: { unchangedToggle: { kind: "checkbox", who: 'checkbox "Accept terms"', state: "unchecked" } } } },
      },
      {
        op: "click",
        args: ["Dark mode"],
        answer: { value: { ok: true, receipt: expect.not.objectContaining({ unchangedToggle: expect.anything() }) } },
      },
    ],
  },
  {
    name: "extract with scroll honors maxScrolls and stops at the scroll limit",
    page: "empty.html",
    steps: [
      {
        pageEval: `(() => {
          document.body.innerHTML = '<main><ul id="feed" style="height:120px;overflow:auto;list-style:none;margin:0;padding:0"><li style="height:90px">Item 1</li><li style="height:90px">Item 2</li><li style="height:90px">Item 3</li><li style="height:90px">Item 4</li></ul></main>';
          const feed = document.getElementById("feed");
          let next = 5;
          feed.addEventListener("scroll", () => {
            if (next > 12) return;
            const li = document.createElement("li");
            li.style.height = "90px";
            li.textContent = "Item " + next++;
            feed.append(li);
          });
          return true;
        })()`,
      },
      {
        op: "extract",
        args: [{ selector: "#feed", scroll: true, maxScrolls: 1, ms: 3000 }],
        answer: { value: { harvested: expect.stringMatching(/^scrolled 1 time, .*stopped: at the limit$/) } },
      },
    ],
  },
]);

benchRows("Search result collectors in WebKit", [
  {
    name: "Google returns a result that quotes a verification prompt, but detects the actual form",
    page: "type.html",
    steps: [
      { pageEval: `document.body.innerHTML = '<main id="rso"><div data-rpos="1"><a href="https://fixture.invalid/guide"><h3>Troubleshooting guide</h3></a><p>Google showed unusual traffic in the example.</p></div></main>'`, answer: { value: expect.any(String) } },
      { op: "eval", args: [googleCollector], answer: { value: { result: { captcha: false, results: [{ title: "Troubleshooting guide", url: "https://fixture.invalid/guide" }] } } } },
      { pageEval: `document.body.innerHTML = '<main><h1>Unusual traffic</h1><form id="captcha-form"><iframe title="reCAPTCHA"></iframe></form></main>'`, answer: { value: expect.any(String) } },
      { op: "eval", args: [googleCollector], answer: { value: { result: { captcha: true, results: [] } } } },
    ],
  },
  {
    name: "Bing returns a result that quotes a verification prompt, but detects the actual form",
    page: "type.html",
    steps: [
      { pageEval: `document.body.innerHTML = '<ol id="b_results"><li class="b_algo"><h2><a href="https://fixture.invalid/guide">Troubleshooting guide</a></h2><p>One last step: verify you are a human.</p></li><li class="b_pag"></li></ol>'`, answer: { value: expect.any(String) } },
      { op: "eval", args: [bingCollector], answer: { value: { result: { captcha: false, results: [{ title: "Troubleshooting guide", url: "https://fixture.invalid/guide" }] } } } },
      { pageEval: `document.body.innerHTML = '<main><h1>One last step</h1><form id="b_captcha"><label>Verification<input></label></form></main>'`, answer: { value: expect.any(String) } },
      { op: "eval", timeout: 8000, args: [bingCollector], answer: { value: { result: { captcha: true, results: [] } } } },
    ],
  },
  // Until 12-09 both cut a snippet at 600 characters.
  {
    name: "Google and Bing keep a result's snippet whole, past 600 characters",
    page: "type.html",
    steps: [
      { pageEval: `document.body.innerHTML = '<main id="rso"><div data-rpos="1"><a href="https://fixture.invalid/guide"><h3>Troubleshooting guide</h3></a><p>${LONG_SNIPPET}</p></div></main>'`, answer: { value: expect.any(String) } },
      { op: "eval", args: [googleCollector], answer: { value: { result: { results: [{ title: "Troubleshooting guide", snippet: LONG_SNIPPET }] } } } },
      { pageEval: `document.body.innerHTML = '<ol id="b_results"><li class="b_algo"><h2><a href="https://fixture.invalid/guide">Troubleshooting guide</a></h2><p>${LONG_SNIPPET}</p></li></ol>'`, answer: { value: expect.any(String) } },
      { op: "eval", args: [bingCollector], answer: { value: { result: { results: [{ title: "Troubleshooting guide", snippet: LONG_SNIPPET }] } } } },
    ],
  },
]);

const hidden = [
  ["near-transparent layers", "opacity:0.01"],
  ["near-transparent ink", "color:rgba(0,0,0,0.004)"],
  ["tiny type", "font-size:1.1px"],
  ["matching foreground and background", "color:rgb(30,30,30);background:rgb(30,30,30)"],
  ["empty inset clipping", "clip-path:inset(100%)"],
  ["empty circular clipping", "clip-path:circle(0)"],
  ["empty polygon clipping", "clip-path:polygon(0px 0px,10px 0px,20px 0px)"],
  ["scaled-away text", "display:inline-block;transform:scale(0.001)"],
  ["indented overflow", "display:inline-block;width:120px;overflow:hidden;white-space:nowrap;text-indent:-9999px"],
  ["text indented outside the page", "display:inline-block;width:120px;white-space:nowrap;text-indent:-9999px"],
];

const rows: Row[] = hidden.map(([name, style]) => ({
  name: `snapshot and extraction exclude ${name}, including ancestor names`,
  page: "blank.html",
  steps: [
    { pageEval: `document.body.innerHTML = ${JSON.stringify(`<button>Save<span style="${style}">Hidden label</span></button>`)}` },
    { op: "snapshot", answer: { value: { snapshot: '[1] button "Save"' } } },
    { op: "extract", answer: { value: { text: "Save" } } },
  ],
}));
rows.push(
  {
    name: "visible low-contrast ink and nonempty clipping retain their words",
    page: "blank.html",
    steps: [
      { pageEval: `document.body.innerHTML = '<p style="opacity:0.1">Visible layer</p><p style="color:rgba(0,0,0,0.1)">Visible ink</p><p style="clip-path:inset(0)">Visible clip</p>'` },
      { op: "snapshot", answer: { value: { snapshot: expect.stringMatching(/Visible layer.*Visible ink.*Visible clip/s) } } },
    ],
  },
  {
    name: "several individually visible layers cannot reveal imperceptible text",
    page: "blank.html",
    steps: [
      { pageEval: `document.body.innerHTML = '<p>Visible words</p><div style="opacity:0.2"><span style="opacity:0.2">Hidden words</span></div>'` },
      { op: "snapshot", answer: { value: { snapshot: "Visible words" } } },
      { op: "extract", answer: { value: { text: "Visible words" } } },
    ],
  },
  {
    name: "a clipped decorative icon cannot name a visible button",
    page: "blank.html",
    steps: [
      { pageEval: `document.body.innerHTML = '<button><img alt="Hidden label" style="clip-path:inset(100%)" width="100" height="20"></button>'` },
      { op: "snapshot", answer: { value: { snapshot: expect.not.stringContaining("Hidden label") } } },
    ],
  },
  {
    name: "visible extraction skips hidden subtrees and measures a clipped box only once",
    page: "blank.html",
    steps: [
      { pageEval: `document.body.innerHTML = '<main id="sample"><div id="hiddenBranch" style="display:none"><span id="hiddenChild">Not drawn</span></div><p id="clipped" style="clip-path:inset(100%)">Clipped text</p><p style="visibility:hidden">Not visible <span style="visibility:visible">Visible words</span></p></main>'` },
      { op: "eval", args: [`(() => {
        const measure = Element.prototype.getBoundingClientRect;
        window.layoutReads = { hiddenBranch: 0, hiddenChild: 0, clipped: 0 };
        Element.prototype.getBoundingClientRect = function () {
          if (Object.hasOwn(window.layoutReads, this.id)) window.layoutReads[this.id]++;
          return measure.call(this);
        };
        return true;
      })()`] },
      { op: "extract", args: [{ selector: "#sample" }], answer: { value: { text: "Visible words" } } },
      { op: "eval", args: ["window.layoutReads"], answer: { value: { result: { hiddenBranch: 0, hiddenChild: 0, clipped: 1 } } } },
    ],
  },
);
benchRows("Hidden text in WebKit", rows);

benchRows("Extension audit regressions in WebKit", [
  {
    name: "default white canvas hides white and near-identical RGB decoys without hiding gradient hero text",
    page: "blank.html",
    steps: [
      { pageEval: `document.body.innerHTML = '<p style="color:rgb(255,255,255)">White decoy</p><p style="color:rgb(30,30,30);background:rgb(32,32,32)">Near decoy</p><p style="color:rgba(0,0,0,0.1)">Faint visible</p><div style="background-image:linear-gradient(rgb(0,0,0),rgb(34,34,34))"><p style="color:rgb(255,255,255)">Gradient text</p></div>'` },
      { op: "extract", answer: { value: { text: "Faint visible\n\nGradient text" } } },
    ],
  },
  {
    name: "isolated eval tolerates a trailing line comment",
    page: "blank.html",
    steps: [
      { op: "eval", args: ["1 + 2 // trailing comment"], answer: { value: { result: 3 } } },
    ],
  },
  {
    name: "select supports role=button listbox triggers and search combobox filtering",
    page: "blank.html",
    steps: [
      {
        pageEval: `(() => {
          document.body.innerHTML = '<div id="trigger" role="button" tabindex="0" aria-haspopup="listbox" aria-controls="optlist" aria-expanded="false">Choose</div><div id="optlist" role="listbox" style="display:none"><div role="option" id="pick-a">Alpha</div></div><input id="searchbox" type="search" role="combobox" aria-label="Filter" aria-autocomplete="list" aria-controls="slist" aria-expanded="false"><div id="slist" role="listbox"></div>';
          const trigger = document.getElementById("trigger");
          const optlist = document.getElementById("optlist");
          trigger.onclick = () => { optlist.style.display = "block"; trigger.setAttribute("aria-expanded", "true"); };
          document.getElementById("pick-a").onclick = () => { trigger.textContent = "Alpha"; optlist.style.display = "none"; trigger.setAttribute("aria-expanded", "false"); };
          const box = document.getElementById("searchbox");
          box.addEventListener("input", () => {
            if (box.value.toLowerCase() !== "paris") return;
            box.setAttribute("aria-expanded", "true");
            document.getElementById("slist").innerHTML = '<div role="option">Paris</div>';
            document.querySelector("#slist [role=option]").onclick = () => { box.value = "Paris"; box.setAttribute("aria-expanded", "false"); };
          });
          return true;
        })()`,
      },
      { op: "select", args: ["#trigger", "Alpha"], answer: { value: { ok: true, value: "Alpha" } } },
      { op: "select", args: ["Filter", "Paris"], answer: { value: { ok: true, value: "Paris" } } },
      { pageEval: "document.getElementById('searchbox').value", answer: { value: "Paris" } },
    ],
  },
  {
    name: "press on disabled control and clickAt off-page return failure with effect none",
    page: "blank.html",
    steps: [
      { pageEval: `(document.body.innerHTML = '<button id="dis" disabled>Save</button>', true)` },
      { op: "press", args: ["#dis", "Enter"], answer: { failure: { effect: "none" } } },
      { op: "clickAt", args: [-10, -10], answer: { error: "no element at point", failure: { effect: "none" } } },
    ],
  },
  {
    name: "replaceEditable edits contenteditable elements inside same-origin inline iframes",
    page: "blank.html",
    steps: [
      { pageEval: `(document.body.innerHTML = '<iframe id="edframe" srcdoc="<div id=ed contenteditable=true role=textbox aria-label=Note>old</div>"></iframe>', true)` },
      { op: "wait", args: [null, { ready: true }] },
      { op: "snapshot" },
      { op: "type", args: ["Note", "updated", { noWaitAfter: true }], answer: { value: { ok: true, kept: true } } },
      { pageEval: "document.getElementById('edframe').contentDocument.getElementById('ed').textContent", answer: { value: "updated" } },
    ],
  },
  {
    name: "pageFetch blocks encoded path traversal onto Slack /api routes",
    page: "blank.html",
    steps: [
      { op: "eval", args: ["(() => { window.slackTraversed = 0; window.fetch = () => { window.slackTraversed++; return Promise.resolve(new Response('ok')); }; return true; })()"] },
      { op: "fetch", args: ["https://app.slack.com/foo/%2e%2e/api/chat.postMessage", { method: "GET" }], answer: { error: expect.stringContaining("draft approval"), failure: { code: "blocked", effect: "none" } } },
      { op: "eval", args: ["window.slackTraversed"], answer: { value: { result: 0 } } },
    ],
  },
  {
    name: "snapshot surfaces aria-current, aria-sort, and aria-valuenow/valuemax states",
    page: "blank.html",
    steps: [
      {
        pageEval: `(document.body.innerHTML = '<nav><a href="/step2" aria-current="page">Step 2</a></nav><div role="table"><div role="row"><div role="columnheader" aria-sort="ascending" tabindex="0">Date</div></div></div><div role="slider" aria-label="Volume" aria-valuenow="40" aria-valuemax="100" tabindex="0"></div>', true)`,
      },
      {
        op: "snapshot",
        answer: {
          value: {
            snapshot: expect.stringMatching(/link "Step 2" \/step2 \{current=page\}[\s\S]*columnheader "Date" \{sort=ascending\}[\s\S]*slider "Volume" \{value=40\/100\}/),
          },
        },
      },
    ],
  },
  {
    name: "extract as table filters hidden HTML rows and supports ARIA captions, multi-row headers, and aria-colindex/span",
    page: "blank.html",
    steps: [
      {
        pageEval: `(document.body.innerHTML = '<table><thead><tr><th>Item</th><th>Qty</th></tr></thead><tbody><tr style="display:none"><td>Hidden</td><td>9</td></tr><tr><td>Visible</td><td>2</td></tr></tbody></table><h2 id="grid-cap">Quarterly Revenue</h2><div role="grid" aria-labelledby="grid-cap"><div role="row"><span role="columnheader" aria-colindex="1" aria-rowspan="2">Metric</span><span role="columnheader" aria-colindex="2" aria-colspan="2">Total</span></div><div role="row"><span role="columnheader" aria-colindex="2">Q1</span><span role="columnheader" aria-colindex="3">Q2</span></div><div role="row"><span role="gridcell" aria-colindex="1">Rev</span><span role="gridcell" aria-colindex="3">20</span></div></div>', true)`,
      },
      {
        op: "extract",
        args: [{ as: "table" }],
        answer: {
          value: {
            tables: [
              { kind: "table", headers: ["Item", "Qty"], rows: [["Visible", "2"]] },
              { kind: "table", caption: "Quarterly Revenue", headers: ["Metric", "Total / Q1", "Total / Q2"], rows: [["Rev", "", "20"]] },
            ],
            truncated: false,
          },
        },
      },
    ],
  },
]);
