// Putting a tab on screen: its window shows the tab, the browser comes to
// the front, and afterwards the user gets back the tab and the app they had in
// front. In Safari, real input needs it for the length of one action because
// events land on whatever is on screen; `wait` with front needs it because
// some pages stall until they are visible; handoff needs it until the user
// has done what the tab waits on. scripts/input's front and activate need no
// Accessibility permission, so both the caller and the launchd daemon can
// run them; each passes its own way of reaching tabs. Harness Browser needs
// none of it: its pages draw and take input off screen (webkit/host), so
// only a handoff shows one (tools.ts).

import { AsyncLocalStorage } from "node:async_hooks";
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { HarnessError } from "./failures.ts";
import type { TabInfo } from "./tools.ts";

const execFileAsync = promisify(execFile);
const INPUT = join(import.meta.dir, "..", "scripts", "input");
// The browser the harness drives, its mode: Safari, through the Safari
// Harness extension, or Harness Browser, the agents' own browser, through
// its bridge (webkit/bridge.ts). Each mode has a daemon of its own on ports
// of its own (DAEMONS), and both run at once: until 11-29 one daemon drove
// the mode `browser mode` set for the whole Mac, and two agents switching
// it for one step each sent the other's calls to the wrong browser. A
// process drives the browser BROWSER_HARNESS_MODE names: each daemon's
// launchd job sets it, the CLI sets it from --browser (cli/choose.ts), and
// an agent may export it for its session. Without it, the default `browser
// mode` keeps in BROWSER_CHOICE. A scratch daemon on a test copy names its
// bundle in BROWSER_HARNESS_BUNDLE. The native helpers (scripts/*.swift)
// get the bundle from input's environment.
export const BROWSER_CHOICE = join(homedir(), ".local", "share", "browser-harness", "browser.json");
export const MODES = { safari: "com.apple.Safari", webkit: "at.aktan.browser-harness.webkit" } as const;
export type Mode = keyof typeof MODES;
// Each browser's daemon: its ports, launchd job and log. Safari's extension
// dials 37333 (extension/background.js), so Safari keeps the ports, job and
// log the harness always had.
export const DAEMONS: Record<Mode, { ws: number; http: number; label: string; log: string }> = {
  safari: { ws: 37333, http: 37334, label: "at.aktan.browser-harness.daemon", log: "daemon.log" },
  webkit: { ws: 37335, http: 37336, label: "at.aktan.browser-harness.daemon.webkit", log: "daemon-webkit.log" },
};

export function isFixturePort(port: number): boolean {
  return Number.isInteger(port) && port > 0 && port <= 65535 &&
    Object.values(DAEMONS).every(({ ws, http }) => port !== ws && port !== http);
}
export type Choice = { mode?: Mode };
export function isMode(name: unknown): name is Mode {
  return typeof name === "string" && Object.hasOwn(MODES, name);
}
export function readChoice(): Choice {
  return existsSync(BROWSER_CHOICE) ? JSON.parse(readFileSync(BROWSER_CHOICE, "utf8")) as Choice : {};
}
const chosen = readChoice();
const asked = process.env.BROWSER_HARNESS_MODE;
if (asked !== undefined && !isMode(asked)) throw new Error(`BROWSER_HARNESS_MODE is ${JSON.stringify(asked)}; it takes ${Object.keys(MODES).join(" or ")}`);
export const MODE: Mode = asked ?? (isMode(chosen.mode) ? chosen.mode : "webkit");
// The daemon's own ports: its mode's, unless a scratch daemon names others.
// Read on each use: a test loads a module afresh under another port.
export function wsPort(): number {
  return Number(process.env.BROWSER_HARNESS_WS ?? DAEMONS[MODE].ws);
}
export function httpPort(): number {
  return Number(process.env.BROWSER_HARNESS_HTTP_PORT ?? DAEMONS[MODE].http);
}
export const BROWSER = process.env.BROWSER_HARNESS_BUNDLE ?? MODES[MODE];
export const WEBKIT = BROWSER.startsWith(MODES.webkit);
// The browser as the user and agents know it: tool labels, phone cards, errors.
export const BROWSER_NAME = WEBKIT ? "Harness Browser" : "Safari";
// The extension origin Harness Browser's bridge (webkit/bridge.ts)
// presents; Safari's is its own safari-web-extension:// id.
export const WEBKIT_EXTENSION_ID = "harness-browser";
// Whether an extension socket from origin is the driven browser's: on 11-27
// Safari's extension took the link 0.2 s after the other browser went down,
// and kept that browser's bridge out when it came back.
export function drivenExtension(origin: string): boolean {
  return (origin === `safari-web-extension://${WEBKIT_EXTENSION_ID}`) === WEBKIT;
}
// Harness Browser's bridge, which starts the app and runs the extension for
// it: its launchd job, and what starts it again when it is not connected.
export const WEBKIT_BRIDGE = "at.aktan.browser-harness.webkit-bridge";
export const WEBKIT_RESTART = `start Harness Browser's bridge again with launchctl kickstart -k gui/$(id -u)/${WEBKIT_BRIDGE}, and read ~/Library/Logs/browser-harness/webkit-bridge.log if it still does not connect`;

