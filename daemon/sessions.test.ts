import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SESSIONS = new URL("./sessions.ts", import.meta.url).pathname;

test("a saved mint authoring session is neither listed nor loadable, and other sessions still are", async () => {
  const home = mkdtempSync(join(tmpdir(), "bh-sessions-"));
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

test("an old unattended session can be read locally but is never sent to a model on resume", async () => {
  const home = mkdtempSync(join(tmpdir(), "bh-session-privacy-"));
  try {
    const dir = join(home, ".local/share/browser-harness/sessions");
    mkdirSync(dir, { recursive: true });
    const sample = "synthetic private note";
    const code = `import { loadSession, runSession } from ${JSON.stringify(SESSIONS)};
import { writeFileSync } from "node:fs";
const id = "abcabcab";
const messages = [{ role: "tool", content: ${JSON.stringify(sample)} }];
let requested = false;
const model = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { requested = true; return new Response(null, { status: 400 }); } });
try {
  writeFileSync(${JSON.stringify(join(dir, "abcabcab.json"))}, JSON.stringify({ id, task: "read", model: "test", baseUrl: model.url.href, messages }));
  const rec = await loadSession(id);
  const refusal = await runSession(rec, { maxSteps: 1, onEvent() {} }).then(() => null, (e) => e.message);
  process.stdout.write(JSON.stringify({ kept: rec.messages[0].content, requested, refusal }));
} finally { model.stop(true); }`;
    const proc = Bun.spawn([process.execPath, "-e", code], { env: { ...process.env, HOME: home }, stdout: "pipe", stderr: "inherit" });
    const [stdout, exit] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    expect(exit).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({ kept: sample, requested: false, refusal: expect.stringContaining("cannot be resumed") });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
