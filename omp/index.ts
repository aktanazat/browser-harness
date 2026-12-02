import { connectionRefused, daemonBack, everyDaemon, type Missed } from "../daemon/rpc.ts";
import { setSessionTask } from "../daemon/session-task.ts";
import { weeklySweep } from "../daemon/storage-sweep.ts";
import { newRun, unanswered, webResult, type Block, type ToolResult } from "./walls.ts";
import { browserSubcommand, ownWords, pipelinesOf } from "./shell.ts";

type AgentEnd = { willContinue?: boolean };
type Context = {
  mode: string;
  agent?: { kind: "main" | "sub"; id: string; parentId?: string };
  sessionManager?: { getSessionId(): string };
};
type ToolCall = { toolName: string; toolCallId?: string; input: Record<string, unknown> };
type ToolCallResult = { input: Record<string, unknown> } | { block: true; reason: string };
type ExtensionApi = {
  on(event: "agent_end", handler: (event: AgentEnd, ctx: Context) => void | Promise<void>): void;
  on(event: "tool_call", handler: (event: ToolCall, ctx: Context) => Promise<ToolCallResult | undefined>): void;
  on(event: "tool_result", handler: (event: ToolResult, ctx: Context) => Promise<{ content: Block[] } | undefined>): void;
  on(event: "session_stop", handler: (event: unknown, ctx: Context) => { continue: true; additionalContext: string } | undefined): void;
  on(event: "before_agent_start", handler: (event: unknown, ctx: Context) => void): void;
  logger?: { warn(message: string): void };
};

// omp runs each helper in a session of its own. A helper's task also names
// its lead's session, fixed at the helper's first call, so the daemon keeps
// a session's reads for its helpers too (daemon/reads.ts). By agent id, the
// lead's session of that agent's latest call; by helper session, its lead's.
const leadOfAgent = new Map<string, string>();
const leadOfHelper = new Map<string, string>();

function taskOf(ctx: Context): string | undefined {
  const session = ctx.sessionManager?.getSessionId();
  const agent = ctx.agent;
  if (!session || !agent?.id) return undefined;
  const parent = agent.parentId === undefined ? undefined : leadOfAgent.get(agent.parentId);
  const lead = agent.kind === "main" ? session : leadOfHelper.get(session) ?? parent ?? session;
  if (agent.kind === "sub") leadOfHelper.set(session, lead);
  leadOfAgent.set(agent.id, lead);
  return JSON.stringify(lead === session ? [session, agent.id] : [session, agent.id, lead]);
}

// A lead's turn end releases its pages this long after its agent_end,
// unless its session starts again first. omp ends a reply the user's
// message interrupts with a final agent_end and starts the next run about
// a second later: from 11-02 to 11-04, 19 tab closes came within the same
// minute as such a steer, and each cost the agent a failed call and a
// fresh load (AuditSafariHarness-2). A helper's end releases at once.
const RELEASE_DELAY_MS = 15_000;
// By lead session, its release waiting out that pause.
const releasing = new Map<string, { timer: Timer; controller: AbortController }>();

function stopRelease(session: string): void {
  const scheduled = releasing.get(session);
  if (!scheduled) return;
  clearTimeout(scheduled.timer);
  scheduled.controller.abort();
  releasing.delete(session);
}

