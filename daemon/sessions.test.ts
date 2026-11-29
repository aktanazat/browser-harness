import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const SESSIONS = new URL("./sessions.ts", import.meta.url).pathname;

test("a saved mint authoring session is neither listed nor loadable, and other sessions still are", async () => {
  const home = mkdtempSync("/private/var/tmp/bh-sessions-");
  try {
    const dir = join(home, ".local/share/browser-harness/sessions");
    mkdirSync(dir, { recursive: true });
    const base = { task: "search mail", created: "2026-10-26T00:00:00Z", updated: "2026-10-26T00:00:00Z", status: "stopped", host: "local", model: "m", baseUrl: "omp://subscription", messages: [] };
    writeFileSync(join(dir, "aaaaaaaa.json"), JSON.stringify({ ...base, id: "aaaaaaaa", mint: { pendingAction: true } }));
    writeFileSync(join(dir, "bbbbbbbb.json"), JSON.stringify({ ...base, id: "bbbbbbbb" }));
    const code = `import { listSessionRecords, loadSession } from ${JSON.stringify(SESSIONS)};
const listed = (await listSessionRecords()).map((r) => r.id);
const refused = await loadSession("aaaaaaaa").then(() => "", (e) => e.message);
const kept = (await loadSession("bbbbbbbb")).id;
process.stdout.write(JSON.stringify({ listed, refused, kept }));`;
    const child = Bun.spawn([process.execPath, "-e", code], { env: { ...process.env, HOME: home }, stdout: "pipe", stderr: "pipe" });
    const out = JSON.parse(await new Response(child.stdout).text()) as { listed: string[]; refused: string; kept: string };
    expect(out.listed).toEqual(["bbbbbbbb"]);
    expect(out.refused).toContain("mint authoring session");
    expect(out.kept).toBe("bbbbbbbb");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
