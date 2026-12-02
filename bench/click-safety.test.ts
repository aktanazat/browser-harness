import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { benchRows, runner, type Row, type Step } from "./bench.ts";

const targets = "click-safety-targets.html";
const identity = "click-safety-identity.html";
const evaluate = (source: string, result: unknown): Step => ({ op: "eval", args: [source], answer: { value: { ok: true, result } } });
// what a click refused before its first event carries (failures.ts)
const unsent = { code: "stale_view", effect: "none" };
const state = (expression: string, result: unknown): Step => evaluate(`(() => {
  const safety = JSON.parse(document.body.dataset.safety);
  return (${expression});
})()`, result);
const approvals = (result: string[]): Step => evaluate("JSON.parse(document.body.dataset.approvals)", result);
const redraw = (ids: string[], copyRefs = false, move = false): Step => evaluate(`(() => {
  const command = document.getElementById("draw-command");
  command.value = ${JSON.stringify(JSON.stringify({ ids, copyRefs, move }))};
  command.dispatchEvent(new Event("change", { bubbles: true }));
  return true;
})()`, true);
const cover = (selector: string): Step => evaluate(`(() => {
  const target = document.querySelector(${JSON.stringify(selector)});
  target.scrollIntoView({ block: "center", behavior: "instant" });
  const rect = target.getBoundingClientRect();
  const notice = document.createElement("div");
  notice.textContent = "Blocking notice";
  notice.style.cssText = "position:fixed;z-index:10000;background:white";
  Object.assign(notice.style, { left: rect.left + "px", top: rect.top + "px", width: rect.width + "px", height: rect.height + "px" });
  document.body.append(notice);
  return true;
})()`, true);
const relabel = (name: string): Step => evaluate(`(() => {
  document.querySelector("#descendant span").textContent = ${JSON.stringify(name)};
  return true;
})()`, true);
// A dialog over #descendant holding buttons; each press is kept in
// body.dataset.pressed, and a press on the one named `closes` takes the
// dialog away (null: none does). inline: a plain box laid over it in the
// page instead, as an inline editor is, no dialog and not fixed.
const coverDialog = (buttons: string, closes: string | null, inline = false): Step => evaluate(`(() => {
  const target = document.getElementById("descendant");
  target.scrollIntoView({ block: "center", behavior: "instant" });
  const rect = target.getBoundingClientRect();
  const inline = ${inline};
  const dialog = document.createElement("div");
  if (!inline) dialog.setAttribute("role", "dialog");
  dialog.setAttribute("aria-label", "Confirm your address");
  dialog.style.cssText = (inline ? "position:absolute" : "position:fixed") + ";z-index:10000;background:white";
  const x = inline ? scrollX : 0, y = inline ? scrollY : 0;
  Object.assign(dialog.style, { left: rect.left + x - 20 + "px", top: rect.top + y - 20 + "px", width: rect.width + 240 + "px", height: rect.height + 40 + "px" });
  dialog.innerHTML = '<div style="position:absolute;right:0;top:0">' + ${JSON.stringify(buttons)} + "</div>";
  document.body.dataset.pressed = "[]";
  for (const button of dialog.querySelectorAll("button")) button.addEventListener("click", () => {
    document.body.dataset.pressed = JSON.stringify([...JSON.parse(document.body.dataset.pressed), button.textContent]);
    if (button.textContent === ${JSON.stringify(closes)}) dialog.remove();
  });
  document.body.append(dialog);
  return true;
})()`, true);

const clickEvents = ["pointerdown", "mousedown", "pointerup", "mouseup", "click"];
const recordInputs = (selector: string): Step => evaluate(`(() => {
  document.body.dataset.inputs = "[]";
  const target = document.querySelector(${JSON.stringify(selector)});
  for (const type of ${JSON.stringify(clickEvents)}) target.addEventListener(type, (event) => {
    const inputs = JSON.parse(document.body.dataset.inputs);
    inputs.push(event.type);
    document.body.dataset.inputs = JSON.stringify(inputs);
  });
  return true;
})()`, true);
const inputs = (result: string[]): Step => evaluate("JSON.parse(document.body.dataset.inputs)", result);

const positionedLayout = (body: string, markup: string, root = ""): Step => evaluate(`(() => {
  document.documentElement.style.cssText = ${JSON.stringify(root)};
  document.body.style.cssText = ${JSON.stringify(`margin:0;overflow:visible;${body}`)};
  document.body.innerHTML = ${JSON.stringify(markup)};
  document.body.dataset.clicks = "0";
  document.getElementById("action").addEventListener("click", () => {
    document.body.dataset.clicks = String(Number(document.body.dataset.clicks) + 1);
  });
  return true;
})()`, true);

