// A print sheet a frame of a page raised stays on its agent window once the
// harness has closed that tab (lookForSheet in spaces.ts). The daemon has
// no Accessibility permission to cancel it; the terminal an agent runs in
// does, so the agent's caller cancels it, after a close (call.ts) and as
// its turn ends (omp/index.ts). Only a print sheet on the one Safari
// window of the agent window's size goes (scripts/spaces cancelPrint): any
// other sheet stays, and so does a window whose size another shares. A
// look the helper could not make (no permission, Safari not running) is
// left for the next caller.
import { spawn } from "node:child_process";
import { join } from "node:path";
import { quietly, rpc } from "./rpc.ts";

export type Answer = Record<string, unknown> & { ok: boolean; error?: string };
export type Helper = (op: string, args?: Record<string, unknown>) => Promise<Answer>;
type Daemon = (op: string, args?: Record<string, unknown>) => Promise<unknown>;
type Look = { id: string; width: number; height: number; look: number };

const HELPER = join(import.meta.dir, "..", "scripts", "spaces");

// scripts/spaces serve: answers come back one per line, in request order.
function startHelper(): { helper: Helper; stop: () => void } {
  const child = spawn(HELPER, ["serve"], { stdio: ["pipe", "pipe", "ignore"] });
  const waiting: ((a: Answer) => void)[] = [];
  let failed: string | undefined;
  const fail = (why: string) => {
    failed ??= why;
    for (const resolve of waiting.splice(0)) resolve({ ok: false, error: failed });
  };
  child.on("error", (e) => fail("code" in e && e.code === "ENOENT" ? "the sheet helper is not built (bun run helpers)" : e.message));
  child.on("exit", (code) => fail(`the sheet helper exited with ${code}`));
  child.stdin.on("error", (e) => fail(e.message));
  // one line per answer, split here: node:readline cost 1 ms of every
  // process start that imports this file (11-23)
  let rest = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    const lines = (rest + chunk).split("\n");
    rest = lines.pop() ?? "";
    for (const line of lines) waiting.shift()?.(JSON.parse(line) as Answer);
  });
  const helper: Helper = (op, args = {}) => {
    if (failed) return Promise.resolve({ ok: false, error: failed });
    const { promise, resolve } = Promise.withResolvers<Answer>();
    waiting.push(resolve);
    child.stdin.write(`${JSON.stringify({ ...args, op })}\n`);
    return promise;
  };
  return { helper, stop: () => child.stdin.end() };
}

export async function cancelSheets(daemon: Daemon, start: () => { helper: Helper; stop: () => void }): Promise<void> {
  const { windows } = (await daemon("sheets")) as { windows: Look[] };
  if (windows.length === 0) return;
  const { helper, stop } = start();
  try {
    for (const w of windows) {
      const a = await helper("cancelPrint", { width: w.width, height: w.height });
      if (a.ok) await daemon("looked", { id: w.id, look: w.look, cancelled: a.cancelled === true });
    }
  } finally {
    stop();
  }
}

// Another Mac's Safari is that Mac's to look at. The daemon's answers here
// leave the agent's news (continuity.ts) to its own next call.
export function cancelLeftSheets(): Promise<void> {
  if (process.env.BROWSER_HARNESS_REMOTE) return Promise.resolve();
  return cancelSheets((op, args) => quietly(() => rpc("space", { ...args, op })), startHelper);
}

// A client certificate prompt ("The website … requires a client
// certificate") holds all of Safari: on 11-16 one from an agent's tab on
// www.press.bmwgroup.com left tabs.open unanswered, the extension's reload
// never connected again, and every agent's call failed for ten minutes,
// until the prompt was cancelled and the extension connected at once. No
// agent's page may present his certificate, so a caller whose call met a
// stuck or missing extension cancels such a prompt on the agents' windows
// (call.ts); one on a window of his stays his to answer.
export async function cancelCertificatePrompts(): Promise<string[]> {
  if (process.env.BROWSER_HARNESS_REMOTE) return [];
  const { windows } = (await quietly(() => rpc("space", { op: "windows" }))) as { windows: { width: number; height: number }[] };
  if (windows.length === 0) return [];
  const { helper, stop } = startHelper();
  try {
    const a = await helper("cancelCertificate", { windows });
    return a.ok && Array.isArray(a.cancelled) ? a.cancelled.map(String) : [];
  } finally {
    stop();
  }
}
