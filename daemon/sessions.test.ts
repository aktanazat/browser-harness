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

test("legacy sessions resume without forwarding old private tool history or restoring browser access", async () => {
  const home = mkdtempSync(join(tmpdir(), "bh-session-privacy-"));
  try {
    const dir = join(home, ".local/share/browser-harness/sessions");
    mkdirSync(dir, { recursive: true });
    const sample = "synthetic private note";
    const code = `import { loadSession, runSession } from ${JSON.stringify(SESSIONS)};
import { writeFileSync } from "node:fs";
const id = "abcabcab";
const privateText = ${JSON.stringify(sample)};
const messages = [
  { role: "system", content: "You are a browser agent controlling Safari on macOS through tools.\\nCall memory_read." },
  { role: "user", content: "First request" },
  { role: "assistant", content: "Earlier implicit recall: " + privateText },
  { role: "assistant", content: "Call a tool", tool_calls: [{ id: "private", type: "function", function: { name: "memory_read", arguments: privateText } }] },
  { role: "tool", content: privateText, tool_call_id: "private" },
  { role: "assistant", content: "Repeats " + privateText },
];
const requests = [];
const model = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
  requests.push(await req.json());
  return Response.json({ choices: [{ message: { role: "assistant", content: "continued" } }] });
} });
try {
  writeFileSync(${JSON.stringify(join(dir, "abcabcab.json"))}, JSON.stringify({ id, task: "read", model: "test", baseUrl: model.url.href, messages }));
  await runSession(await loadSession(id), { maxSteps: 1, prompt: "Continue now", onEvent() {} });
  await runSession(await loadSession(id), { maxSteps: 1, prompt: "Continue again", onEvent() {} });
  const stored = await loadSession(id);
  writeFileSync(${JSON.stringify(join(dir, "abcabcab.json"))}, JSON.stringify({ ...stored,
    messages: [...stored.messages, { role: "tool", content: privateText + " after rollback" }, { role: "assistant", content: privateText }] }));
  await runSession(await loadSession(id), { maxSteps: 1, prompt: "Continue after rollback", onEvent() {} });
  process.stdout.write(JSON.stringify({ retained: stored.messages[4].content, answer: stored.answer, requests }));
} finally { model.stop(true); }`;
    const proc = Bun.spawn([process.execPath, "-e", code], { env: { ...process.env, HOME: home }, stdout: "pipe", stderr: "inherit" });
    const [stdout, exit] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    expect(exit).toBe(0);
    const { requests, answer, retained } = JSON.parse(stdout);
    expect(retained).toBe(sample);
    expect(answer).toBe("continued");
    expect(requests).toHaveLength(3);
    for (const request of requests) {
      expect(request).not.toHaveProperty("tools");
      expect(JSON.stringify(request)).not.toContain(sample);
      expect(JSON.stringify(request)).not.toContain("memory_read");
    }
    expect(requests[1].messages).toContainEqual({ role: "user", content: "First request" });
    expect(requests[1].messages).toContainEqual({ role: "assistant", content: "continued" });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