const positionedLayouts: { name: string; body: string; markup: string; root?: string; ref?: string; error?: string }[] = [
  {
    name: "a viewport-fixed editor control remains clickable when scroll locking leaves the body empty",
    body: "overflow:hidden",
    markup: '<button id="action" style="position:fixed;left:100px;top:100px;width:180px;height:48px">Save</button>',
  },
  {
    name: "body overflow propagated to the viewport does not clip a control to the body's empty box",
    body: "height:0;overflow:hidden",
    markup: '<button id="action" style="position:relative;left:100px;top:100px;width:180px;height:48px">Save</button>',
  },
  {
    name: "a descendant of a viewport-fixed toolbar remains clickable outside the empty body",
    body: "overflow:hidden",
    markup: '<div style="position:fixed;left:100px;top:100px"><button id="action" style="width:180px;height:48px"><span style="display:block">Save</span></button></div>',
    ref: "#action span",
  },
  {
    name: "a viewport-fixed control escapes an overflow ancestor that does not contain its position",
    body: "overflow:hidden",
    markup: '<div style="width:0;height:0;overflow:hidden"><button id="action" style="position:fixed;left:100px;top:100px;width:180px;height:48px">Save</button></div>',
  },
  {
    name: "an absolute viewport control escapes a static overflow body and intermediate overflow box",
    root: "overflow:hidden",
    body: "height:0;overflow:hidden",
    markup: '<div style="width:0;height:0;overflow:hidden"><button id="action" style="position:absolute;left:100px;top:100px;width:180px;height:48px">Save</button></div>',
  },
  {
    name: "a fixed control clicks the narrow visible area inside its transformed containing block",
    body: "overflow:hidden",
    markup: '<div style="position:relative;transform:translateZ(0);overflow:hidden;width:24px;height:36px;margin:100px"><button id="action" style="position:fixed;left:0;top:0;width:240px;height:36px">Save</button></div>',
  },
  {
    name: "a fixed control outside its transformed containing block remains unclickable",
    body: "overflow:hidden",
    markup: '<div style="transform:translateZ(0);overflow:clip;width:24px;height:36px;margin:100px"><button id="action" style="position:fixed;left:100px;top:0;width:240px;height:36px">Save</button></div>',
    error: "visible",
  },
  {
    name: "an enlarged overflow box keeps a visible control clickable beyond its unscaled width",
    body: "overflow:hidden",
    markup: '<div style="position:relative;transform:scale(2);transform-origin:0 0;overflow:hidden;width:100px;height:60px;border:8px solid black;margin:100px"><button id="action" style="position:relative;left:70px;top:30px;width:20px;height:20px;padding:0">Save</button></div>',
  },
  {
    name: "a shrunk overflow box clicks the visible sliver inside its scaled borders",
    body: "overflow:hidden",
    markup: '<div style="position:relative;transform:scale(.5);transform-origin:0 0;overflow:clip;width:24px;height:36px;border:40px solid black;margin:100px"><button id="action" style="position:absolute;left:0;top:0;width:240px;height:36px;padding:0">Save</button></div>',
  },
  {
    name: "an overflow box inherits its ancestor's scale when locating a visible control",
    body: "overflow:hidden",
    markup: '<div style="transform:scale(2);transform-origin:0 0;margin:100px"><div style="position:relative;overflow:hidden;width:100px;height:60px;border:8px solid black"><button id="action" style="position:relative;left:70px;top:30px;width:20px;height:20px;padding:0">Save</button></div></div>',
  },
  {
    name: "an overflow box scales its horizontal and vertical clipping bounds independently",
    body: "overflow:hidden",
    markup: '<div style="position:relative;transform:scale(2,3);transform-origin:0 0;overflow:hidden;width:100px;height:60px;border:8px solid black;margin:100px"><button id="action" style="position:relative;left:70px;top:30px;width:20px;height:20px;padding:0">Save</button></div>',
  },
  {
    name: "a scaled control behind a real cover receives no click",
    body: "overflow:hidden",
    markup: '<div style="position:relative;transform:scale(2);transform-origin:0 0;overflow:hidden;width:100px;height:60px;border:8px solid black;margin:100px"><button id="action" style="position:relative;left:70px;top:30px;width:20px;height:20px;padding:0">Save</button></div><div style="position:fixed;inset:0;z-index:2;background:white">Blocking notice</div>',
    error: "covered",
  },
  {
    name: "a fixed control outside its scaled containing block receives no click",
    body: "overflow:hidden",
    markup: '<div style="position:relative;transform:scale(.5);transform-origin:0 0;overflow:clip;width:24px;height:36px;margin:100px"><button id="action" style="position:fixed;left:100px;top:0;width:240px;height:36px">Save</button></div>',
    error: "visible",
  },
  {
    name: "a rotated scaled control behind a real cover receives no click",
    body: "overflow:hidden",
    markup: '<div style="position:relative;transform:rotate(20deg) scale(2);transform-origin:0 0;overflow:hidden;width:100px;height:60px;border:8px solid black;margin:100px"><button id="action" style="position:relative;left:70px;top:30px;width:20px;height:20px;padding:0">Save</button></div><div style="position:fixed;inset:0;z-index:2;background:white">Blocking notice</div>',
    error: "covered",
  },
  {
    name: "root overflow clips to the viewport rather than the root element's smaller box",
    root: "overflow:hidden;width:24px;height:36px",
    body: "",
    markup: '<button id="action" style="position:relative;left:100px;top:100px;width:180px;height:48px">Save</button>',
  },
  {
    name: "body overflow still clips its positioned child when root overflow prevents propagation",
    root: "overflow:hidden",
    body: "position:relative;overflow:hidden;width:24px;height:36px",
    markup: '<button id="action" style="position:absolute;left:0;top:0;width:240px;height:36px">Save</button>',
  },
  {
    name: "a covered viewport-fixed editor control receives no click despite escaping body overflow",
    body: "overflow:hidden",
    markup: '<button id="action" style="position:fixed;left:100px;top:100px;width:180px;height:48px">Save</button><div style="position:fixed;inset:0;z-index:2;background:white">Blocking notice</div>',
    error: "covered",
  },
  {
    name: "a covered link's refusal names its address, which goto opens",
    body: "overflow:hidden",
    markup: '<a id="action" href="https://example.com/servers" style="position:fixed;left:100px;top:100px;width:180px;height:48px;display:block">Servers</a><div style="position:fixed;inset:0;z-index:2;background:white">Blocking notice</div>',
    error: "links to https://example.com/servers, which goto opens",
  },
];

const positionedClicks: Row[] = positionedLayouts.map(({ name, body, markup, root, ref, error }) => ({
  name,
  page: targets,
  steps: [
    positionedLayout(body, markup, root),
    { op: "click", args: [ref ?? "#action"], answer: error ? { error: expect.stringContaining(error), failure: unsent } : { value: { ok: true } } },
    evaluate("document.body.dataset.clicks", error ? "0" : "1"),
  ],
}));

const coveredClicks: Row[] = [
  { name: "a covered selector target receives no click and names its cover", setup: [], target: "#covered" },
  { name: "a covered text target receives no click and names its cover", setup: [], target: "Covered action" },
  { name: "a covered reference target receives no click and names its cover", setup: [{ op: "snapshot" }], target: "1" },
].map(({ name, setup, target }) => ({
  name,
  page: targets,
  steps: [
    ...setup,
    { op: "click", args: [target], answer: { error: expect.stringContaining('covered by div#cover reading "Blocking notice"; dismiss the cover'), failure: unsent } },
    state("({ target: safety.covered, cover: safety.cover })", { target: 0, cover: 0 }),
  ],
}));

const unavailableClicks: Row[] = [
  { target: "#hidden", counter: "hidden", reason: "visible", name: "a display-hidden selector target refuses without a click" },
  { target: "#transparent", counter: "transparent", reason: "visible", name: "a target under a transparent ancestor refuses without a click" },
  { target: "#disabled-child", counter: "disabled", reason: "disabled", name: "a descendant inside a disabled button refuses without a click" },
  { target: "#aria-disabled", counter: "aria", reason: "disabled", name: "a target under an aria-disabled control refuses without a click" },
  { target: "#inert", counter: "inert", reason: "inert", name: "an inert target refuses without a click" },
].map(({ target, counter, reason, name }) => ({
  name,
  page: targets,
  steps: [
    { op: "click", args: [target], answer: { error: expect.stringContaining(reason), failure: unsent } },
    state(`safety.${counter}`, 0),
  ],
}));

