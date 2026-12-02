// browser doctor: whether each part the harness needs works on this Mac,
// with the one step that fixes each that does not. It only looks: it
// changes no setting and starts no browser. It answers within FAST_MS, with
// the daemon's /health and one list of the browser's tabs through the daemon;
// with --deep it also times a round trip through a page, in one tab it
// opens hidden, in a window of its own, and closes. It runs in the calling
// process, because the Accessibility and Full Disk Access that the input
// helper and Messages need belong to the caller (caller.ts).

import { execFile, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statfsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { BROWSER_NAME, browserRunning, DAEMONS, input, MODE, WEBKIT, WEBKIT_RESTART } from "../daemon/front.ts";
import { openChatDb } from "../daemon/imessage.ts";
import { daemonHttp, deployingFor, rpc } from "../daemon/rpc.ts";
import { alertHealth, type AlertHealth } from "../daemon/phone.ts";
import { TELL_SHOWN } from "../daemon/tell-aktan.ts";
import type { TabInfo } from "../daemon/tools.ts";
import { BRIDGE_PAIR_REPAIR } from "../daemon/bridge-pairing.ts";
import { compatibleWebKitBridge } from "../daemon/codehash.ts";
import { daemonLoaded } from "./launchd.ts";

const execFileAsync = promisify(execFile);
const DATA = join(homedir(), ".local", "share", "browser-harness");
const HEADROOM = join(homedir(), "memory", "bin", "host-headroom");
// Where Safari keeps "Allow remote automation" (AllowRemoteAutomation), in
// a plist its WebDriver framework writes when the user turns it on.
const WEBDRIVER = join(homedir(), "Library", "WebDriver");
const LOW_DISK_BYTES = 2 * 1024 ** 3;
const HIGH_SWAP_MB = 2048;
// How the extension is turned off and on again: Safari's setting, or, for
// Harness Browser, its bridge, which starts the app.
const EXTENSIONS = WEBKIT
  ? WEBKIT_RESTART
  : "in Safari > Settings > Extensions, turn Safari Harness Bridge off and on (turning it on asks for the Mac's password or Touch ID)";
// The card forbids browser extension reload: since 10-19 a call that meets a
// stuck extension reloads it by itself (bridge.ts), yet on 11-11 an agent
// ran it 12 s after status told it to.
const RELOAD = `make the call again: a browser call that meets a stuck extension reloads it by itself. If that call fails too, ${WEBKIT ? WEBKIT_RESTART : "quit Safari and open it again (History > Reopen All Windows brings its windows back)"}`;
const TERMINAL = "turn on the terminal you run browser from";
// On 10-13 and 10-16 doctor took 30 s while the extension was stuck: its
// round trip waited out windows.open's limit, and host-headroom alone may
// take 30 s. Each probe has until FAST_MS, one still running then counts
// as not answering, and the round trip runs with --deep. /health has
// HEALTH_MS of it, and the tab list asked once it answers, the rest.
const FAST_MS = 3000;
const HEALTH_MS = 1500;

export type Status = "ok" | "warn" | "fail" | "off" | "skip";
export type Check = { name: string; status: Status; detail: string; fix?: string };
// What the doctor reads of the daemon's /health (main.ts): the extension
// as the bridge tells it (bridge.ts health), null from an older daemon
// while it is not connected.
export type Health = {
  pid?: number;
  code?: string;
  stopping?: string;
  bridgeCode?: string;
  bridgePairing?: "fixture" | "waiting" | "mismatch" | "paired";
  extension: { connected: boolean; code?: string; stuck: boolean; reloadIgnored?: boolean; timeouts: Record<string, number>; connectedAt?: number } | null;
};
// vault: the login vault as the daemon reaches it (vault.ts health); an
// older daemon sends none.
export type PasswordsStatus = { vault?: { ok: boolean; detail: string } };

// One fact each. The ones that can fail throw with the reason; the rest
// always answer.
export type Probes = {
  browserRunning: () => Promise<boolean>;
  health: () => Promise<Health | null>;
  launchd: () => Promise<boolean>;
  extensionKeys: () => Promise<{ deployed?: string; installed?: string }>;
  tabs: (opts: { all: true }) => Promise<number>;
  roundTrip: () => Promise<number>;
  accessibility: () => Promise<void>;
  messages: () => Promise<void>;
  passwords: () => Promise<PasswordsStatus>;
  safaridriverMcp: () => Promise<boolean>;
  remoteAutomation: () => Promise<boolean>;
  freeBytes: () => Promise<number>;
  swapMb: () => Promise<number | undefined>;
  alerts: () => AlertHealth;
  // seconds a deploy that restarts the daemon still expects to take
  deploying: () => number | undefined;
};

type Outcome<T> = { value: T } | { error: string };

// What probe answers, or why it did not: by the time by (performance.now),
// when there is one.
async function outcome<T>(probe: () => Promise<T>, by = Infinity): Promise<Outcome<T>> {
  const { promise: late, resolve } = Promise.withResolvers<Outcome<T>>();
  const timer = by === Infinity ? undefined : setTimeout(() => resolve({ error: `no answer within ${FAST_MS / 1000} s` }), Math.max(0, by - performance.now()));
  try {
    return await Promise.race([probe().then((value) => ({ value })), late]);
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  } finally {
    clearTimeout(timer);
  }
}

// A one-line record scripts/dev-install.sh keeps, or undefined without one.
function record(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
}

const LIVE: Probes = {
  browserRunning,
  health: async () => {
    try {
      const res = await fetch(`${daemonHttp()}/health`, { signal: AbortSignal.timeout(HEALTH_MS) });
      // the daemon's own answer (main.ts)
      const health = (await res.json()) as Health;
      return health;
    } catch {
      return null;
    }
  },
  launchd: async () => daemonLoaded(MODE),
  extensionKeys: async () => ({ deployed: record(join(DATA, "current", ".extension")), installed: record(join(DATA, "installed-extension")) }),
  tabs: async (opts) => {
    const listed = (await rpc("tabs", opts)) as { tabs: unknown[] };
    return listed.tabs.length;
  },
  // Through the page's own script and back: the doctor's /space page runs
  // the content script, as every http page does.
  roundTrip: async () => {
    const started = performance.now();
    // open answers with the tab it made (tools.ts)
    const tab = (await rpc("open", { url: `${daemonHttp()}/space?name=safari%20doctor`, background: true, group: "browser doctor" })) as TabInfo;
    try {
      await rpc("info", { tab: tab.id });
    } finally {
      await rpc("close", { tab: tab.id });
    }
    return Math.round(performance.now() - started);
  },
  // The helper checks its permission before anything else, and reads only
  // where Safari's page area is.
  accessibility: async () => {
    await input(["webarea"], FAST_MS);
  },
  messages: async () => {
    const db = openChatDb();
    try {
      db.query("SELECT count(*) FROM sqlite_master").get();
    } finally {
      db.close();
    }
  },
  passwords: async () => (await rpc("passwords", { do: "status" })) as PasswordsStatus,
  safaridriverMcp: async () => {
    const help = Bun.spawn(["/usr/bin/safaridriver", "--help"], { stdout: "pipe", stderr: "pipe", timeout: FAST_MS });
    const said = await Promise.all([new Response(help.stdout).text(), new Response(help.stderr).text()]);
    return said.join("").includes("--mcp");
  },
  remoteAutomation: async () => {
    const plists = existsSync(WEBDRIVER) ? readdirSync(WEBDRIVER).filter((f) => f.endsWith(".plist")) : [];
    return plists.some((f) => ["true", "1"].includes(spawnSync("plutil", ["-extract", "AllowRemoteAutomation", "raw", "-o", "-", join(WEBDRIVER, f)], { encoding: "utf8" }).stdout.trim()));
  },
  freeBytes: async () => {
    const fs = statfsSync(existsSync(DATA) ? DATA : homedir());
    return fs.bavail * fs.bsize;
  },
  swapMb: async () => {
    if (!existsSync(HEADROOM)) return undefined;
    const { stdout } = await execFileAsync(HEADROOM, ["--json"], { timeout: FAST_MS });
    const reading: unknown = JSON.parse(stdout);
    if (reading && typeof reading === "object" && "host" in reading && reading.host && typeof reading.host === "object" && "swap_used_mb" in reading.host && typeof reading.host.swap_used_mb === "number") return reading.host.swap_used_mb;
    throw new Error("its answer has no host.swap_used_mb");
  },
  alerts: alertHealth,
  deploying: deployingFor,
};

function daemonCheck(health: Health | null, loaded: boolean, deploying: number | undefined): Check {
  if (health === null && deploying !== undefined) return { name: "daemon", status: "warn", detail: "restarting for a deploy", fix: `run browser doctor again in ${deploying} s` };
  if (health === null) {
    const fix = loaded ? `launchd starts it, but it keeps stopping: read ~/Library/Logs/browser-harness/${DAEMONS[MODE].log}` : "browser daemon install";
    return { name: "daemon", status: "fail", detail: `not answering at ${daemonHttp()}`, fix };
  }
  if (health.stopping) return { name: "daemon", status: "warn", detail: `restarting (${health.stopping})`, fix: "run browser doctor again in a minute" };
  return { name: "daemon", status: "ok", detail: `answering, pid ${health.pid}` };
}

// handoff, ask, and watch routines reach the user's phone through it; on
// 10-23 it was missing and nothing said so (HD-5).
function alertsCheck(a: AlertHealth): Check {
  const name = "phone alerts";
  if (!a.on) return { name, status: "fail", detail: `${a.why}, so handoff, ask, and watch routines cannot reach the user's phone`, fix: `put back ${TELL_SHOWN}: it reads text on stdin, takes a picture's path as its one argument, exits 0 once sent, and exits 2 before sending on bad usage or configuration` };
  if (a.lastFailed !== undefined && a.lastAt !== undefined) return {
    name, status: "warn", detail: `the last alert, at ${new Date(a.lastAt).toLocaleString("sv").slice(5, 16)}, ${a.lastUnconfirmed ? "was unconfirmed" : "failed"}: ${a.lastFailed}`,
    fix: a.lastUnconfirmed ? "check the phone before repeating the alert" : "check the alert helper's configuration and System Settings > Privacy & Security > Automation: the launchd browser runner must be allowed to control Messages; terminal access alone does not grant it",
  };
  if (a.launchdAt === undefined) return { name, status: "warn", detail: `${TELL_SHOWN} is there to run; delivery from launchd has not been confirmed`, fix: "System Settings > Privacy & Security > Automation: check that the launchd browser runner may control Messages; this read-only check cannot grant or verify that permission by sending" };
  return { name, status: "ok", detail: `${TELL_SHOWN} confirmed delivery from launchd at ${new Date(a.launchdAt).toLocaleString("sv").slice(5, 16)}` };
}

function launchdCheck(loaded: boolean, answering: boolean): Check {
  if (loaded) return { name: "launchd", status: "ok", detail: "the daemon's job is loaded, so it runs from login on" };
  if (answering) return { name: "launchd", status: "warn", detail: "no job: this daemon stops when the terminal that started it closes", fix: "browser daemon install" };
  return { name: "launchd", status: "fail", detail: "the daemon's job is not loaded", fix: "browser daemon install" };
}

// Stuck: a kind of request the extension has left unanswered twice in a
// row, which then fails at once until it answers again (bridge.ts). Its
// reload ignored, the browser itself holds the calls, and only restarting
// it, or Safari's Settings toggle, clears it.
function extensionCheck(extension: Health["extension"]): Check {
  const name = "extension";
  if (!extension?.connected) return {
    name,
    status: "fail",
    detail: `${WEBKIT ? "Harness Browser's bridge" : "Safari Harness Bridge"} is not connected`,
    fix: WEBKIT ? EXTENSIONS : "Check that Safari Harness Bridge is enabled in Safari > Settings > Extensions. If it is already enabled, quit Safari and reopen it.",
  };
  if (extension.stuck) {
    const unanswered = Object.entries(extension.timeouts).map(([op, n]) => `${op} ${n}`).join(", ");
    if (extension.reloadIgnored) return { name, status: "fail", detail: `connected, but ${BROWSER_NAME} answers none of its calls and ignored its reload: requests it left unanswered in a row: ${unanswered}`, fix: `quit ${BROWSER_NAME} and open it again, or ${EXTENSIONS}` };
    return { name, status: "fail", detail: `connected, but stuck: requests it left unanswered in a row: ${unanswered}`, fix: `${RELOAD}; if it stays stuck, ${EXTENSIONS}` };
  }
  const since = extension.connectedAt;
  return { name, status: "ok", detail: `connected${since ? ` since ${new Date(since).toLocaleString("sv").slice(5, 16)}` : ""}` };
}

function versionCheck(keys: { deployed?: string; installed?: string }): Check {
  const name = "extension version";
  if (keys.deployed === undefined) return { name, status: "skip", detail: "the deployed release does not record its extension" };
  const fix = "run scripts/dev-install.sh in the checkout; it installs the app when the extension changed";
  if (keys.installed === undefined) return { name, status: "fail", detail: "no install of the extension is recorded", fix };
  if (keys.installed !== keys.deployed) return { name, status: "fail", detail: `${BROWSER_NAME} has the extension of another release`, fix };
  return { name, status: "ok", detail: `${BROWSER_NAME} has the deployed release's extension` };
}

function webkitVersion(health: Health | null): Check {
  const name = "extension version";
  if (!health?.extension?.connected || health.bridgeCode === undefined) return { name, status: "skip", detail: "needs the daemon and its bridge version" };
  if (!compatibleWebKitBridge(health.extension.code)) return {
    name, status: "fail", detail: "Harness Browser's bridge is from another release; handoff and Safari cookie sync are unavailable",
    fix: "once its tabs are closed, run scripts/dev-install.sh again",
  };
  if (health.extension.code !== health.bridgeCode) return {
    name, status: "warn", detail: "Harness Browser's bridge works but has not been updated",
    fix: "once its tabs are closed, run scripts/dev-install.sh again",
  };
  return { name, status: "ok", detail: "Harness Browser has the deployed release's bridge" };
}

function accessibilityCheck(got: Outcome<void>): Check {
  const name = "accessibility";
  // The helper finds no Safari window, or no page in its front one (a window
  // Safari just opened shows its start page), only after its permission
  // check passed.
  if ("value" in got || /Safari is not running|Safari has no open window|no web page is showing/.test(got.error)) {
    return { name, status: "ok", detail: "real clicks and keys (real_input) may use the mouse and keyboard" };
  }
  if (got.error.includes("Accessibility permission")) {
    return { name, status: "fail", detail: `${WEBKIT ? "this app may not send input to Harness Browser" : "the app running Safari may not use the mouse and keyboard"}`, fix: `System Settings > Privacy & Security > Accessibility: ${TERMINAL}` };
  }
  return { name, status: "fail", detail: got.error, fix: "rebuild the helpers: bun run helpers, in ~/.local/share/browser-harness/current" };
}

// Logins, fills, codes, changes, and setup codes need it; a change refuses
// to start without it.
function vaultCheck(got: Outcome<PasswordsStatus> | undefined): Check {
  const name = "login vault";
  if (got === undefined) return { name, status: "skip", detail: "needs the daemon" };
  if ("error" in got) return { name, status: "warn", detail: got.error };
  const { vault } = got.value;
  if (vault === undefined) return { name, status: "skip", detail: "the running daemon does not report it" };
  if (vault.ok) return { name, status: "ok", detail: vault.detail };
  return { name, status: "fail", detail: `${vault.detail}; passwords fill, code, and change fail until it opens`, fix: "the daemon's PATH (its launchd plist) must reach mem-secret, and mem-secret doctor must find this Mac's age key" };
}

function swapCheck(got: Outcome<number | undefined>): Check {
  if ("error" in got) return { name: "swap", status: "skip", detail: `host-headroom failed: ${got.error}` };
  if (got.value === undefined) return { name: "swap", status: "skip", detail: "host-headroom is not on this Mac" };
  if (got.value >= HIGH_SWAP_MB) return { name: "swap", status: "warn", detail: `${(got.value / 1024).toFixed(1)} GB of swap in use: ${BROWSER_NAME} and its pages run slower`, fix: "quit apps you are not using" };
  return { name: "swap", status: "ok", detail: `${Math.round(got.value)} MB of swap in use` };
}

function laneCheck(safari: [Outcome<boolean>, boolean] | undefined): Check {
  const name = "safaridriver";
  if (!safari) return { name, status: "skip", detail: "Apple's safaridriver lane drives Safari only" };
  const [mcp, remote] = safari;
  if ("error" in mcp) return { name, status: "skip", detail: `safaridriver --help failed: ${mcp.error}` };
  if (!mcp.value) return { name, status: "off", detail: "this Mac's safaridriver has no --mcp, so Apple's own automation lane is not available" };
  if (!remote) {
    return {
      name,
      status: "off",
      detail: "Allow remote automation is off, so Apple's safaridriver --mcp lane is not available",
      fix: "Safari > Settings > Developer > Allow remote automation and external agents (the Developer tab shows once Settings > Advanced > Show features for web developers is on)",
    };
  }
  return { name, status: "ok", detail: "Apple's safaridriver --mcp may drive Safari for public pages (browser guide reference, \"Two lanes\")" };
}

export async function doctor(probe: Probes = LIVE, { deep = false }: { deep?: boolean } = {}): Promise<Check[]> {
  const by = performance.now() + FAST_MS;
  const facts = Promise.all([
    probe.launchd(),
    probe.extensionKeys(),
    WEBKIT ? undefined : outcome(probe.accessibility, by),
    outcome(probe.messages, by),
    WEBKIT ? undefined : Promise.all([outcome(probe.safaridriverMcp, by), probe.remoteAutomation()]),
    probe.freeBytes(),
    outcome(probe.swapMb, by),
  ]);
  const [running, health] = await Promise.all([probe.browserRunning(), probe.health()]);
  const up = health !== null && !health.stopping;
  const mismatched = up && (health.bridgePairing === "mismatch" || (health.bridgePairing === undefined && health.code !== undefined));
  const extension = up ? health.extension : null;
  const connected = running && !mismatched && extension?.connected === true;
  // Nothing that asks the daemon runs while it is down (a call waits 15 s
  // for it), no tab opens while the browser is not running (opening one would
  // start it), and no tab list is asked of an extension that is stuck: the
  // daemon would answer it at once that it is.
  const listed = async () => {
    const started = performance.now();
    return { tabs: await probe.tabs({ all: true }), ms: Math.round(performance.now() - started) };
  };
  const [[loaded, keys, access, messages, safari, free, swap], tabs, passwords, trip] = await Promise.all([
    facts,
    connected && !extension?.stuck ? outcome(listed, by) : undefined,
    up ? outcome(probe.passwords, by) : undefined,
    deep && connected ? outcome(probe.roundTrip) : undefined,
  ]);
  const missing = !up ? "needs the daemon" : !running ? `needs ${BROWSER_NAME} running` : !connected ? "needs the extension" : "the extension is stuck";
  return [
    running
      ? { name: "browser", status: "ok", detail: `${BROWSER_NAME} running (mode ${MODE}; browser mode switches it)` }
      : { name: "browser", status: "warn", detail: `${BROWSER_NAME} is not running, so the checks that need it did not run`, fix: `${WEBKIT ? WEBKIT_RESTART : "open Safari"}, then run browser doctor again` },
    daemonCheck(health, loaded, probe.deploying()),
    launchdCheck(loaded, health !== null),
    mismatched ? { name: "extension", status: "fail", detail: BRIDGE_PAIR_REPAIR, fix: "run scripts/dev-install.sh from the Browser Harness checkout" }
      : !up || !running ? { name: "extension", status: "skip", detail: missing } : extensionCheck(extension),
    tabs === undefined
      ? { name: "tabs", status: "skip", detail: missing }
      : "error" in tabs
        ? { name: "tabs", status: "fail", detail: tabs.error, fix: `${RELOAD}; if its tabs still do not list, ${EXTENSIONS}` }
        : { name: "tabs", status: "ok", detail: `${BROWSER_NAME} listed its ${tabs.value.tabs} tabs in ${tabs.value.ms} ms` },
    mismatched ? { name: "extension version", status: "skip", detail: "needs a paired bridge" } : WEBKIT ? webkitVersion(health) : versionCheck(keys),
    !deep
      ? { name: "round trip", status: "skip", detail: "browser doctor --deep opens a hidden tab and times a round trip through its page" }
      : trip === undefined
        ? { name: "round trip", status: "skip", detail: missing }
        : "error" in trip
          ? { name: "round trip", status: "fail", detail: trip.error, fix: `${RELOAD}; if the round trip still fails, ${EXTENSIONS}` }
          : { name: "round trip", status: "ok", detail: `a hidden tab opened, answered, and closed in ${trip.value} ms` },
    access === undefined
      ? { name: "accessibility", status: "skip", detail: "Harness Browser sends input without macOS Accessibility permission" }
      : accessibilityCheck(access),
    "error" in messages
      ? { name: "messages", status: "fail", detail: "cannot read the Messages database, so codes sent by text are not found", fix: `System Settings > Privacy & Security > Full Disk Access: ${TERMINAL}` }
      : { name: "messages", status: "ok", detail: "the Messages database is readable, so codes sent by text are found" },
    vaultCheck(passwords),
    alertsCheck(probe.alerts()),
    free < LOW_DISK_BYTES
      ? { name: "disk", status: "fail", detail: `${(free / 1024 ** 3).toFixed(1)} GB free`, fix: "free up space: downloads, saved PDFs, and deploys need it" }
      : { name: "disk", status: "ok", detail: `${(free / 1024 ** 3).toFixed(1)} GB free` },
    swapCheck(swap),
    laneCheck(safari),
  ];
}

// Plain text: one check a line, and under each problem the step for it.
export function report(checks: Check[]): string {
  const width = Math.max(...checks.map((c) => c.name.length));
  const lines = checks.flatMap((c) => {
    const line = `${c.status.padEnd(4)}  ${c.name.padEnd(width)}  ${c.detail}`;
    return c.fix ? [line, `${" ".repeat(width + 8)}${c.status === "off" ? "to turn on" : "fix"}: ${c.fix}`] : [line];
  });
  const failed = checks.filter((c) => c.status === "fail").length;
  const warned = checks.filter((c) => c.status === "warn").length;
  lines.push("", failed ? `${failed} of ${checks.length} checks failed` : warned ? `no check failed; ${warned} to look at` : "no check failed");
  return lines.join("\n");
}
