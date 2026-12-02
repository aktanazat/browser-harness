// Real mouse and keyboard input through WebKit's native input handler
// (webkit/host/Input.swift), so pages see event.isTrusted true without
// bringing any window forward.
import { AsyncLocalStorage } from "node:async_hooks";
import { WEBKIT } from "./front.ts";
import { HarnessError } from "./failures.ts";
import type { InputState, InputStateOptions, InputTarget } from "./input-state.ts";
import { requireNativeInputTurn } from "./mission.ts";
import { pageErrorsOf } from "./receipt.ts";
import { rpc as callDaemon } from "./rpc.ts";
import { qaAround, refuseSlackSend, slackEnter, type SlackAct } from "./slack-send.ts";
import { CODE_ACCOUNT, CODE_SENDER, REF, TAB, TOOLS, type Tool, WAIT_MAX_MS, X, Y } from "./tools.ts";
import { rowsOf } from "./tabs-view.ts";

type Rect = { x: number; y: number; width: number; height: number };
type Point = { x: number; y: number };

type Delivery = { sent: boolean; routeOrigin?: string; document?: string; focus?: () => Promise<void> };
const deliveryState = new AsyncLocalStorage<Delivery>();
const inDaemon = new AsyncLocalStorage<true>();

async function rpc(tool: string, args: Record<string, unknown> = {}): Promise<unknown> {
  return inDaemon.getStore() ? TOOLS[tool].run(args) : callDaemon(tool, args);
}

let daemonTool: Tool | undefined;
export function webKitInputTool(): Tool {
  return daemonTool ??= {
    ...INPUT_TOOLS.real_input,
    hidden: true,
    run: async (args) => {
      if (!WEBKIT) throw new HarnessError("invalid_argument", "the daemon only accepts Harness Browser native input here", { effect: "none" });
      return inDaemon.run(true, () => INPUT_TOOLS.real_input.run(args));
    },
  };
}

// Refuses real input that would send a Slack message from Slack's own
// page (slack-send.ts): a click on its send button, Return in its message
// box, or text ending in a line break or with send there.
async function slackSend(tab: number, a: Record<string, unknown>): Promise<void> {
  const act: SlackAct | undefined = a.do === "click" ? { tool: "click" }
    : a.do === "key" && typeof a.key === "string" ? { tool: "press", key: a.key }
    : a.do === "type" && typeof a.text === "string" ? { tool: "type", text: a.send === undefined ? a.text : `${a.text}\n` }
    : undefined;
  if (act === undefined) return;
  let host: string | undefined;
  try {
    const value = await rpc("tab_host", { tab });
    if (typeof value === "string") host = value;
  } catch (error) {
    if (!(error instanceof Error) || !error.message.startsWith("unknown tool tab_host;")) throw error;
    const url = rowsOf(await rpc("tabs", { all: true })).find((row) => row.id === tab)?.url;
    host = URL.parse(url ?? "")?.hostname;
  }
  await refuseSlackSend(host, act, async () => {
    if (a.ref !== undefined && a.do !== "key") return (await rpc("element", { tab, ref: a.ref, what: "attr", name: "data-qa" })) as string | null;
    const at = a.do === "click" ? `document.elementFromPoint(${Number(a.x)}, ${Number(a.y)})` : "document.activeElement";
    const r = (await rpc("eval", { tab, expression: qaAround(at), read: true })) as { result?: unknown };
    return typeof r.result === "string" ? r.result : null;
  });
}

// Waits in the page, up to ms, until it has seen more than `after` marks and,
// when focus is asked for, has keyboard focus. Returns the count and the
// focus either way. Safari stops a hidden tab's timers, which would stall
// the wait in the page, so it has a limit here as well.
async function pageState(tab: number, want: InputStateOptions): Promise<InputState> {
  const { promise: late, reject } = Promise.withResolvers<never>();
  const timer = setTimeout(() => reject(new Error(`tab ${tab} stopped answering`)), want.ms + 3000);
  try {
    const state = await Promise.race([rpc("input_state", { tab, frame: 0, ...want }), late]);
    if (!state || typeof state !== "object" || !("marks" in state) || typeof state.marks !== "number" || !Number.isSafeInteger(state.marks) || state.marks < 0
      || !("focus" in state) || typeof state.focus !== "boolean") throw new Error(`tab ${tab} did not report its input state`);
    return { marks: state.marks, focus: state.focus, ...("document" in state && typeof state.document === "string" ? { document: state.document } : {}) };
  } finally {
    clearTimeout(timer);
  }
}