// Whether the browser runs, by its bundle id (lsappinfo).
export async function browserRunning(): Promise<boolean> {
  const found = Bun.spawn(["lsappinfo", "find", `bundleid=${BROWSER}`], { stdout: "pipe", stderr: "ignore" });
  return (await new Response(found.stdout).text()).trim() !== "";
}

// Runs the helper and parses its one JSON line.
// Typed text goes on stdin, unchanged and without an added newline: cards
// use this path too, and process arguments expose their digits (09-30).
export async function input(args: string[], timeout = 10000, stdin?: string, completion?: () => Promise<boolean>): Promise<unknown> {
  try {
    const running = execFileAsync(INPUT, args, { timeout, env: { ...process.env, BROWSER_HARNESS_BUNDLE: BROWSER } });
    let handshake = false;
    let pipeError: Error | undefined;
    if (completion) {
      let pending = "";
      running.child.stdout?.on("data", (chunk: Buffer | string) => {
        if (handshake) return;
        pending += String(chunk);
        const newline = pending.indexOf("\n");
        if (newline < 0) return;
        let ready: unknown;
        try {
          ready = JSON.parse(pending.slice(0, newline));
        } catch {
          pipeError = new Error("native paste returned an invalid completion message");
          running.child.stdin?.end("uncertain\n");
          return;
        }
        if (!ready || typeof ready !== "object" || !("awaitingCompletion" in ready) || ready.awaitingCompletion !== true) {
          pipeError = new Error("native paste returned no completion request");
          running.child.stdin?.end("uncertain\n");
          return;
        }
        handshake = true;
        void completion().catch(() => false).then((complete) => {
          if (!running.child.stdin?.destroyed) running.child.stdin?.end(complete ? "complete\n" : "uncertain\n");
        });
      });
      // The child can exit on a native refusal before it reads our answer.
      // execFile's result, not this pipe, carries that failure.
      running.child.stdin?.on("error", (error: Error) => { pipeError = error; });
      running.child.stdin?.write(`${stdin ?? ""}\n`);
    } else {
      running.child.stdin?.end(stdin);
    }
    const { stdout } = await running;
    if (pipeError) throw pipeError;
    if (completion && !handshake) throw new Error("native paste did not confirm its completion handshake");
    return JSON.parse(stdout.trim().split("\n").at(-1) ?? "");
  } catch (e) {
    const error = e && typeof e === "object" ? e as { stderr?: string; code?: string | number; signal?: string; killed?: boolean; message?: string } : undefined;
    const stderr = error?.stderr?.trim();
    const reason = [error?.code === undefined ? undefined : typeof error.code === "number" ? `exit ${error.code}` : `code ${error.code}`, error?.signal ? `signal ${error.signal}` : undefined].filter(Boolean).join(", ");
    throw new Error(`input ${args[0]} failed: ${error?.killed ? `the helper did not answer within ${timeout / 1000} s and was stopped` : stderr || reason || (e instanceof Error ? e.message : String(e))}`);
  }
}

export type TabOps = { tabs(): Promise<TabInfo[]>; activate(tab: number): Promise<unknown> };

// Who hears of each time: the daemon's flight records (mission.ts) count it
// for the agent of the call. On 10-07 Safari came in front about 30 times
// in 30 minutes over his terminal, and no record said for whom. Real input
// raises Safari in its caller's process and through the daemon's activate,
// so the daemon hears each time once.
let heard: () => void = () => {};
export function onRaised(listener: () => void): void {
  heard = listener;
}

export async function raiseSafari(): Promise<void> {
  await input(["activate", BROWSER]).catch((e: unknown) => {
    throw new HarnessError("unavailable", e instanceof Error ? e.message : String(e), { effect: "none", next: "nothing was sent to the page; try again in a moment." });
  });
  heard();
}

