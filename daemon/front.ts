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

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isMode, MODES, type Mode } from "./browser-modes.ts";
import { HarnessError } from "./failures.ts";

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
export function readChoice(): Choice {
  return existsSync(BROWSER_CHOICE) ? JSON.parse(readFileSync(BROWSER_CHOICE, "utf8")) as Choice : {};
}
const chosen = readChoice();
const asked = process.env.BROWSER_HARNESS_MODE;
if (asked !== undefined && !isMode(asked)) throw new Error(`BROWSER_HARNESS_MODE is ${JSON.stringify(asked)}; it takes ${Object.keys(MODES).join(" or ")}`);
export const MODE: Mode = isMode(asked) ? asked : isMode(chosen.mode) ? chosen.mode : "webkit";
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

let heard: () => void = () => {};
export function onRaised(listener: () => void): void {
  heard = listener;
}

export async function activateApp(bundleId: string): Promise<void> {
  const proc = Bun.spawn(["osascript", "-e", "on run argv", "-e", "tell application id (item 1 of argv) to activate", "-e", "end run", bundleId], { stdout: "ignore", stderr: "pipe" });
  const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(stderr.trim() || `could not activate ${bundleId}`);
}

export async function raiseSafari(): Promise<void> {
  await activateApp(BROWSER).catch((e: unknown) => {
    throw new HarnessError("unavailable", e instanceof Error ? e.message : String(e), { effect: "none", next: "nothing was sent to the page; try again in a moment." });
  });
  heard();
}

// A macOS notification from the harness. text goes in as an argument, so
// none of it is read as script.
export function notify(text: string): void {
  Bun.spawn(["osascript", "-e", "on run argv", "-e", 'display notification (item 1 of argv) with title "Safari Harness"', "-e", "end run", text], { stdout: "ignore", stderr: "ignore" });
}
