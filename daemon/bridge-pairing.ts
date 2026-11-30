import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Mode } from "./browser-modes.ts";

export const BRIDGE_PAIR_FILE = "bridge-pairing";
export const BRIDGE_PAIR_PATH = join(homedir(), ".local/share/browser-harness", BRIDGE_PAIR_FILE);
export const BRIDGE_PAIR_CLOSE = 4004;
export const BRIDGE_PAIR_REPAIR = "the browser bridge and daemon are not paired; redeploy Browser Harness";
export const BRIDGE_PAIR_TIMEOUT = 4005;
export const BRIDGE_PAIR_WAIT_MS = 10_000;

const KEY_BYTES = 32;
const HEX_32 = /^[0-9a-f]{64}$/;

export function readBridgeKey(path = BRIDGE_PAIR_PATH): Buffer | undefined {
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o600 || stat.size !== KEY_BYTES) return;
      const key = readFileSync(fd);
      return key.length === KEY_BYTES ? key : undefined;
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

export function pairNonce(): string {
  return randomBytes(KEY_BYTES).toString("hex");
}

export function isPairNonce(value: unknown): value is string {
  return typeof value === "string" && HEX_32.test(value);
}

export function pairingProof(key: Buffer, role: "daemon" | "browser", mode: Mode, client: string, server: string): string {
  return createHmac("sha256", key).update(`browser-harness/pair-v1:${role}:${mode}:${client}:${server}`).digest("hex");
}

export function pairMatches(received: unknown, expected: string): boolean {
  return isPairNonce(received) && timingSafeEqual(Buffer.from(received, "hex"), Buffer.from(expected, "hex"));
}

if (import.meta.main) {
  const [action, path, installed] = process.argv.slice(2);
  if (!path) process.exit(2);
  if (action === "provision") {
    try {
      writeFileSync(path, randomBytes(KEY_BYTES), { flag: "wx", mode: 0o600 });
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "EEXIST") throw error;
    }
  }
  const key = readBridgeKey(path);
  if (!key) {
    console.error("The bridge pairing file is missing, malformed, or not private. No release changed.");
    process.exit(1);
  }
  if (action === "fingerprint") console.log(createHash("sha256").update(key).digest("hex").slice(0, 16));
  else if (action === "verify") {
    const copy = installed ? readBridgeKey(installed) : undefined;
    if (!copy || !timingSafeEqual(key, copy)) {
      console.error("The Safari bundle and daemon do not share the private bridge pairing file. No release changed.");
      process.exit(1);
    }
  } else if (action !== "provision") process.exit(2);
}
