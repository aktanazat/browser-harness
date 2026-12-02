// Per-tab lanes: one acting call at a time on a tab.

import { AsyncLocalStorage } from "node:async_hooks";
import { HarnessError } from "./failures.ts";
import { currentOwner, processName } from "./owner.ts";

// Longer than an action takes, shorter than a page load: a caller behind a
// goto or an upload hears who holds the tab instead of waiting it out.
const WAIT_MS = 10_000;

const always = () => true;

const ACTING: Record<string, (a: Record<string, unknown>) => boolean> = {
  click: always,
  type: always,
  real_input: always,
  press: always,
  select: (a) => a.option !== undefined,
  hover: always,
  goto: always,
  history: always,
  upload: (a) => a.find === undefined,
  // read: a site kit's request that only reads (Slack's history goes out as a POST from its page) and so can run twice.
  eval: (a) => a.read !== true,
  fetch: (a) => {
    if (a.read === true) return false;
    const method = String(a.method ?? "GET").toUpperCase();
    return a.body !== undefined || (method !== "GET" && method !== "HEAD");
  },
  card_fill: always,
  refill: always,
  passwords: (a) => a.do === "fill" || a.do === "code" || a.do === "change" || a.do === "confirm" || a.do === "discard",
  dialog: (a) => a.do === "accept" || a.do === "dismiss",
};

// Whether a call changes its tab's page.
export const acts = (tool: string, args: Record<string, unknown>) => Object.hasOwn(ACTING, tool) && ACTING[tool](args);

const EXTRA_EFFECTS: Record<string, true> = { close: true, window: true, activate: true, type_mark: true };

export function affectsPage(tool: string, args: Record<string, unknown>): boolean {
  // A download clicks only by ref alone; by url, or of the file its tab shows, it fetches (download in tools.ts).
  if (tool === "download") return args.ref !== undefined && args.url === undefined && args.urls === undefined;
  return acts(tool, args) || Object.hasOwn(EXTRA_EFFECTS, tool) || tool === "cookies" && (args.do === "set" || args.do === "clear");
}

function gathersPage(tool: string, args: Record<string, unknown>): boolean {
  return tool === "harvest" ||
    (tool === "extract" && (args.expand === true || args.scroll === true)) ||
    (tool === "net" && (args.pages !== undefined || args.continue !== undefined));
}

const INSPECTION_READS: Record<string, true> = {
  tabs: true, tab_metadata: true, info: true, snapshot: true, extract: true, run: true, element: true, painted: true, lookalikes: true,
  browsing_history: true, status: true, doctor: true, action_finish: true, input_state: true,
};

export function inspectionAllowed(tool: string, args: Record<string, unknown>): boolean {
  if (gathersPage(tool, args)) return false;
  if (Object.hasOwn(INSPECTION_READS, tool)) return true;
  switch (tool) {
    case "wait": return !args.front;
    case "select": return !acts(tool, args);
    case "dialog":
    case "net":
    case "console": return args.do === undefined || args.do === "read";
    case "pdf": return args.do === "read";
    case "memory": return args.do === undefined || args.do === "status" || args.do === "search" || args.do === "show";
    default: return false;
  }
}

type Holder = { tool: string; owner: number | undefined; since: number };
type Turn = { tool: string; owner: number | undefined; go: () => void };
type Lane = { holder: Holder; waiting: Turn[] };

const lanes = new Map<number, Lane>();
const heldLanes = new AsyncLocalStorage<{ tab: number; lane: Lane; active: boolean; owner: number | undefined }[]>();

type Action = { tool: string; owner: number | undefined; seq: number; done: Promise<void> };
type Reader = { owner: number; tools: Set<string> };
const actions = new Map<number, Set<Action>>();
const readers = new Map<number, Set<Reader>>();
let arrivals = 0;

// The reads that wait for their agent's actions on the tab, and are asked
// again when one arrives while they run.
const ORDERED_READS: Record<string, true> = { snapshot: true, extract: true, eval: true, element: true, info: true };

// What a call waited on for its turn: a lane here, its agent's last turn ending (tools.ts callTool), the daemon restarting.
type Queue = { ms: number; on: string[]; order?: string };
const queues = new AsyncLocalStorage<Queue>();

// Runs a call that arrived at arrived, which before waited for on, and
// notes its waits in its answer (withQueued).
export async function queuing(arrived: number, run: () => Promise<unknown>, before = 0, on = ""): Promise<unknown> {
  const queue: Queue = { ms: before, on: before > 0 ? [on] : [] };
  return withQueued(await queues.run(queue, run), queue.ms, queue.on.join(", "), arrived, queue.order);
}

// A call that waited a second or more for its turn says how long, on what, and when it arrived, in a note every answer's text.
export function withQueued(result: unknown, ms: number, on: string, arrived: number, order?: string): unknown {
  if (!result || typeof result !== "object" || Array.isArray(result)) return result;
  const notes = [
    ...(order === undefined ? [] : [order]),
    ...(ms < 1000 ? [] : [`this call waited ${Math.round(ms / 1000)} s for its turn (${on}), from ${new Date(arrived).toISOString().slice(11, 19)} UTC`]),
  ];
  if (!notes.length) return result;
  const text = notes.join("; ");
  const had = "note" in result ? result.note : undefined;
  return { ...result, note: had === undefined ? text : `${String(had)}; ${text}` };
}