benchRows("safe clicks in WebKit", [
  {
    name: "a matching target on the wrong origin receives neither a click nor text",
    page: targets,
    steps: [
      positionedLayout("", '<button id="action">Save</button><input id="input">'),
      { op: "click", args: ["#action", { routeOrigin: "https://prior.example" }], answer: { error: expect.stringContaining("changed origin"), failure: unsent } },
      { op: "type", args: ["#input", "fixture", { routeOrigin: "https://prior.example" }], answer: { error: expect.stringContaining("changed origin"), failure: unsent } },
      evaluate("[document.body.dataset.clicks, document.getElementById('input').value]", ["0", ""]),
    ],
  },
  ...coveredClicks,
  ...unavailableClicks,
  ...positionedClicks,
  // On 10-23 a link in a list the page was still drawing had no area to
  // click; the agent went to its address instead. The page's own timer
  // shows the target 300 ms on, after the click's first look found none.
  {
    name: "a target the page shows a moment after the click asks gets the click",
    page: targets,
    steps: [
      positionedLayout("", '<div id="wrap" style="height:0;overflow:hidden"><button id="action" style="width:180px;height:48px">Save</button></div>'),
      evaluate('(() => { setTimeout(() => { document.getElementById("wrap").style.height = "auto"; }, 300); return true; })()', true),
      { op: "click", args: ["#action"], answer: { value: { ok: true } } },
      evaluate("document.body.dataset.clicks", "1"),
    ],
  },
  {
    name: "a visible descendant receives the click intended for its control",
    page: targets,
    steps: [
      { op: "click", args: ["#descendant"], answer: { value: { ok: true } } },
      state("safety.descendant", 1),
    ],
  },
  {
    name: "a visible shadow link receives one click without treating its host as a cover",
    page: targets,
    steps: [
      { op: "click", args: ["Shadow link"], answer: { value: { ok: true, expect: "script" } } },
      state("safety.shadow", 1),
    ],
  },
  {
    name: "a clipped control clicks its visible area rather than the clipped-away center",
    page: targets,
    steps: [
      { op: "click", args: ["#clipped"], answer: { value: { ok: true } } },
      state("safety.clipped", 1),
    ],
  },
  {
    name: "a wrapped inline link clicks one of its drawn rectangles",
    page: targets,
    steps: [
      { op: "click", args: ["#wrapped"], answer: { value: { ok: true } } },
      state("safety.wrapped", 1),
    ],
  },
  {
    name: "an offscreen control scrolls into view before its click is delivered",
    page: targets,
    steps: [
      { op: "click", args: ["#far"], answer: { value: { ok: true } } },
      state("safety.far", 1),
    ],
  },
  {
    name: "a styled hidden checkbox points to its visible label without toggling until that label is clicked",
    page: targets,
    steps: [
      { op: "click", args: ["#checkbox"], answer: { error: expect.stringContaining("click its label ["), failure: { ...unsent, retryable: false, next: "click the visible label instead" } } },
      evaluate("document.getElementById('checkbox').checked", false),
      { op: "click", args: ["#checkbox-label"], answer: { value: { ok: true } } },
      evaluate("document.getElementById('checkbox').checked", true),
    ],
  },
  {
    name: "a visible label still toggles its styled hidden checkbox",
    page: targets,
    steps: [
      { op: "click", args: ["Accept terms"], answer: { value: { ok: true } } },
      evaluate("document.getElementById('checkbox').checked", true),
    ],
  },
  {
    name: "a covered label cannot toggle its styled hidden checkbox",
    page: targets,
    steps: [
      cover("#checkbox-label"),
      { op: "click", args: ["Accept terms"], answer: { error: expect.stringContaining("covered") } },
      evaluate("document.getElementById('checkbox').checked", false),
    ],
  },
  // On 11-16 LinkedIn's notification settings printed each email switch as
  // an empty label with no box, and a click on it found nothing to hit.
  {
    name: "a switch drawn by its box prints by its name, and a click on it toggles it through that box",
    page: "switch-box.html",
    steps: [
      { op: "snapshot", answer: { value: { snapshot: 'Email · Off\n[1] switch "Email"' } } },
      { op: "click", args: ["1"], answer: { value: { ok: true } } },
      evaluate("[document.getElementById('email').checked, document.getElementById('email-state').textContent]", [true, "On"]),
    ],
  },
  {
    name: "a transparent checkbox spread over the box that shows the hand takes that box's click itself",
    page: "switch-box-more.html",
    steps: [
      { op: "snapshot", answer: { value: { snapshot: expect.stringContaining('[1] checkbox "Select row"') } } },
      { op: "click", args: ["1"], answer: { value: { ok: true } } },
      evaluate("document.getElementById('select-row').checked", true),
    ],
  },
  {
    name: "a disabled switch its box draws is refused as disabled, and its box is not clicked in its place",
    page: "switch-box-more.html",
    steps: [
      { op: "click", args: ["#push"], answer: { error: expect.stringContaining("disabled") } },
      evaluate("document.getElementById('push').checked", false),
    ],
  },
  {
    name: "a row that holds words never stands in for the hidden checkbox inside it",
    page: "switch-box-more.html",
    steps: [
      { op: "snapshot", answer: { value: { snapshot: expect.not.stringContaining('checkbox "Select item"') } } },
      { op: "click", args: ["#item-check"], answer: { error: expect.stringContaining("not visible") } },
      evaluate("document.getElementById('item').dataset.opened ?? null", null),
    ],
  },
  // On 11-08 ten of ten clicks on Wikipedia's [2] label "Main menu" failed
  // as covered by button "Main menu": the menu's own checkbox, laid over it.
  {
    name: "a label's own checkbox laid over it takes the label's click, and another checkbox laid over a label does not",
    page: "menu-checkbox.html",
    steps: [
      { op: "snapshot", answer: { value: { snapshot: expect.stringContaining('[1] label "Main menu"') } } },
      { op: "click", args: ["1"], answer: { value: { ok: true } } },
      evaluate("document.getElementById('main-menu-checkbox').checked", true),
      { op: "click", args: ["Tools"], answer: { error: expect.stringContaining('covered by checkbox "Subscribe"') } },
      evaluate("[document.getElementById('decoy').checked, document.getElementById('tools-checkbox').checked]", [false, false]),
    ],
  },
  {
    name: "a covered native select refuses without changing its selected value",
    page: targets,
    steps: [
      cover("#plan"),
      { op: "select", args: ["#plan", "Pro"], answer: { error: expect.stringContaining("covered"), failure: { ...unsent, retryable: false } } },
      state("safety.plan", "free"),
    ],
  },
  {
    name: "a covered combobox refuses without opening its list",
    page: targets,
    steps: [
      cover("#combo"),
      { op: "select", args: ["#combo", "Paris"], answer: { error: expect.stringContaining("covered"), failure: { ...unsent, retryable: false } } },
      { op: "click", args: ["No such button"], answer: { error: "nothing on the page matches No such button", failure: unsent } },
      { op: "select", args: ["#no-such-list", "Paris"], answer: { error: "nothing on the page matches #no-such-list", failure: unsent } },
      state("({ opened: safety.comboOpen, chosen: safety.comboChoice })", { opened: 0, chosen: "" }),
    ],
  },
  {
    // in the 11-16 sessions an empty grep for a ref sent click ""
    name: "an empty target says it is empty and that nothing was sent",
    page: targets,
    steps: [
      { op: "click", args: [""], answer: { error: expect.stringContaining("the target is empty"), failure: unsent } },
      { op: "type", args: [" ", "hi", { noWaitAfter: true }], answer: { error: expect.stringContaining("the target is empty"), failure: unsent } },
      { op: "select", args: ["", "Pro"], answer: { error: expect.stringContaining("the target is empty"), failure: unsent } },
    ],
  },
  {
    name: "select propagates an option's click refusal instead of reporting it was chosen",
    page: targets,
    steps: [
      evaluate("(() => { document.getElementById('option-cover').hidden = false; return true; })()", true),
      { op: "select", args: ["#combo", "Paris"], answer: { error: expect.stringContaining("covered") } },
      state("({ opened: safety.comboOpen, chosen: safety.comboChoice })", { opened: 1, chosen: "" }),
    ],
  },
  {
    name: "a visible keyboard target still receives its key",
    page: targets,
    steps: [
      { op: "press", args: ["#keyboard", "ArrowDown"], answer: { value: { ok: true, key: "ArrowDown" } } },
      state("safety.key", 1),
    ],
  },
  {
    name: "a missing explicit keyboard target refuses instead of using the focused field",
    page: targets,
    steps: [
      evaluate("(() => { document.getElementById('keyboard').focus(); return true; })()", true),
      { op: "press", args: ["#absent", "ArrowDown"], answer: { error: expect.stringContaining("nothing on the page matches") } },
      state("safety.key", 0),
    ],
  },
  {
    name: "a hidden keyboard target refuses without sending its key",
    page: targets,
    steps: [
      evaluate("(() => { document.getElementById('keyboard').hidden = true; return true; })()", true),
      { op: "press", args: ["#keyboard", "ArrowDown"], answer: { error: expect.stringContaining("visible") } },
      state("safety.key", 0),
    ],
  },
  {
    name: "Enter submits a form only from a one-line text field whose keydown and keypress the page let through",
    page: targets,
    steps: [
      evaluate(`(() => {
        const form = document.createElement("form");
        form.innerHTML = '<textarea id="note" aria-label="Note"></textarea><input id="search" aria-label="Search"><input id="chat" aria-label="Chat"><input id="agree" type="checkbox" aria-label="Agree"><input id="plain" aria-label="Plain"><button>Send</button>';
        document.body.prepend(form);
        document.body.dataset.submits = "0";
        form.addEventListener("submit", (event) => {
          event.preventDefault();
          document.body.dataset.submits = String(Number(document.body.dataset.submits) + 1);
        });
        document.getElementById("search").addEventListener("keydown", (event) => { if (event.keyCode === 13) event.preventDefault(); });
        document.getElementById("chat").addEventListener("keypress", (event) => { if (event.key === "Enter") event.preventDefault(); });
        return true;
      })()`, true),
      { op: "press", args: ["#note", "Enter", { noWaitAfter: true }] },
      { op: "press", args: ["#search", "Enter", { noWaitAfter: true }] },
      { op: "press", args: ["#chat", "Enter", { noWaitAfter: true }] },
      { op: "press", args: ["#agree", "Enter", { noWaitAfter: true }] },
      evaluate("document.body.dataset.submits", "0"),
      { op: "press", args: ["#plain", "Enter", { noWaitAfter: true }] },
      evaluate("document.body.dataset.submits", "1"),
    ],
  },
  {
    name: "a cover appearing on mousedown stops the later click instead of clicking through it",
    page: targets,
    steps: [
      evaluate(`(() => {
        const target = document.getElementById("descendant");
        target.addEventListener("mousedown", () => {
          const notice = document.createElement("div");
          notice.style.cssText = "position:fixed;inset:0;z-index:10000;background:white";
          document.body.append(notice);
        });
        return true;
      })()`, true),
      { op: "click", args: ["#descendant"], answer: { error: expect.stringContaining("covered") } },
      state("safety.descendant", 0),
    ],
  },
  {
    name: "a covered click names the close control of the dialog covering it, which clears the way, and offers dismiss",
    page: targets,
    steps: [
      coverDialog("<button>Cancel subscription</button><button>Close</button>", "Close"),
      { op: "click", args: ["#descendant"], answer: { error: 'that target is covered by dialog "Confirm your address"; its close control is [1] button "Close"; click again with dismiss: true to close it and click in one call', failure: unsent } },
      state("safety.descendant", 0),
      { op: "click", args: ["1"], answer: { value: { ok: true } } },
      { op: "click", args: ["#descendant"], answer: { value: { ok: true } } },
      state("safety.descendant", 1),
    ],
  },
  // On 11-17 a dialog over Bank of America's Pay & Transfer cost three
  // calls: the refused click, its "No thanks", and the click again.
  {
    name: "a covered click with dismiss clicks the cover's close control, never the choice beside it, then the target, in one call",
    page: targets,
    steps: [
      coverDialog("<button>Cancel subscription</button><button>Close</button>", "Close"),
      { op: "click", args: ["#descendant", { dismiss: true }], answer: { value: { ok: true, dismissed: 'dialog "Confirm your address" with its button "Close"' } } },
      state("safety.descendant", 1),
      evaluate("JSON.parse(document.body.dataset.pressed)", ["Close"]),
    ],
  },
  {
    name: "a covered click with dismiss on a cover offering only choices clicks nothing and is refused as before any event",
    page: targets,
    steps: [
      coverDialog("<button>Decline</button><button>Cancel subscription</button>", "Decline"),
      { op: "click", args: ["#descendant", { dismiss: true }], answer: { error: 'that target is covered by dialog "Confirm your address"; dismiss the cover before clicking', failure: unsent } },
      state("safety.descendant", 0),
      evaluate("JSON.parse(document.body.dataset.pressed)", []),
    ],
  },
  {
    name: "a covered click with dismiss never clicks Skip, which answers the dialog's question, though the refusal names it",
    page: targets,
    steps: [
      coverDialog("<button>Turn on</button><button>Skip</button>", "Skip"),
      { op: "click", args: ["#descendant", { dismiss: true }], answer: { error: 'that target is covered by dialog "Confirm your address"; its close control is [1] button "Skip"', failure: unsent } },
      state("safety.descendant", 0),
      evaluate("JSON.parse(document.body.dataset.pressed)", []),
    ],
  },
  {
    name: "a covered click with dismiss never clicks a Cancel in a box over the target that is no dialog or fixed box, as an inline editor's",
    page: targets,
    steps: [
      coverDialog("<button>Close</button><button>Cancel</button>", "Cancel", true),
      { op: "click", args: ["#descendant", { dismiss: true }], answer: { error: 'that target is covered by div "Confirm your address"; its close controls are [1] button "Close", [2] button "Cancel"', failure: unsent } },
      state("safety.descendant", 0),
      evaluate("JSON.parse(document.body.dataset.pressed)", []),
    ],
  },
  {
    name: "a covered click with dismiss whose close control leaves the cover in place clicks no target and says the page may have changed",
    page: targets,
    steps: [
      coverDialog("<button>Close</button>", null),
      { op: "click", args: ["#descendant", { dismiss: true }], answer: { error: expect.stringContaining('closed dialog "Confirm your address" with its button "Close", but the target is still covered'), failure: { code: "effect_unknown", effect: "possibly_effected" } } },
      state("safety.descendant", 0),
      evaluate("JSON.parse(document.body.dataset.pressed)", ["Close"]),
    ],
  },
  {
    name: "a text-targeted click covered by a toast with Dismiss notification dismisses it and clicks the target when dismiss is true",
    page: "empty.html",
    steps: [
      {
        pageEval: `(() => {
          document.body.dataset.clicks = "0";
          document.body.innerHTML = '<button id="credits" onclick="document.body.dataset.clicks = String(Number(document.body.dataset.clicks) + 1)">Credits</button><div role="status" style="position:fixed;inset:0;z-index:10;background:white"><span>Saved settings</span><button onclick="this.parentElement.remove()">Dismiss notification</button></div>';
          return true;
        })()`,
      },
      {
        op: "click",
        args: ["Credits"],
        answer: { error: expect.stringContaining('its close control is [1] button "Dismiss notification"'), failure: unsent },
      },
      evaluate("document.body.dataset.clicks", "0"),
      {
        op: "click",
        args: ["Credits", { dismiss: true }],
        answer: { value: { ok: true, dismissed: expect.stringContaining('with its button "Dismiss notification"') } },
      },
      evaluate("document.body.dataset.clicks", "1"),
    ],
  },
  {
    name: "an unknown child frame token cannot authorize any frame",
    page: targets,
    steps: [
      { op: "assertFrameClickable", args: ["missing-frame", { x: 1, y: 1 }], answer: { value: { found: false } } },
      state("safety.covered", 0),
    ],
  },
  {
    name: "a covered inline frame target receives no click through its parent cover",
    page: "click-safety-inline-frame.html",
    steps: [
      { op: "click", args: ["Inline action"], answer: { error: expect.stringContaining("covered") } },
      evaluate("document.querySelector('iframe').contentDocument.getElementById('frame-action').dataset.clicks", "0"),
    ],
  },
  {
    name: "an uncovered inline frame target remains clickable",
    page: "click-safety-inline-frame.html?clear",
    steps: [
      { op: "click", args: ["Inline action"], answer: { value: { ok: true } } },
      evaluate("document.querySelector('iframe').contentDocument.getElementById('frame-action').dataset.clicks", "1"),
    ],
  },
]);

