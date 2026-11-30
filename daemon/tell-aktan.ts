// Pass the alert to tell-aktan. Replies do not return to the browser agent.

import { execFile } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const TELL = join(homedir(), ".local", "bin", "tell-aktan");
export const TELL_SHOWN = "~/.local/bin/tell-aktan";
// Bound an alert process that never returns a delivery result.
const SEND_MS = 60_000;

// Why no alert can go, when the command is not there to run. On 10-23 it
// was gone after the Mac moved, and handoff, ask, and passwords still told
// agents his phone was alerted (HD-5, SONA-03).
export function alertsOff(): string | undefined {
  try {
    accessSync(TELL, constants.X_OK);
    return undefined;
  } catch (e) {
    return `the phone alert is off: ${TELL_SHOWN} ${e instanceof Error && "code" in e && e.code === "ENOENT" ? "is missing" : "is not executable"}`;
  }
}

export class AlertNotSent extends Error {}

export async function sendAlert(line: string, picture?: string): Promise<void> {
  const off = alertsOff();
  if (off !== undefined) throw new AlertNotSent(off);
  const run = execFileAsync(TELL, picture === undefined ? [] : [picture], { timeout: SEND_MS });
  run.child.stdin?.end(`${line}\n`);
  try {
    await run;
  } catch (e) {
    const details = e && typeof e === "object" ? e as { stderr?: unknown; code?: unknown } : undefined;
    const message = `the phone alert failed: ${String(details?.stderr ?? "").trim() || (e instanceof Error ? e.message : String(e))}`;
    if (details?.code === "ENOENT" || details?.code === "EACCES" || details?.code === "ENOEXEC") throw new AlertNotSent(message);
    throw new Error(message);
  }
}