export default function safariTurnEnd(pi: ExtensionApi) {
  pi.on("tool_call", async (event, ctx) => {
    // A helper ends its run by calling yield; one whose run met a page
    // that did not load, with no Safari attempt at it, is sent back once.
    if (event.toolName === "yield" && ctx.agent?.kind === "sub") {
      const session = ctx.sessionManager?.getSessionId();
      const reason = session === undefined ? undefined : unanswered(session);
      return reason === undefined ? undefined : { block: true, reason };
    }
    const shell = event.toolName === "bash" ? await guardShell(event.input) : undefined;
    if (shell && "block" in shell) return shell;
    const task = taskOf(ctx);
    if (task === undefined) return shell;
    if (event.toolName.startsWith("mcp__browser_")) {
      // Eval cells consume the tool reply as data; only the model's own
      // calls can receive a snapshot update instead of the complete page.
      const own = event.toolCallId !== undefined && !event.toolCallId.startsWith("js-") ? { __safariVerbatim: true } : {};
      return { input: { ...event.input, __safariTask: task, ...own } };
    }
    // Every shell command's calls carry the task, not only safari's:
    // scripts and REPL code it starts reach the daemon through rpc.ts too.
    const session = ctx.sessionManager?.getSessionId();
    if (event.toolName === "bash" && session) {
      try {
        setSessionTask(session, task);
      } catch (e: unknown) {
        // omp blocks a command whose tool_call handler throws
        pi.logger?.warn(`browser-harness: shell commands go without their task: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return shell;
  });
  pi.on("agent_end", (event, ctx) => {
    if (event.willContinue || (ctx.mode === "print" && ctx.agent?.kind !== "sub")) return;
    const task = taskOf(ctx);
    if (ctx.agent?.kind !== "sub") {
      // The lead's own task, which also reaches the pages no task names:
      // its helpers' pages are theirs to release, and they may still run.
      const session = ctx.sessionManager?.getSessionId() ?? "";
      stopRelease(session);
      const controller = new AbortController();
      const timer = setTimeout(() => {
        void release(pi, task, controller.signal).finally(() => {
          if (releasing.get(session)?.controller === controller) releasing.delete(session);
        });
      }, RELEASE_DELAY_MS);
      timer.unref();
      releasing.set(session, { timer, controller });
      return;
    }
    if (task === undefined) {
      pi.logger?.warn("browser-harness turn end: helper task identity is unavailable; leaving its pages protected");
      return;
    }
    return release(pi, task);
  });
  pi.on("tool_result", (event, ctx) => webResult(event, ctx.sessionManager?.getSessionId(), () => taskOf(ctx)));
  // A lead's run that would end the same way continues once.
  pi.on("session_stop", (_event, ctx) => {
    const session = ctx.sessionManager?.getSessionId();
    const reason = session === undefined ? undefined : unanswered(session);
    return reason === undefined ? undefined : { continue: true, additionalContext: reason };
  });
  pi.on("before_agent_start", (_event, ctx) => {
    const session = ctx.sessionManager?.getSessionId();
    if (ctx.agent?.kind === "sub") return;
    stopRelease(session ?? "");
    if (session !== undefined) newRun(session);
    // Agents' LocalStorage slows every navigation to a site with no cookies
    // (daemon/storage-sweep.ts); a lead's run starting sweeps it weekly.
    setTimeout(() => {
      try {
        weeklySweep();
      } catch (e: unknown) {
        pi.logger?.warn(`browser-harness: agents' website data not swept: ${e instanceof Error ? e.message : String(e)}`);
      }
    }, 0).unref();
  });
}

// ---------- safari output a shell command hides ----------