const changedIdentifiers: Row[] = [
  { name: "account", before: "Transfer to account (1234)", after: "Transfer to account (9876)" },
  { name: "invoice", before: "Invoice [1234]", after: "Invoice [9876]" },
  { name: "year", before: "Year (2025)", after: "Year (2026)" },
  { name: "page", before: "Page (2)", after: "Page (3)" },
].map(({ name, before, after }) => ({
  name: `a changed bracketed ${name} identifier refuses a snapshotted click before any input event`,
  page: targets,
  steps: [
    relabel(before),
    recordInputs("#descendant"),
    { op: "snapshot" },
    relabel(after),
    { op: "click", args: ["2"], answer: { error: `that control changed since the snapshot: it was button "${before}", now button "${after}"; re-run snapshot`, failure: unsent } },
    inputs([]),
  ],
}));

const delayedIdentity: Row[] = ["1", "#action"].flatMap((target) => [true, false].map((changed): Row => ({
  name: `a delayed click via ${target} ${changed ? "refuses a relabeled control before any event" : "presses the unchanged control"} while reads remain nonacting`,
  page: targets,
  steps: [
    positionedLayout("", '<div id="wrap"><button id="action" style="width:180px;height:48px">Save draft</button></div>'),
    recordInputs("#action"),
    { op: "snapshot", answer: { value: { snapshot: '[1] button "Save draft"' } } },
    evaluate(`(async () => {
      const wrap = document.getElementById("wrap");
      const button = document.getElementById("action");
      wrap.style.cssText = "height:0;overflow:hidden";
      const pending = window.__safariHarnessRun({ id: "delayed", op: "click", args: [${JSON.stringify(target)}, { noWaitAfter: true }] });
      ${changed ? 'button.textContent = "Delete account";' : ""}
      wrap.style.height = "auto";
      const read = await window.__safariHarnessRun({ id: "read", op: "element", args: ["1", "text"] });
      const action = await pending;
      return { read, action };
    })()`, {
      read: { value: { value: changed ? "Delete account" : "Save draft" } },
      action: changed
        ? { error: 'that control changed since the snapshot: it was button "Save draft", now button "Delete account"; re-run snapshot', failure: unsent }
        : { value: { ok: true } },
    }),
    inputs(changed ? [] : clickEvents),
  ],
})));

