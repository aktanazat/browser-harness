import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { noteLoad, openLoads, readLoads } from "./loads.ts";

const scratch: string[] = [];
afterEach(() => { for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function file(): string {
  const dir = mkdtempSync("/private/var/tmp/loads-retention-");
  scratch.push(dir);
  return join(dir, "loads.jsonl");
}

test("load recording trims on open and amortizes rewrites across TRIM_EVERY appends past ten thousand", () => {
  const path = file();
  const now = Date.now();
  writeFileSync(path, Array.from({ length: 10001 }, (_, i) => JSON.stringify({ from: now + i, to: now + i, urls: [`https://site${i}.example/`] })).join("\n") + "\n");
  openLoads(path);
  expect(readLoads(path, 0)).toHaveLength(10000);
  noteLoad({ from: now + 10001, to: now + 10001, urls: ["https://new0.example/"] });
  expect(readLoads(path, 0)).toHaveLength(10001);
  for (let i = 1; i < 500; i++) noteLoad({ from: now + 10001 + i, to: now + 10001 + i, urls: [`https://new${i}.example/`] });
  const kept = readLoads(path, 0);
  expect(kept).toHaveLength(10000);
  expect(kept[0]?.urls).toEqual(["https://site501.example/"]);
  expect(kept.at(-1)?.urls).toEqual(["https://new499.example/"]);
});

test("rewriting load history preserves older attribution and leaves another writer's staging path alone", () => {
  const path = file();
  const now = Date.now();
  writeFileSync(`${path}.new`, "another writer");
  writeFileSync(path, JSON.stringify({ from: 1, to: 1, urls: ["https://old.example/"] }) + "\n");
  openLoads(path);
  noteLoad({ from: now, to: now, urls: ["https://fresh.example/"] });
  expect(readLoads(path, 0)).toEqual([{ from: 1, to: 1, urls: ["https://old.example/"] }, { from: now, to: now, urls: ["https://fresh.example/"] }]);
  expect(readFileSync(`${path}.new`, "utf8")).toBe("another writer");
  expect(statSync(path).mode & 0o777).toBe(0o600);
});

test("recreating a removed load journal keeps new page addresses private", () => {
  const path = file();
  openLoads(path);
  rmSync(path);
  noteLoad({ from: 1, to: 1, urls: ["https://fresh.example/"] });
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(readLoads(path, 0)).toEqual([{ from: 1, to: 1, urls: ["https://fresh.example/"] }]);
});