// Native input into tab: Harness Browser takes events into the tab itself off
// screen through the daemon (native_input, webkit/host/Input.swift).
async function native(_tab: number, args: string[], timeout = 10000, stdin?: string): Promise<unknown> {
  const send = (action: string, params: Record<string, unknown> = {}) => rpc("native_input", { tab: _tab, action, params, ms: timeout });
  const [verb, ...rest] = args;
  const option = (name: string) => rest.includes(name) ? rest[rest.indexOf(name) + 1] : undefined;
  switch (verb) {
    case "webarea":
      return send("webarea");
    case "click": {
      const hold = option("--hold");
      return send("click", { x: Number(rest[0]), y: Number(rest[1]), count: Number(option("--count") ?? 1), button: option("--button") ?? "left", ...(hold === undefined ? {} : { holdMs: Number(hold) }) });
    }
    case "key":
      return send("key", { key: rest[0] });
    case "type": {
      const gap = option("--gap");
      return send("type", { text: stdin ?? "", ...(gap === undefined ? {} : { gapMs: Number(gap) }) });
    }
    default:
      throw new Error(`Harness Browser takes no native ${verb}`);
  }
}

async function deliver(tab: number, args: string[], timeout?: number, stdin?: string, preflight?: () => Promise<void>, confirm?: (result: unknown) => Promise<void>): Promise<unknown> {
  if (inDaemon.getStore()) {
    await preflight?.();
    requireNativeInputTurn(tab);
    try {
      const result = await native(tab, args, timeout, stdin);
      const state = deliveryState.getStore();
      if (state) state.sent = true;
      await confirm?.(result);
      return result;
    } catch (error) {
      throw new HarnessError("effect_unknown", error instanceof Error ? error.message : "native input may have happened", { next: "read the tab before repeating input" });
    }
  }
  const routeOrigin = deliveryState.getStore()?.routeOrigin;
  const admitted = await rpc("action_admit", { tab, ...(routeOrigin === undefined ? {} : { routeOrigin }) }) as { ok?: boolean; tab?: number; permit?: string; originChecked?: boolean };
  if (admitted?.ok !== true || admitted.tab !== tab || typeof admitted.permit !== "string" || (routeOrigin !== undefined && admitted.originChecked !== true)) {
    throw new HarnessError("unavailable", "native input was not admitted", { effect: "none", retryable: true });
  }
  const picture = args[0] !== "key" || args[1] !== "cmd+a";
  let result: unknown;
  if (preflight) {
    try {
      await preflight();
    } catch (e) {
      await rpc("action_finish", { tab, permit: admitted.permit, uncertain: false, picture: false });
      throw e;
    }
  }
  try {
    result = await native(tab, args, timeout, stdin);
    if (confirm) await confirm(result);
  } catch (e) {
    try {
      await rpc("action_finish", { tab, permit: admitted.permit, uncertain: true, picture });
    } catch {
      throw new HarnessError("effect_unknown", "native input may have happened and its result could not be recorded; read this tab before acting again");
    }
    throw new HarnessError("effect_unknown", e instanceof Error ? e.message : "native input may have happened", { next: "snapshot or extract this tab and check the result before repeating input" });
  }
  try {
    const declined = result !== null && typeof result === "object" && ("pressed" in result && result.pressed === false || "set" in result && result.set === false);
    if (!declined) {
      const state = deliveryState.getStore();
      if (state) state.sent = true;
    }
    await rpc("action_finish", { tab, permit: admitted.permit, uncertain: false, picture: picture && !declined });
  } catch {
    throw new HarnessError("effect_unknown", "native input finished but its result could not be recorded; read this tab before acting again");
  }
  return result;
}

