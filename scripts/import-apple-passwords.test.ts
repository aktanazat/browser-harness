import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = new URL("./import-apple-passwords.ts", import.meta.url).pathname;

test("an unrecognized export is rejected without deleting the supplied file", () => {
  const directory = mkdtempSync(join(tmpdir(), "password-import-"));
  try {
    const file = join(directory, "notes.csv");
    const contents = "Title,Note\nLunch,bring a fork\n";
    writeFileSync(file, contents);
    const result = Bun.spawnSync([process.execPath, script, file], { env: { ...process.env, HOME: directory }, stderr: "pipe" });
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("not an Apple Passwords export");
    expect(readFileSync(file, "utf8")).toBe(contents);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