// Runs a call, in its tab's lane when it acts, after the acting calls already queued on that tab.
export async function inLane<T>(tool: string, args: Record<string, unknown>, resolve: (tab: unknown) => Promise<number>, run: () => Promise<T>): Promise<T> {
  // extract's expand and scroll, and the repl's harvest, click and scroll the page as they read it, and net's pages may scroll it.
  if (!acts(tool, args) && !gathersPage(tool, args)) return run();
  const tab = await resolve(args.tab).catch(() => undefined);
  if (tab === undefined) return run();
  const inherited = heldLanes.getStore() ?? [];
  const held = inherited.find((held) => held.active && held.tab === tab && held.lane === lanes.get(tab) && held.owner === currentOwner());
  if (held) return run();
  const owner = currentOwner();
  const { promise: done, resolve: finish } = Promise.withResolvers<void>();
  const action: Action = { tool, owner, seq: ++arrivals, done };
  let running = actions.get(tab);
  if (!running) actions.set(tab, running = new Set());
  running.add(action);
  const watching = readers.get(tab);
  if (watching) for (const reader of watching) if (reader.owner === owner) reader.tools.add(tool);
  try {
    const asked = Date.now();
    const before = lanes.get(tab)?.holder;
    const lane = await enter(tab, tool, owner);
    const queue = queues.getStore();
    if (queue && before !== undefined) {
      queue.ms += Date.now() - asked;
      queue.on.push(`tab ${tab}'s ${before.tool}`);
      if (owner !== undefined && before.owner === owner) queue.order = `ran after this agent's ${before.tool} on tab ${tab}, which arrived first; that ${before.tool} saw the page before this ${tool}`;
    }
    const scope = { tab, lane, active: true, owner };
    try {
      return await heldLanes.run([...inherited, scope], run);
    } finally {
      scope.active = false;
      leave(tab, lane);
    }
  } finally {
    running.delete(action);
    if (!running.size) actions.delete(tab);
    finish();
  }
}

// A read waits for the acting calls its own agent already sent on the tab, and one that arrives while the read waits or runs.
const ORDER_WAIT_MS = 10_000;

async function ended(list: Action[]): Promise<boolean> {
  const { promise: late, resolve } = Promise.withResolvers<false>();
  const timer = setTimeout(() => resolve(false), ORDER_WAIT_MS);
  try {
    return await Promise.race([Promise.all(list.map((a) => a.done)).then(() => true), late]);
  } finally {
    clearTimeout(timer);
  }
}

export async function ordered<T>(tool: string, args: Record<string, unknown>, resolve: (tab: unknown) => Promise<number>, run: () => Promise<T>): Promise<T> {
  const owner = currentOwner();
  if (!Object.hasOwn(ORDERED_READS, tool) || owner === undefined || !/^\d+$/.test(String(args.tab))) return run();
  const tab = await resolve(args.tab).catch(() => undefined);
  if (tab === undefined || (heldLanes.getStore() ?? []).some((held) => held.active && held.tab === tab)) return run();
  const pending = (after: number) => {
    const matches: Action[] = [];
    const running = actions.get(tab);
    if (running) for (const a of running) if (a.owner === owner && a.seq > after) matches.push(a);
    return matches;
  };
  const ahead = pending(0);
  const asked = arrivals;
  const notes: string[] = [];
  const watching = readers.get(tab) ?? new Set<Reader>();
  const reader: Reader = { owner, tools: new Set() };
  watching.add(reader);
  readers.set(tab, watching);
  let answer: T;
  try {
    if (ahead.length && !(await ended(ahead))) notes.push(`this agent's ${[...new Set(ahead.map((a) => a.tool))].join(" and ")} on tab ${tab} was still running when this ${tool} answered`);
    answer = await run();
    if (reader.tools.size) {
      const names = [...reader.tools].join(" and ");
      const comparing = args.diff === true || args.updates === true || args.since !== undefined;
      if (comparing) notes.push(`this agent's ${names} on tab ${tab} arrived while this ${tool} ran; read again to see the page after it`);
      else {
        const alongside = pending(asked);
        if (!alongside.length || await ended(alongside)) {
          answer = await run();
          notes.push(`read again after this agent's ${names} on tab ${tab}, which arrived while it ran`);
        } else notes.push(`this agent's ${names} on tab ${tab} arrived while this ${tool} ran and was still running when it answered`);
      }
    }
  } finally {
    watching.delete(reader);
    if (!watching.size) readers.delete(tab);
  }
  return notes.length ? (withQueued(answer, 0, "", Date.now(), notes.join("; ")) as T) : answer;
}

function enter(tab: number, tool: string, owner: number | undefined): Promise<Lane> {
  const lane = lanes.get(tab);
  if (!lane) {
    const taken: Lane = { holder: { tool, owner, since: Date.now() }, waiting: [] };
    lanes.set(tab, taken);
    return Promise.resolve(taken);
  }
  const { promise, resolve, reject } = Promise.withResolvers<Lane>();
  const turn: Turn = {
    tool,
    owner,
    go: () => {
      clearTimeout(timer);
      resolve(lane);
    },
  };
  lane.waiting.push(turn);
  const timer = setTimeout(() => {
    lane.waiting.splice(lane.waiting.indexOf(turn), 1);
    busy(tab, lane.holder).then(reject, reject);
  }, WAIT_MS);
  return promise;
}

// The lane passes to the next call in line, or is gone.
function leave(tab: number, lane: Lane) {
  const next = lane.waiting.shift();
  if (!next) {
    lanes.delete(tab);
    return;
  }
  lane.holder = { tool: next.tool, owner: next.owner, since: Date.now() };
  next.go();
}

async function busy(tab: number, holder: Holder): Promise<Error> {
  const name = holder.owner === undefined ? undefined : await processName(holder.owner);
  const who = holder.owner === undefined ? "an unknown caller" : name ? `${name} pid ${holder.owner}` : `pid ${holder.owner}`;
  const held = Math.round((Date.now() - holder.since) / 1000);
  return new HarnessError("timeout", `tab ${tab} is busy with ${holder.tool} from ${who} for ${held} s; wait or use your own tab`, { effect: "none", retryable: true });
}