// Posts real input to the tab with a helper click, type, or key command.
// Safari hands an event to whichever tab is in front when it gets to it, not
// when it was posted, so both ends are guarded. Keys go only to a page that
// has keyboard focus. Afterwards this waits until the page has seen the
// helper's closing F20 press, which follows all the rest, before the user's
// tab can come back. A page does not see keys that go into an embedded
// frame, so that wait ends after half a second. Its failure is ignored: the
// input is already sent, and an error would invite a retry that repeats it.
async function post(tab: number, args: string[], keys: boolean, timeout?: number, stdin?: string, point?: Point): Promise<unknown> {
  const checkFocus = keys ? deliveryState.getStore()?.focus : undefined;
  const document = deliveryState.getStore()?.document;
  const target: InputTarget | undefined = point ?? (args[0] === "key" && slackEnter(args[1]) ||
    args[0] === "type" && /[\r\n]/.test(stdin ?? "") ? true : document ? false : undefined);
  const before = await pageState(tab, { focus: keys, after: -1, ms: keys ? 1000 : 0, ...(target === undefined ? {} : { binding: { target, document } }) });
  if (keys && !before.focus) throw new HarnessError("stale_view", "the page does not have keyboard focus, so no keys were sent; click a field with real_input first", { effect: "none" });
  const check = target === undefined || document !== undefined ? undefined : async () => {
    if (!before.document) throw new HarnessError("stale_view", "the browser did not identify the native input document; read the page again", { effect: "none" });
    const live = await pageState(tab, { focus: keys, after: -1, ms: 0, binding: { target, document: before.document } });
    if (live.document !== before.document || keys && !live.focus) {
      throw new HarnessError("stale_view", "the native input target changed; read the page again", { effect: "none" });
    }
  };
  const result = await deliver(tab, args, timeout, stdin, checkFocus ?? check);
  await pageState(tab, { focus: false, after: before.marks, ms: 500 }).catch(() => {});
  return result;
}

// How long a disabled control may take to enable with its tab in front,
// Safari holding the user's front all that while.
const ENABLE_MS = 5000;

// Clicks the middle of ref, or the point x, y, with the real mouse; the tab
// must be in front. x and y are what click takes: a point of the viewport
// in CSS px, as the page's clientX and clientY count it. locate gives the
// target in CSS px within the top page's viewport, and that viewport's
// size, once the tab has painted: an element's box scrolled into view with
// frame offsets added, or the point as a box of no size. webarea gives the
// page area of Safari's front window in screen points; their width ratio
// is the page zoom. An area whose height at that zoom is not the
// viewport's shows another page (another window came in front), where the
// click would land, so nothing is clicked. A window with no page on show
// has a prompt or panel in front of it, such as Touch ID or a passkey,
// which only the user can answer. The point clicked is in global screen
// points, negative on a display above or left of the main one.
async function clickAt(tab: number, a: Record<string, unknown>, count: number, button: string, holdMs?: number): Promise<Point> {
  const point = a.ref === undefined;
  const what = point ? `${String(a.x)}, ${String(a.y)}` : String(a.ref);
  const locate = async () => ((await rpc("locate", point ? { tab, x: a.x, y: a.y } : { tab, ref: a.ref })) ?? {}) as Partial<Rect & { innerWidth: number; innerHeight: number; disabled: true }>;
  let box = await locate();
  for (const until = Date.now() + ENABLE_MS; box.disabled && Date.now() < until;) {
    await Bun.sleep(250);
    box = await locate();
  }
  if (box.disabled) throw new HarnessError("stale_view", `${what} stayed disabled for ${ENABLE_MS / 1000} s, so it was not clicked`, { effect: "none", next: "complete what the page asks before it enables the control, then click again" });
  const { x, y, width, height, innerWidth, innerHeight } = box;
  if (typeof x !== "number" || typeof y !== "number" || typeof width !== "number" || typeof height !== "number" || typeof innerWidth !== "number" || typeof innerHeight !== "number") {
    throw new HarnessError("stale_view", `locate returned no box for ${what}: ${JSON.stringify(box)}`, { effect: "none" });
  }
  const cx = x + width / 2;
  const cy = y + height / 2;
  if ((!point && (width <= 0 || height <= 0)) || cx < 0 || cy < 0 || cx >= innerWidth || cy >= innerHeight) {
    throw new HarnessError("stale_view", `${what} is not visible in the page's ${innerWidth}x${innerHeight} viewport, so the mouse cannot reach it`, { effect: "none" });
  }
  const area = (await native(tab, ["webarea"]).catch((e: unknown) => {
    if (e instanceof Error && e.message.includes("no web page is showing")) {
      throw new HarnessError("unavailable", `Safari shows no page for tab ${tab}: a prompt or panel is in front of its window (Touch ID, a passkey, a permission), so no input was sent; the user must answer it (handoff)`, { effect: "none" });
    }
    throw e;
  })) as Rect;
  const scale = area.width / innerWidth;
  if (Math.abs(area.height / scale - innerHeight) > 2) {
    throw new HarnessError("unavailable", `Safari's front window shows a page of another size than tab ${tab}'s (another window or a panel came in front), so no input was sent; try again, and if a prompt is showing, the user must answer it (handoff)`, { effect: "none" });
  }
  const at = { x: Math.round(area.x + cx * scale), y: Math.round(area.y + cy * scale) };
  const since = Date.now();
  await post(tab, ["click", String(at.x), String(at.y), "--count", String(count), "--button", button,
    ...(holdMs === undefined ? [] : ["--hold", String(holdMs)])], false,
    undefined, undefined, { x: cx, y: cy });
  await rpc("popup_intent", { tab, since }).catch(() => {});
  return at;
}