// The bundle id of the app in front.
export async function frontApp(): Promise<string | undefined> {
  const r = await input(["front"]);
  return r && typeof r === "object" && "bundleId" in r && typeof r.bundleId === "string" ? r.bundleId : undefined;
}

// Whether Safari is in front as the user sees it: the frontmost app, or,
// while one with no Dock icon holds the front (a prompt, as SecurityAgent's
// for a keychain password is), the one whose window is topmost. An app he
// brought forward meanwhile is his, a prompt over it or not.
async function safariInFront(): Promise<boolean> {
  const r = await input(["front"]).catch(() => undefined);
  if (!r || typeof r !== "object") return false;
  return ("bundleId" in r && r.bundleId === BROWSER) || ("under" in r && r.under === BROWSER);
}

// A macOS notification from the harness. text goes in as an argument, so
// none of it is read as script.
export function notify(text: string): void {
  Bun.spawn(["osascript", "-e", "on run argv", "-e", 'display notification (item 1 of argv) with title "Safari Harness"', "-e", "end run", text], { stdout: "ignore", stderr: "ignore" });
}

// Shows the tab and returns what gives the user back what they had in
// front: the tab its window showed, their front window, and their app.
// Giving back is best effort: what the tab was shown for has happened, and
// an error would invite a retry that repeats it. A user who brought another
// app forward meanwhile keeps it: on 10-07 he went back to his terminal
// mid-reply, and giving back raised Safari again before his app. A prompt
// is no app he brought forward: on 11-11 SecurityAgent asked for a
// keychain password as real input raised Safari, nothing was given back,
// and once the prompt went Safari stayed in front over his terminal.
export async function show(tab: number, ops: TabOps, check?: () => void): Promise<() => Promise<void>> {
  const [bundleId, tabs] = await Promise.all([frontApp(), ops.tabs()]);
  const target = tabs.find((t) => t.id === tab);
  if (!target) throw new Error(`no tab ${tab}`);
  const back = [tabs.find((t) => t.windowId === target.windowId && t.active && t.id !== tab), tabs.find((t) => t.front && t.windowId !== target.windowId)];
  const giveBack = async () => {
    if (!(await safariInFront())) return;
    for (const t of back) if (t) await ops.activate(t.id).catch(() => {});
    if (bundleId && bundleId !== BROWSER) await input(["activate", bundleId]).catch(() => {});
  };
  check?.();
  try {
    await ops.activate(tab);
    await raiseSafari();
  } catch (e) {
    await giveBack();
    throw e;
  }
  return giveBack;
}

// Real input and wait with front put the tab on screen only once the user
// has let go of every key and button for a second (idle in
// scripts/input.swift), waiting 10 s at most: on 10-07 Safari came in front
// about 30 times in 30 minutes over the terminal he was typing in. Still
// busy after that, he keeps his screen and nothing is done. A handoff,
// which asks him to act, shows the tab at once.
const PAUSE_MS = 1000;
const PAUSE_MAX_MS = 10000;
let presentation = Promise.resolve();

// The tab a call holds in front, for the calls its act makes. A real_input
// click that check-live asked for inside its own hold on the tab waited
// for that hold to end, and the hold for the click (11-11, 12 minutes).
// Such a call acts at once, the tab being in front already; one for
// another tab fails, since showing that tab would take the screen from the
// hold. A call made after the hold ends waits its turn.
const holding = new AsyncLocalStorage<{ tab: number; over: boolean }>();

export async function inFront<T>(tab: number, ops: TabOps, act: () => Promise<T>, check?: () => void): Promise<T> {
  if (WEBKIT) return act();
  const held = holding.getStore();
  if (held && !held.over) {
    if (held.tab === tab) return act();
    throw new Error(`tab ${held.tab} is in front for this call, so tab ${tab} cannot come forward inside it`);
  }
  const previous = presentation;
  const done = Promise.withResolvers<void>();
  presentation = done.promise;
  await previous;
  try {
    const paused = await input(["idle", String(PAUSE_MS), String(PAUSE_MAX_MS)], PAUSE_MAX_MS + 5000);
    if (!(paused && typeof paused === "object" && "idle" in paused && paused.idle === true)) {
      throw new Error(`the user kept typing or clicking for ${PAUSE_MAX_MS / 1000} s, so the tab stayed behind his app and nothing was done; try again in a moment`);
    }
    const giveBack = await show(tab, ops, check);
    const hold = { tab, over: false };
    try {
      return await holding.run(hold, act);
    } finally {
      hold.over = true;
      await giveBack();
    }
  } finally {
    done.resolve();
  }
}