// From 11-06 to 11-16, 383 of 492 distinct shell commands that ran the
// browser CLI piped its output into head, tail, grep, sed or cut, or sent it
// to /dev/null, against the card; on 11-11 and 11-16 a failed call went
// with it (LOCK#691-692, BERK#168). Shell loops of goto, eval and window
// ran a page at a time where one map or shots call reads them all.
const CUTS: Record<string, true> = { head: true, tail: true, grep: true, sed: true, cut: true };
const LOOPED: Record<string, true> = { map: true, eval: true, goto: true, open: true, shot: true, window: true, repl: true };
const LOOPS: Record<string, true> = { for: true, while: true, until: true, select: true };
const DEV_NULL = /^(?:1|&)?>>?\/dev\/null$|^>&\/dev\/null$/;
const STDOUT_REDIR = /^(?:1|&)?>>?$|^>&$/;
const NO_QUIET: Record<string, true> = { serve: true, mcp: true };
// A redirect of a command's output to /dev/null, with the stderr redirect
// next to it, as one command's own words write it.
const SILENCING = /(?:[ \t]+2>&1)?[ \t]+(?:[1&]?>>?|>&)[ \t]*\/dev\/null(?:[ \t]+2>&1|[ \t]+2>[ \t]*\/dev\/null)?(?=[ \t;]|$)/g;
const ACTIONS_WITH_SNAPSHOT: Record<string, true> = {
  goto: true, back: true, forward: true, reload: true, history: true,
  click: true, clickat: true, type: true, press: true, refill: true,
  select: true, hover: true, upload: true, wait: true,
};
const PIPE_HINTS: Record<string, string> = {
  snapshot: "narrow it with --query or --root, or keep a long output whole with --save and read that file",
  extract: "narrow it with --query or --selector, or keep a long output whole with --save and read that file",
  map: "narrow each page with --query, --selector, or --root, or keep full outputs with --save and read those files",
  eval: "take the value alone with --raw, or keep a long output whole with --save and read that file",
  fetch: "keep a long output whole with --save and read that file",
  open: "take the tab's id alone with `browser open --id URL`, or narrow its snapshot with --snapshot=<words>",
  tabs: "filter by site with --site",
  repl: "return only what you need from the script or redirect to a file and read that file",
  serve: "redirect to a log file instead of piping",
  mcp: "run it without the pipe",
};
const CARD_PIPE = "\"Read the whole answer.\"";
const CARD_QUIET = "\"A CLI step whose answer you do not need takes `-q`: silent when it works, one line and exit 1 when it misses.\"";
const CARD_LOOP = "\"Read known addresses with one `browser map URL1 URL2` (1–20 pages). ... Never loop over `goto`, `map`, or `eval` in a shell.\" and \"Screenshots of several pages: one `shots` call (`browser shots --widths 1440 --out DIR URL...`), not a loop of `window` and `shot`.\"";

function pipeAdvice(sub: string): string {
  const tip = Object.hasOwn(PIPE_HINTS, sub) ? PIPE_HINTS[sub]
    : Object.hasOwn(ACTIONS_WITH_SNAPSHOT, sub) ? "use -q if you do not need its output, or --snapshot=<words> to narrow its snapshot"
    : !Object.hasOwn(NO_QUIET, sub) ? "use -q if you do not need its output"
    : "run it without the pipe";
  return Object.hasOwn(NO_QUIET, sub) ? `${tip}.` : `${tip}. A pipe into jq is fine.`;
}

function quietAdvice(sub: string): string {
  if (Object.hasOwn(NO_QUIET, sub)) return `\`browser ${sub}\` sends its output to /dev/null, which hides a failed call. Run it without >/dev/null or redirect to a log file.`;
  return `\`browser ${sub}\` sends its output to /dev/null, which hides a failed call. The card says: ${CARD_QUIET} Give \`browser ${sub}\` -q instead.`;
}

const FILTER_WORD = String.raw`(?:'[^'\n]*'|"[^"$\x60\\\n]*"|[\w.:,+=/^][-\w.:,+=/^]*)`;
const COUNT_FILTER = /^(?:head|tail)(?:[ \t]+(?:-\d+|(?:-[nc][ \t]*|--(?:lines|bytes)[= \t])[+-]?\d+))*$/;
const CUT_FILTER = new RegExp(String.raw`^cut(?=.*[ \t]-[bcf][ \t]*[-\d,])(?:[ \t]+(?:-[bcf][ \t]*[-\d,]+|-d[ \t]*${FILTER_WORD}|-s))+$`);
const GREP_FILTER = new RegExp(String.raw`^grep(?:[ \t]+-[EFGivnwxoa]+)*(?:[ \t]+(?:--|-e))?[ \t]+${FILTER_WORD}$`);