// press_mark's answer once it has marked the element (pressMark in
// extension/content.js): the class the helper finds it by, and its
// window's size.
type Mark = { mark: string; width: number; height: number };
const isMark = (v: unknown): v is Mark =>
  !!v && typeof v === "object" && "mark" in v && typeof v.mark === "string" && "width" in v && typeof v.width === "number" && "height" in v && typeof v.height === "number";

// type_mark's answer (typeMark in extension/content.js): the field typed
// into, focused and with autocorrect off; how many boxes it begins of a
// row of code boxes, which takes a character a box; whether it takes line
// breaks (a textarea or editable text); and whether its text is plain (not
// editable text), which more can be set after.
type Field = Mark & { boxes: number; multiline: boolean; plain: boolean; focused: boolean };

// Marks the field: ref's, or with no ref the focused element. null where
// there is no text field to check (a canvas editor, a frame of another
// site's, a page that keeps focus on its body).
async function markField(tab: number, ref: unknown, text: string, append: boolean, beforeSubmit = false): Promise<Field | null> {
  const r = await rpc("type_mark", { tab, ...(ref === undefined ? {} : { ref }), text, append, ...(beforeSubmit && { beforeSubmit }) });
  if (r && typeof r === "object" && "field" in r) return null;
  if (!isMark(r) || !("boxes" in r) || typeof r.boxes !== "number" || !("multiline" in r) || !("plain" in r)) throw new Error(`type_mark returned no mark: ${JSON.stringify(r)}`);
  return { mark: r.mark, width: r.width, height: r.height, boxes: r.boxes, multiline: r.multiline === true, plain: r.plain === true,
    focused: "focused" in r && r.focused === true };
}

// Whether the field holds the text (after its own, with append) and has
// the page's focus (typeField in extension/content.js).
type Held = { kept: boolean; focused: boolean };
async function held(tab: number, ref: unknown, field: Field, text: string): Promise<Held> {
  const r = await rpc("type_field", { tab, ...(ref === undefined ? {} : { ref }), mark: field.mark, text });
  if (!r || typeof r !== "object" || !("kept" in r) || typeof r.kept !== "boolean") throw new Error(`type_field returned no answer: ${JSON.stringify(r)}`);
  return { kept: r.kept, focused: "focused" in r && r.focused === true };
}

// Real keys go FAST_GAP_MS apart where the field is checked after: text
// that came out wrong is typed again at the helper's own 40 ms, which a
// page that reformats the field after each key (a card mask) needs.
const FAST_GAP_MS = 8;

// Types text with real keys into the tab in front. A character takes about
// 60 ms at the slow pace (input.swift); allow twice that. Answers whether
// the field holds the text, where field can tell; whole: the text is all
// the field should hold, so typing it again after Cmd+A mends it.
async function typeKeys(tab: number, ref: unknown, field: Field | null, text: string, whole: boolean): Promise<boolean | undefined> {
  const timeout = 10000 + text.length * 120;
  if (field === null || !whole) {
    await post(tab, ["type"], true, timeout, text);
    return field === null ? undefined : (await held(tab, ref, field, text)).kept;
  }
  await post(tab, ["type", "--gap", String(FAST_GAP_MS)], true, timeout, text);
  if ((await held(tab, ref, field, text)).kept) return true;
  await post(tab, ["key", "cmd+a"], true);
  await post(tab, ["type"], true, timeout, text);
  return (await held(tab, ref, field, text)).kept;
}

// After a Return, whether the page took the text out of the field, as a
// chat does once it has sent it; undefined where the page cannot say (it
// moved on).
async function wasSent(tab: number, ref: unknown, field: Field, text: string): Promise<boolean | undefined> {
  const r = await rpc("type_field", { tab, ...(ref === undefined ? {} : { ref }), mark: field.mark, text, sent: true }).catch(() => undefined);
  return r && typeof r === "object" && "sent" in r && typeof r.sent === "boolean" ? r.sent : undefined;
}

