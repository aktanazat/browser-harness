// The daemon's code as one hash: everything the daemon runs or reads from
// its own directory. The daemon reports the hash it started with in
// /health, and scripts/dev-install.sh restarts it only when a release's
// differs.
//
//   bun daemon/codehash.ts [--webkit] [DIR]     prints the component hash

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const PARTS: Record<string, (file: string) => boolean> = {
  daemon: (f) => !/\.(?:test|safari|fixture)\.ts$/.test(f) && f !== "challenge-corpus.json" && f !== "fake-safari.ts",
  docs: () => true,
  scripts: (f) => f.endsWith(".swift"),
};

const BRIDGE_PARTS: typeof PARTS = {
  webkit: (f) => f.startsWith("host/") || f === "build-app.sh" || (!f.includes("/") && f.endsWith(".ts") && !f.endsWith(".test.ts")),
  extension: (f) => !f.endsWith(".test.ts"),
  daemon: (f) => f === "bridge-pairing.ts" || f === "browser-modes.ts" || f === "codehash.ts" || f === "failures.ts" || f === "flock.ts" || f === "front.ts" || f === "png.ts" || f === "safari-cookies.ts",
};

function hashParts(root: string, parts: typeof PARTS): string {
  // Bun's hasher, not node:crypto's: every MCP server imports this file,
  // and node:crypto with node:net (host.ts) held 1 MB of each one that
  // made no call (10-21).
  const hash = new Bun.CryptoHasher("sha256");
  for (const file of ["package.json", "bun.lock"]) {
    const path = join(root, file);
    if (existsSync(path)) hash.update(`${file}\0`).update(readFileSync(path)).update("\0");
  }
  for (const [part, wanted] of Object.entries(parts)) {
    const dir = join(root, part);
    if (!existsSync(dir)) continue;
    const files = readdirSync(dir, { recursive: true })
      .map(String)
      .filter((f) => wanted(f) && !f.split("/").some((seg) => seg.startsWith(".")) && statSync(join(dir, f)).isFile())
      .sort();
    for (const f of files) hash.update(`${part}/${f}\0`).update(readFileSync(join(dir, f))).update("\0");
  }
  return hash.digest("hex").slice(0, 16);
}

export function codeHash(root = join(import.meta.dir, "..")): string {
  return hashParts(root, PARTS);
}

const WEBKIT_PROTOCOL = "1";

export function compatibleWebKitBridge(code?: string): boolean {
  return code?.startsWith(`${WEBKIT_PROTOCOL}:`) === true;
}

export function bridgeHash(root = join(import.meta.dir, "..")): string {
  return `${WEBKIT_PROTOCOL}:${hashParts(root, BRIDGE_PARTS)}`;
}

if (import.meta.main) {
  const flag = process.argv[2];
  console.log(flag === "--webkit" ? bridgeHash(process.argv[3]) : codeHash(flag));
}