const healedAliases: Row[] = [true, false].map((changed) => ({
  name: `an old reference healed by a read after reload ${changed ? "refuses a relabeled control before any event" : "still presses the unchanged control"}`,
  page: `${identity}?single`,
  steps: [
    { op: "snapshot" },
    { load: "blank.html" },
    { load: `${identity}?single#reloaded` },
    recordInputs("#orders button"),
    { op: "element", args: ["1", "text"], kept: true, answer: { value: { value: "Approve", healed: { ref: "1", now: "2" } } } },
    ...changed ? [evaluate('(() => { document.querySelector("#orders button").textContent = "Delete account"; return true; })()', true)] : [],
    { op: "click", args: ["1"], answer: changed
      ? { error: 'that control changed since the snapshot: it was button "Approve", now button "Delete account"; re-run snapshot', failure: unsent }
      : { value: { ok: true } } },
    inputs(changed ? [] : clickEvents),
    approvals(changed ? [] : ["A"]),
  ],
}));

benchRows("replacement identity in WebKit", [
  ...changedIdentifiers,
  ...delayedIdentity,
  ...healedAliases,
  {
    name: "indistinguishable reordered replacement controls refuse an old reference and request a fresh read",
    page: `${identity}?identical`,
    steps: [
      { op: "snapshot" },
      redraw(["C", "A", "B"]),
      { op: "click", args: ["2"], answer: { error: "stale ref 2; re-run snapshot" } },
      approvals([]),
      { op: "snapshot" },
      { op: "click", args: ["6"], answer: { value: { ok: true } } },
      approvals(["B"]),
    ],
  },
  {
    name: "matching nearby invoice text recovers the correct replacement after a reorder",
    page: identity,
    steps: [
      { op: "snapshot" },
      redraw(["C", "A", "B"]),
      { op: "click", args: ["2"], answer: { value: { ok: true, healed: { ref: "2" } } } },
      approvals(["B"]),
    ],
  },
  {
    name: "an exact connected reference keeps its business target when indistinguishable rows move",
    page: `${identity}?identical`,
    steps: [
      { op: "snapshot" },
      redraw(["C", "A", "B"], false, true),
      { op: "click", args: ["2"], answer: { value: { ok: true } } },
      approvals(["B"]),
    ],
  },
  {
    name: "a connected invoice action keeps its ref as the relative timestamp and generated row ID update",
    page: `${identity}?single`,
    steps: [
      evaluate(`(() => {
        const row = document.querySelector("#orders button").parentElement;
        const age = Object.assign(document.createElement("time"), { textContent: "2m" });
        row.append(age);
        row.id = "render-482";
        row.dataset.recordId = "invoice-a";
        return true;
      })()`, true),
      { op: "snapshot" },
      evaluate(`(() => {
        const age = document.querySelector("time");
        age.textContent = "3m";
        age.parentElement.id = "render-915";
        return true;
      })()`, true),
      { op: "click", args: ["1"], answer: { value: { ok: true } } },
      approvals(["A"]),
    ],
  },
  {
    name: "cloned reference attributes cannot authorize a different indistinguishable replacement",
    page: `${identity}?identical`,
    steps: [
      { op: "snapshot" },
      redraw(["C", "A", "B"], true),
      { op: "click", args: ["2"], answer: { error: "stale ref 2; re-run snapshot" } },
      approvals([]),
    ],
  },
  {
    name: "cloned reference attributes do not override distinguishable nearby invoice identity",
    page: identity,
    steps: [
      { op: "snapshot" },
      redraw(["C", "A", "B"], true),
      { op: "click", args: ["2"], answer: { value: { ok: true, healed: { ref: "2" } } } },
      approvals(["B"]),
    ],
  },
  {
    name: "a single replacement with a different invoice is not the original business target",
    page: `${identity}?single`,
    steps: [
      { op: "snapshot" },
      redraw(["B"]),
      { op: "click", args: ["1"], answer: { error: "stale ref 1; re-run snapshot" } },
      approvals([]),
    ],
  },
  {
    name: "a full reload cannot recover indistinguishable rows by their old CSS position",
    page: `${identity}?identical`,
    steps: [
      { op: "snapshot" },
      { load: "blank.html" },
      { load: `${identity}?identical#reverse` },
      { op: "click", args: ["2"], kept: true, answer: { error: "stale ref 2; re-run snapshot" } },
      approvals([]),
    ],
  },
  {
    name: "a full reload recovers the matching invoice after its row moved",
    page: identity,
    steps: [
      { op: "snapshot" },
      { load: "blank.html" },
      { load: `${identity}#reverse` },
      { op: "click", args: ["2"], kept: true, answer: { value: { ok: true, healed: { ref: "2" } } } },
      approvals(["B"]),
    ],
  },
  {
    name: "a full reload with only another invoice refuses the old single reference",
    page: `${identity}?single`,
    steps: [
      { op: "snapshot" },
      { load: "blank.html" },
      { load: `${identity}?single#different` },
      { op: "click", args: ["1"], kept: true, answer: { error: "stale ref 1; re-run snapshot" } },
      approvals([]),
    ],
  },
  {
    name: "repeated redraws keep recovering the matching invoice rather than its latest ordinal",
    page: identity,
    steps: [
      { op: "snapshot" },
      redraw(["C", "A", "B"]),
      { op: "click", args: ["2"] },
      redraw(["B", "C", "A"]),
      { op: "click", args: ["2"], answer: { value: { ok: true, healed: { ref: "2" } } } },
      approvals(["B", "B"]),
    ],
  },
  {
    name: "an extension takeover cannot trust copied attributes as replacement identity",
    page: `${identity}?identical`,
    steps: [
      { op: "snapshot" },
      redraw(["C", "A", "B"], true),
      { takeover: true },
      { op: "click", args: ["2"], answer: { error: "stale ref 2; re-run snapshot" } },
      approvals([]),
    ],
  },
  {
    name: "an extension takeover recovers distinguishable business identity from the old copy's fingerprints",
    page: identity,
    steps: [
      { op: "snapshot" },
      redraw(["C", "A", "B"], true),
      { takeover: true },
      { op: "click", args: ["2"], answer: { value: { ok: true, healed: { ref: "2" } } } },
      approvals(["B"]),
    ],
  },
  {
    name: "an extension takeover keeps the refs the old copy gave",
    page: identity,
    steps: [
      { op: "snapshot" },
      { takeover: true },
      { op: "click", args: ["2"], answer: { value: { ok: true } } },
      approvals(["B"]),
    ],
  },
  {
    name: "after an extension takeover, each old ref whose row the page redrew presses its own row",
    page: identity,
    steps: [
      { op: "snapshot" },
      redraw(["C", "A", "B"]),
      { takeover: true },
      { op: "click", args: ["2"] },
      { op: "click", args: ["1"] },
      approvals(["B", "A"]),
    ],
  },
  {
    name: "an extension takeover still refuses a ref whose control changed since the snapshot",
    page: targets,
    steps: [
      relabel("Cart (2)"),
      { op: "snapshot" },
      relabel("Delete account"),
      { takeover: true },
      { op: "click", args: ["2"], answer: { error: 'that control changed since the snapshot: it was button "Cart (2)", now button "Delete account"; re-run snapshot', failure: unsent } },
    ],
  },
  {
    name: "a snapshot and a click by ref change no attribute the page can observe",
    page: identity,
    steps: [
      evaluate(`(() => { window.__seen = []; new MutationObserver((records) => { for (const r of records) if (r.attributeName !== "data-approvals") window.__seen.push(r.attributeName); }).observe(document.documentElement, { attributes: true, subtree: true }); return true; })()`, true),
      { op: "snapshot" },
      { op: "click", args: ["1"] },
      evaluate("window.__seen", []),
      approvals(["A"]),
    ],
  },
  {
    name: "a ref number the page wrote on a control is never given to a second control",
    page: identity,
    steps: [
      evaluate(`(() => { document.querySelector("button").setAttribute("data-sh-ref", "1"); return true; })()`, true),
      { op: "snapshot" },
      { op: "click", args: ["1"] },
      approvals(["A"]),
    ],
  },
  {
    name: "a huge or fractional ref number the page wrote cannot derail the count of refs after an extension takeover",
    page: identity,
    steps: [
      evaluate(`(() => { document.getElementById("result").setAttribute("data-sh-ref", "1e300"); document.body.setAttribute("data-sh-ref", "0.5"); return true; })()`, true),
      { takeover: true },
      { op: "snapshot" },
      { op: "click", args: ["1"] },
      approvals(["A"]),
    ],
  },
  {
    name: "an action on a ref the page redrew as another control is refused before any event until a snapshot prints it again",
    page: targets,
    steps: [
      relabel("Cart (2)"),
      { op: "snapshot" },
      relabel("Cart (3)"),
      { op: "click", args: ["2"], answer: { value: { ok: true } } },
      evaluate(`(() => {
        document.querySelector("#descendant span").textContent = "Delete account";
        document.getElementById("keyboard").setAttribute("aria-label", "Card number");
        return true;
      })()`, true),
      { op: "element", args: ["2", "visible"], answer: { value: { value: true } } },
      { op: "click", args: ["2"], answer: { error: 'that control changed since the snapshot: it was button "Cart (2)", now button "Delete account"; re-run snapshot', failure: unsent } },
      { op: "type", args: ["11", "4242", { noWaitAfter: true }], answer: { error: 'that control changed since the snapshot: it was textbox "Keyboard field", now textbox "Card number"; re-run snapshot', failure: unsent } },
      state("({ clicks: safety.descendant, typed: document.getElementById('keyboard').value })", { clicks: 1, typed: "" }),
      { op: "snapshot" },
      { op: "click", args: ["2"], answer: { value: { ok: true } } },
      state("safety.descendant", 2),
    ],
  },
  {
    name: "a count in a ref's name may change, appear or vanish, but any other number in it must match",
    page: targets,
    steps: [
      relabel("Basket (2) 0 items"),
      { op: "snapshot" },
      relabel("Basket [3] 1 item"),
      { op: "click", args: ["2"], answer: { value: { ok: true } } },
      relabel("Basket"),
      { op: "click", args: ["2"], answer: { value: { ok: true } } },
      relabel("Page 2"),
      { op: "snapshot" },
      relabel("Page 3"),
      { op: "click", args: ["2"], answer: { error: 'that control changed since the snapshot: it was button "Page 2", now button "Page 3"; re-run snapshot', failure: unsent } },
      relabel("Pickup at 7:00 PM"),
      { op: "snapshot" },
      relabel("Pickup at 9:30 PM"),
      { op: "click", args: ["2"], answer: { error: 'that control changed since the snapshot: it was button "Pickup at 7:00 PM", now button "Pickup at 9:30 PM"; re-run snapshot', failure: unsent } },
      state("safety.descendant", 2),
    ],
  },
  {
    name: "a query snapshot leaves alone the fingerprint of a heading link it does not print",
    page: "blank.html",
    steps: [
      evaluate(`(() => {
        document.body.innerHTML = '<h3><a id="book" href="#attic">A Light in the Attic</a></h3><button>Add to basket</button>';
        return true;
      })()`, true),
      { op: "snapshot", answer: { value: { snapshot: 'h3 [1] link "A Light in the Attic"\n[2] button "Add to basket"' } } },
      evaluate(`(() => { document.getElementById("book").textContent = "Delete my account"; return true; })()`, true),
      { op: "snapshot", args: [{ query: "basket" }], answer: { value: { snapshot: '[2] button "Add to basket"' } } },
      { op: "click", args: ["1"], answer: { error: 'that control changed since the snapshot: it was link "A Light in the Attic", now link "Delete my account"; re-run snapshot', failure: unsent } },
    ],
  },
]);