// The read starts at typing, so an early reply counts but the agent's
// message does not (input.safari.ts).
async function replyTo(tab: number, ms: number, start: number): Promise<object> {
  const left = Math.max(0, Math.min(ms, WAIT_MAX_MS) - (Date.now() - start));
  const r = (await rpc("wait", { tab, changed: true, ms: left })) as { found?: boolean; added?: string[]; hint?: string };
  return r.found ? { reply: r.added ?? [] } : { reply: null, ...(r.hint === undefined ? {} : { hint: r.hint }) };
}

// A line break at the end of type's text sends what comes before it, as
// Return does in a chat.
const SENDS = /\r?\n$/;
const invalidInput = (message: string) => new HarnessError("invalid_argument", message, { effect: "none" });

// Keep native actions on one guarded path without listing another tool.
const REAL: Record<string, (tab: number, a: Record<string, unknown>) => Promise<object>> = {
  click: async (tab, a) => {
    const count = a.count ?? 1;
    if (count !== 1 && count !== 2 && count !== 3) throw invalidInput("count must be 1, 2, or 3");
    const button = a.button ?? "left";
    if (button !== "left" && button !== "right") throw invalidInput("button must be left or right");
    const holdMs = a.holdMs === undefined ? undefined : Number(a.holdMs);
    if (holdMs !== undefined && (!Number.isFinite(holdMs) || holdMs < 0 || holdMs > 10_000)) throw invalidInput("holdMs must be 0 to 10000 ms");
    const at = await clickAt(tab, a, count, button, holdMs);
    return { ok: true, at, background: true };
  },
  type: async (tab, a) => {
    const text = a.text;
    if (typeof text !== "string") throw invalidInput("type needs text");
    const start = Date.now();
    // one kind of line break, as a textarea holds them
    const body = text.replace(SENDS, "").replace(/\r\n?/g, "\n");
    if (a.send !== undefined && SENDS.test(text)) throw invalidInput("send clicks the page's Send button in place of Return: end text without a line break, or leave out send");
    const sends = SENDS.test(text) || a.send !== undefined;
    if (a.reply !== undefined && !(sends && typeof a.reply === "number" && Number.isFinite(a.reply))) {
      throw invalidInput("reply is how many ms to wait for an answer to text sent with send or a line break at its end");
    }
    const append = a.append === true;
    const field = await markField(tab, a.ref, body, append, sends);
    const state = deliveryState.getStore();
    if (inDaemon.getStore() && state && field) state.focus = async () => {
      const result = await rpc("type_field", { tab, ...(a.ref === undefined ? {} : { ref: a.ref }), mark: field.mark, text: "", focusOnly: true });
      if (!result || typeof result !== "object" || !("focused" in result) || result.focused !== true) {
        throw new HarnessError("stale_view", "the marked field no longer has focus; read the page again", { effect: "none" });
      }
    };
    // what the check can judge: no Tab, which real keys take as a move to
    // the next field, and line breaks only in a field that holds them
    const checkable = field !== null && body !== "" && !body.includes("\t") && (field.multiline || !body.includes("\n")) ? field : null;
    const sendRef = a.send;
    const returns = sends && sendRef === undefined;
    if (a.ref !== undefined && (!inDaemon.getStore() || !field?.focused)) await clickAt(tab, a, 1, "left");
    if (a.ref !== undefined && !append) await post(tab, ["key", "cmd+a"], true);
    const whole = checkable !== null && checkable.boxes === 0 && a.ref !== undefined && !append && !body.includes("\n");
    const kept = await typeKeys(tab, a.ref, checkable, body, whole);
    if (returns && kept !== false) await post(tab, ["key", "Enter"], true);
    if (!sends) return { ok: true, background: true, ...(kept === undefined ? {} : { kept }) };
    if (kept === false) return { ok: true, kept, sent: false, hint: "the field does not hold the text as typed, so it was not sent: read the field, then type it again" };
    if (sendRef !== undefined) await clickAt(tab, { ref: sendRef }, 1, "left");
    const sent = checkable ? await wasSent(tab, a.ref, checkable, body) : undefined;
    const answer = {
      ok: true,
      background: true,
      ...(sent === undefined ? {} : { sent }),
    };
    if (sent === false) return { ...answer, hint: sendRef === undefined ? "Return left the text in the field, so the page did not send it: pass its Send button's ref as send" : "the text stayed in the field after its Send button was clicked, so the page did not send it: look at the page" };
    return typeof a.reply === "number" ? { ...answer, ...(await replyTo(tab, a.reply, start)) } : answer;
  },
  key: async (tab, a) => {
    const key = a.key;
    if (typeof key !== "string" || !key.trim()) throw invalidInput("key needs key");
    await post(tab, ["key", key], true);
    return { ok: true };
  },
};