function displayFilter(text: string, last: boolean): boolean {
  return COUNT_FILTER.test(text) || CUT_FILTER.test(text) || /^sed\s+-n\s+['"]\d+(?:,\d+)?p['"]$/.test(text)
    || (!last && GREP_FILTER.test(text));
}

async function guardShell(input: Record<string, unknown>): Promise<ToolCallResult | undefined> {
  const { command } = input;
  if (typeof command !== "string" || !/(?:^|[\s;&|('"`])(?:browser|safari)\s/.test(command)) return undefined;
  const found = new Map<string, string>();
  const displays: { start: number; pipe: number; end: number; terminal: boolean }[] = [];
  const silenced: { start: number; end: number; quiet: boolean }[] = [];
  let silencedCommands = 0;
  let removedCuts = 0;
  let guardedCuts = 0;
  let depth = 0;
  const pipelines = pipelinesOf(command);
  // Only rewrite straight-line output. A filter in shell control flow may decide what runs next.
  const readsShellStatus = /\$(?:\?|\{\?\}|\{?PIPESTATUS\b)|\bpipefail\b/.test(command);
  const compound = pipelines.some(({ top, commands }) => top && commands.some(([word]) => /^(?:if|then|else|elif|fi|case|esac|for|while|until|select|do|done|[{}])$/.test(word)));
  for (const { commands, pipes, start, end, top } of pipelines) {
    let ran: string | undefined;
    for (const words of commands) {
      let own = ownWords(words);
      if (Object.hasOwn(LOOPS, own[0] ?? "")) {
        depth++;
        own = ownWords(own.slice(1));
      } else if (own[0] === "done") depth = Math.max(0, depth - 1);
      const name = own[0] ?? "";
      if (ran !== undefined && name === "jq") {
        ran = undefined;
        continue;
      }
      if (ran !== undefined && Object.hasOwn(CUTS, name)) {
        guardedCuts++;
        if (!found.has("pipe")) found.set("pipe", `\`browser ${ran}\` pipes its output into ${name}, which can hide a failed call. The card (browser guide) says: ${CARD_PIPE} Run it without the pipe: ${pipeAdvice(ran)}`);
      }
      const sub = await browserSubcommand(own);
      if (sub === undefined) continue;
      ran ??= sub;
      if (own.some((w, i) => DEV_NULL.test(w) || (STDOUT_REDIR.test(w) && own[i + 1] === "/dev/null"))) {
        silencedCommands++;
        if (top && commands.length === 1 && !Object.hasOwn(NO_QUIET, sub)) silenced.push({ start, end, quiet: own.includes("-q") || own.includes("--quiet") });
        if (!found.has("quiet")) found.set("quiet", quietAdvice(sub));
      }
      if (depth > 0 && Object.hasOwn(LOOPED, sub) && !found.has("loop")) {
        found.set("loop", `a shell loop runs \`browser ${sub}\` a page at a time. The card says: ${CARD_LOOP} Read every address in one browser map call (--what eval --expression for a script on each page), take widths with one browser shots call, or put steps that must go page by page in one browser repl script.`);
      }
    }
    if (!top || compound || pipes.length === 0 || pipes.length !== commands.length - 1) continue;
    const terminal = /^;?(?:\s|#[^\n]*)*$/.test(command.slice(end));
    if (!terminal && (readsShellStatus || !/[;\n]/.test(command[end] ?? ""))) continue;
    const first = ownWords(commands[0]);
    if (ran === undefined || !/^(browser|safari)$/.test(first[0] ?? "") || first[1] !== ran
      || !/^(?:browser$|safari$|timeout$|[A-Za-z_]\w*=)/.test(commands[0][0]) || Object.hasOwn(NO_QUIET, ran)
      || commands[0].some((word) => /[<>]/.test(word) && word !== "2>&1")
      || !pipes.every((at, i) => displayFilter(command.slice(at + (command[at + 1] === "&" ? 2 : 1), pipes[i + 1] ?? end).trim(), i === pipes.length - 1))) continue;
    displays.push({ start, pipe: pipes[0], end, terminal });
    removedCuts += pipes.length;
  }
  if (found.size === 0) return undefined;
  // A browser command alone whose output goes to /dev/null runs with -q
  // instead, which is as silent when it works and says a miss: in the
  // sessions from 11-28 to 11-30, 29 commands were refused for it, each
  // a model turn to send again.
  const quieted = silenced.flatMap(({ start, end, quiet }) => {
    const words = [...command.slice(start, end).matchAll(SILENCING)];
    return words.length === 0 ? [] : [{ start, end, text: `${command.slice(start, end).replace(SILENCING, "")}${quiet ? "" : " -q"}` }];
  });
  const pipesRewritten = !found.has("pipe") || (guardedCuts === removedCuts && displays.length > 0);
  const quietsRewritten = !found.has("quiet") || (quieted.length === silencedCommands);
  if (!found.has("loop") && pipesRewritten && quietsRewritten) {
    const edits = [
      ...displays.map(({ start, pipe, end, terminal }) => {
        const original = command.slice(start, pipe);
        return { start, end, text: terminal ? original : `( ${original} || printf '\\nbrowser: exit %d\\n' "$?" >&2 )` };
      }),
      ...quieted,
    ].sort((a, b) => a.start - b.start);
    let rewritten = "";
    let cursor = 0;
    for (const { start, end, text } of edits) {
      rewritten += command.slice(cursor, start) + text;
      cursor = end;
    }
    return { input: { ...input, command: rewritten + command.slice(cursor) } };
  }
  return { block: true, reason: `browser: refused before it ran. ${[...found.values()].join("\n")}` };
}

// How long one release waits on the daemon. It first drains the task's
// calls in flight, and a lead interrupted mid-call may have one waiting on
// a page or the user for minutes; its pages then close when unused for 20
// minutes or as this process exits.
const RELEASE_MS = 30_000;

// A release the daemon missed as it restarted (a deploy) goes again once
// it answers: before 11-06 it was dropped, and the turn's pages stayed
// until the idle close (AuditSafariHarness-10). It goes to each browser's
// daemon, as an agent may have pages in both.
async function release(pi: ExtensionApi, task?: string, signal?: AbortSignal): Promise<void> {
  const admission = { owner: process.pid, ...(task === undefined ? {} : { task }) };
  const warn = (e: unknown) => {
    const timedOut = e instanceof Error && e.name === "TimeoutError";
    pi.logger?.warn(`browser-harness turn end: ${timedOut ? `no answer within ${RELEASE_MS / 1000} s; its pages close when unused for 2 minutes or when this process exits` : e instanceof Error ? e.message : String(e)}`);
  };
  const bases = everyDaemon();
  await Promise.all(bases.map(async (base) => {
    try {
      let answer = await releaseOnce(base, admission, signal);
      if (typeof answer === "string" && !signal?.aborted && await daemonBack(base, answer, signal) && !signal?.aborted) answer = await releaseOnce(base, admission, signal);
      if (answer === "restarting") throw new Error(`the daemon at ${base} was restarting, and did not answer again in time`);
      if (typeof answer !== "string" && answer.failed > 0) warn(new Error(`could not close ${answer.failed} tab(s); they close when this process exits`));
    } catch (e: unknown) {
      if (!signal?.aborted) warn(e);
    }
  }));
}

async function releaseOnce(base: string, admission: { owner: number; task?: string }, cancelled?: AbortSignal): Promise<Missed | { failed: number }> {
  const deadline = AbortSignal.timeout(RELEASE_MS);
  const signal = cancelled ? AbortSignal.any([cancelled, deadline]) : deadline;
  const post = async (path: string, body: unknown): Promise<Response | Missed> => {
    let res: Response;
    try {
      res = await fetch(`${base}${path}`, { method: "POST", body: JSON.stringify(body), signal });
    } catch (e: unknown) {
      if (connectionRefused(e)) return "refused";
      throw e;
    }
    if (res.ok) return res;
    const text = await res.text();
    if (res.status === 503 && /"restarting":true/.test(text)) return "restarting";
    throw new Error(`${path}: ${res.status} ${text}`);
  };
  const prepare = await post("/turn-end/prepare", admission);
  if (typeof prepare === "string") return prepare;
  const prepared: unknown = await prepare.json();
  signal.throwIfAborted();
  const res = await post("/turn-end", { ...admission, prepared });
  if (typeof res === "string") return res;
  const result: unknown = await res.json();
  return { failed: result && typeof result === "object" && "failed" in result && typeof result.failed === "number" ? result.failed : 0 };
}
