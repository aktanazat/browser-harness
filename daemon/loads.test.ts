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

// Until 12-09 only the newest 10,000 loads were kept, so older agent visits read as the user's.
test("load recording keeps every load, past ten thousand", () => {
  const path = file();
  const now = Date.now();
  writeFileSync(path, Array.from({ length: 10001 }, (_, i) => JSON.stringify({ from: now + i, to: now + i, urls: [`https://site${i}.example/`] })).join("\n") + "\n");
  openLoads(path);
  for (let i = 0; i < 500; i++) noteLoad({ from: now + 10001 + i, to: now + 10001 + i, urls: [`https://new${i}.example/`] });
  const kept = readLoads(path, 0);
  expect(kept).toHaveLength(10501);
  expect(kept[0]?.urls).toEqual(["https://site0.example/"]);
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
  rmSync(path, { force: true });
  noteLoad({ from: 1, to: 1, urls: ["https://fresh.example/"] });
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(readLoads(path, 0)).toEqual([{ from: 1, to: 1, urls: ["https://fresh.example/"] }]);
});