function inputTool(): Tool {
  return {
    desc: "Native off-screen mouse and keyboard events in Harness Browser when scripted clicks or keys fail. {{code}} fills unseen codes.",
    params: {
      tab: TAB,
      do: { type: "string", enum: ["click", "type", "key"] },
      ref: REF,
      text: { type: "string", description: "to type; a final line break sends it" },
      send: { description: "Send button's ref, if the auto one misses" },
      reply: { type: "number", description: "ms to wait for the answer to sent text" },
      secret: TOOLS.type.params.secret,
      from: TOOLS.type.params.from,
      from_selector: TOOLS.type.params.from_selector,
      key: { type: "string", description: "key name or combo" },
      count: { type: "number", description: "2 or 3: double or triple click" },
      holdMs: { type: "number", description: "0 to 10000: keep the button down this long (a press-and-hold human check)" },
    },
    unlisted: {
      secret: TOOLS.type.params.secret,
      x: X, y: Y,
      append: { type: "boolean", description: "keep the field's text" }, sender: CODE_SENDER, account: CODE_ACCOUNT,
      routeOrigin: { type: "string", description: "origin bound to a native input referral" },
    },
    required: ["tab", "do"],
    run: async (a) => {
      const act = typeof a.do === "string" ? REAL[a.do] : undefined;
      if (!act) throw invalidInput("do must be click, type, or key");
      const point = a.x !== undefined || a.y !== undefined;
      if (point && (a.do !== "click" || a.ref !== undefined)) throw invalidInput("x and y need click without ref");
      if (point && !(Number.isFinite(a.x) && Number.isFinite(a.y))) throw invalidInput("a point needs x and y, both finite numbers");
      if (a.do === "click" && !point && a.ref === undefined) throw invalidInput("click needs ref, or x and y");
      if (!WEBKIT) {
        throw new HarnessError("blocked", "native input runs in Harness Browser, not Safari: Safari keeps the user's own tabs alone, and agents' tabs run in Harness Browser", {
          effect: "none",
          next: "call again without --browser safari and without BROWSER_HARNESS_MODE=safari",
        });
      }
      if (!inDaemon.getStore()) return rpc("real_input", a, true);
      // The daemon names the tab: it alone hears the new id a deploy gave a
      // tab the agent calls by its old one, and says so in replaced.
      const routeOrigin = typeof a.routeOrigin === "string" ? a.routeOrigin : undefined;
      const local = inDaemon.getStore();
      const { tab, originChecked, ...news } = (await rpc("resolve_tab", { tab: a.tab, ...(routeOrigin === undefined || local ? {} : { routeOrigin }) })) as { tab: number; originChecked?: boolean };
      if (!local && routeOrigin !== undefined && originChecked !== true) throw new HarnessError("stale_view", "the tab's origin could not be checked before native input", { effect: "none" });
      const state: Delivery = { sent: false, routeOrigin };
      if (local) {
        const initial = await pageState(tab, { focus: false, after: -1, ms: 0, binding: { target: false } }).catch(() => undefined);
        if (!initial?.document) throw new HarnessError("unavailable", "the browser did not identify the input document; reload the browser extension and read the page again", { effect: "none" });
        state.document = initial.document;
        if (routeOrigin !== undefined) await rpc("resolve_tab", { tab, routeOrigin });
      }
      await slackSend(tab, a);
      if (state.document !== undefined) {
        await pageState(tab, { focus: false, after: -1, ms: 0, binding: { target: false, document: state.document } });
        requireNativeInputTurn(tab);
      }
      return deliveryState.run(state, async () => {
        try {
          return { ...(await act(tab, a)), ...news };
        } catch (error) {
          if (deliveryState.getStore()?.sent && error instanceof HarnessError && error.effect === "none") {
            throw new HarnessError("effect_unknown", error.message, { next: "input already reached the page; read it before repeating this action" });
          }
          throw error;
        }
      });
    },
  };
}

let sharedTool: Tool | undefined;
export const INPUT_TOOLS: Record<string, Tool> = {
  get real_input() { return sharedTool ??= inputTool(); },
};