type FrameReply = { value?: { x: number; y: number; frame: string }; error?: string };

type WebKitRequest = <T = FrameReply>(message: object) => Promise<T>;

async function withWebKit<T>(run: (request: WebKitRequest) => Promise<T>): Promise<T> {
  const process = Bun.spawn([runner, join(import.meta.dir, "..", "extension")], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const errors = new Response(process.stderr).text();
  const reader = process.stdout.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  const request: WebKitRequest = async <R>(message: object): Promise<R> => {
    process.stdin.write(JSON.stringify(message) + "\n");
    for (;;) {
      const end = buffered.indexOf("\n");
      if (end >= 0) {
        const line = buffered.slice(0, end);
        buffered = buffered.slice(end + 1);
        return JSON.parse(line) as R;
      }
      const next = await reader.read();
      if (next.done) throw new Error("the WebKit fixture closed before answering");
      buffered += decoder.decode(next.value, { stream: true });
    }
  };
  try {
    const result = await run(request);
    process.stdin.end();
    expect(await process.exited).toBe(0);
    expect(await errors).toBe("");
    return result;
  } finally {
    if (process.exitCode === null) {
      process.kill();
      await process.exited;
    }
    await reader.cancel();
    await errors;
  }
}

describe.skipIf(!runner)("cross-origin frame checks", () => {
  test.each([true, false])("a cross-origin frame's parent checks its cover before dispatch (covered=%s)", async (covered) => {
    const fixture = pathToFileURL(join(import.meta.dir, "fixtures", "click-safety-frame-parent.html")).href + (covered ? "" : "?clear");
    const child = pathToFileURL(join(import.meta.dir, "fixtures", "click-safety-frame-child.html")).href;
    await withWebKit(async (request) => {
      expect(await request({ load: fixture, frames: 1 })).toMatchObject({ url: fixture });
      const probe = await request({ op: "clickProbe", frame: child, args: ["#frame-action"] });
      if (!probe.value) throw new Error(probe.error || "the frame's target has no safe click point");
      const { frame, x, y } = probe.value;
      expect(typeof frame).toBe("string");
      expect(frame.length).toBeGreaterThan(0);
      expect(Number.isFinite(x)).toBe(true);
      expect(Number.isFinite(y)).toBe(true);
      const checked = await request({ op: "assertFrameClickable", args: [frame, { x, y }] });
      expect(checked).toMatchObject(covered
        ? { value: { found: true, blocker: expect.stringContaining("covered") } }
        : { value: { found: true, x: expect.any(Number), y: expect.any(Number) } });
      if (!covered) expect(await request({ op: "click", frame: child, args: ["#frame-action"] })).toMatchObject({ value: { ok: true } });
      expect(await request({ op: "eval", frame: child, args: ["document.getElementById('frame-action').dataset.clicks"] })).toMatchObject({ value: { result: covered ? "0" : "1" } });
    });
  }, 20_000);

  test.each(["clear", "blocked", "target-only"])("a cross-origin dismissal checks its close control and target independently (%s)", async (layout) => {
    const fixture = `${pathToFileURL(join(import.meta.dir, "fixtures", "click-safety-frame-parent.html")).href}?${layout}`;
    const child = pathToFileURL(join(import.meta.dir, "fixtures", "click-safety-frame-child.html")).href;
    await withWebKit(async (request) => {
      expect(await request({ load: fixture, frames: 1 })).toMatchObject({ url: fixture });
      expect(await request({ op: "eval", frame: child, args: [`(() => {
        document.body.dataset.closes = "0";
        const box = document.createElement("div");
        box.setAttribute("role", "dialog");
        box.setAttribute("aria-label", "Notice");
        box.style.cssText = "position:fixed;inset:0;background:white";
        box.innerHTML = '<button style="position:absolute;bottom:10px;left:10px">Close</button>';
        box.firstChild.onclick = () => { document.body.dataset.closes = "1"; box.remove(); };
        document.body.append(box);
        return true;
      })()`] })).toMatchObject({ value: { result: true } });
      const ref = "#frame-action";
      const probe = await request<{ value: { guardedDismiss: { document: string; target: string } } }>({
        op: "clickProbe", frame: child, args: [ref, "click", { dismiss: true }],
      });
      const { document, target } = probe.value.guardedDismiss;
      const reply = await request({ op: "click", frame: child, args: [ref, { dismiss: true, expectedDocument: document, expectedTarget: target, dismissBy: Date.now() + 10_000 }] });
      expect(reply).toMatchObject(layout === "clear"
        ? { value: { ok: true, dismissed: expect.stringContaining("Close") } }
        : { error: expect.stringContaining("could not place this frame"),
          failure: layout === "blocked" ? { code: "stale_view", effect: "none" } : { code: "effect_unknown", effect: "possibly_effected" } });
      expect(await request({ op: "eval", frame: child, args: ["[document.body.dataset.closes, document.getElementById('frame-action').dataset.clicks]"] }))
        .toMatchObject({ value: { result: [layout === "blocked" ? "0" : "1", layout === "clear" ? "1" : "0"] } });
    });
  }, 20_000);

  test("an embedded dismissal does not finish a click sequence after its deadline", async () => {
    const fixture = `${pathToFileURL(join(import.meta.dir, "fixtures", "click-safety-frame-parent.html")).href}?clear`;
    const child = pathToFileURL(join(import.meta.dir, "fixtures", "click-safety-frame-child.html")).href;
    await withWebKit(async (request) => {
      await request({ load: fixture, frames: 1 });
      expect(await request({ op: "eval", frame: child, args: [`(() => {
        const now = Date.now;
        window.clickDeadline = now() + 2000;
        const box = document.createElement("div");
        box.setAttribute("role", "dialog");
        box.style.cssText = "position:fixed;inset:0;background:white";
        const close = document.createElement("button");
        close.textContent = "Close";
        close.style.cssText = "position:absolute;bottom:10px;left:10px";
        close.addEventListener("pointerdown", () => {
          document.body.dataset.down = "1";
          Date.now = () => window.clickDeadline + 1;
        });
        close.onclick = () => box.remove();
        box.append(close);
        document.body.append(box);
        window.restoreClock = () => { Date.now = now; };
        return window.clickDeadline;
      })()`] })).toMatchObject({ value: { result: expect.any(Number) } });
      expect(await request({ op: "eval", frame: child, args: [`(async () => {
        try {
          return await window.__safariHarnessRun({ op: "click", args: ["#frame-action", { dismiss: true, dismissBy: window.clickDeadline }] });
        } finally { window.restoreClock(); }
      })()`] })).toMatchObject({ value: { result: { error: expect.stringContaining("expired before sending input"),
        failure: { code: "effect_unknown", effect: "possibly_effected" } } } });
      expect(await request({ op: "eval", frame: child, args: ["[document.body.dataset.down, document.getElementById('frame-action').dataset.clicks, !!document.querySelector('[role=dialog]')]"] }))
        .toMatchObject({ value: { result: ["1", "0", true] } });
    });
  }, 20_000);

  test("a guarded click and its frame probe refuse a replaced control without delivering an event", async () => {
    const fixture = pathToFileURL(join(import.meta.dir, "fixtures", targets)).href;
    await withWebKit(async (request) => {
      expect(await request({ load: fixture })).toMatchObject({ url: fixture });
      await request({ op: "snapshot" });
      const marker = await request<{ value: { result: { token: string; ref: string } } }>({
        op: "eval", args: ["({token:window.__safariHarnessFrame,ref:sh.refOf(document.getElementById('descendant'))})"],
      });
      const { token, ref } = marker.value.result;
      expect(ref).toMatch(/^\d+$/);
      await request({ op: "eval", args: ["(()=>{const old=document.getElementById('descendant');const next=old.cloneNode(true);document.body.dataset.guardClicks='0';next.addEventListener('click',()=>document.body.dataset.guardClicks=String(Number(document.body.dataset.guardClicks)+1));old.replaceWith(next);return true})()"] });
      const opts = { expectedDocument: token, expectedTarget: ref };
      expect(await request({ op: "click", args: ["#descendant", opts] })).toMatchObject({ error: "the target changed before the click; re-run snapshot" });
      expect(await request({ op: "clickProbe", args: ["#descendant", "click", opts] })).toMatchObject({ error: "the target changed before the click; re-run snapshot" });
      expect(await request({ op: "eval", args: ["document.body.dataset.guardClicks"] })).toMatchObject({ value: { result: "0" } });
    });
  }, 20_000);
});
