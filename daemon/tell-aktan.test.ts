import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const module = new URL("./phone.ts", import.meta.url).href;
const sender = new URL("./tell-aktan.ts", import.meta.url).href;

test.each([
  [2, "usage: tell-aktan [picture] <text", false],
  [1, "tell-aktan: iMessage failed: macOS has not allowed this app to control Messages: System Settings > Privacy & Security > Automation", false],
  [1, "tell-aktan: iMessage failed: [Errno 2] No such file or directory", false],
  [1, "delivery confirmation was lost", null],
] as const)("alert helper exit %i with %s preserves the correct hourly accounting", async (code, error, outcome) => {
  const home = mkdtempSync("/private/var/tmp/alert-helper-");
  try {
    const bin = join(home, ".local/bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(home, "exit-code"), String(code));
    writeFileSync(join(home, "error"), error);
    writeFileSync(join(bin, "tell-aktan"), '#!/bin/sh\ncat >/dev/null\ncat "$HOME/error" >&2\nexit "$(cat "$HOME/exit-code")"\n', { mode: 0o700 });
    const script = `
      import { readFileSync, writeFileSync } from "node:fs";
      import { alert, alertFailure, dataFile } from ${JSON.stringify(module)};
      import { AlertNotSent } from ${JSON.stringify(sender)};
      let first;
      try { await alert("fixture alert"); } catch (error) { first = alertFailure(error); }
      writeFileSync(process.env.HOME + "/exit-code", "0");
      writeFileSync(process.env.HOME + "/error", "");
      let sent = 0;
      let limited = false;
      for (let i = 0; i < 7; i++) {
        try { await alert("fixture success"); sent++; }
        catch (error) { limited = error instanceof AlertNotSent && error.message.includes("the most it may"); break; }
      }
      const failed = readFileSync(dataFile("alerts.jsonl"), "utf8").trim().split("\\n").map(JSON.parse).find(row => row.failed);
      console.log(JSON.stringify({ outcome: first.sent, uncertain: failed.uncertain === true, sent, limited }));
    `;
    const child = Bun.spawn([process.execPath, "-e", script], { env: { HOME: home, PATH: "/usr/bin:/bin" }, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ exit, stderr }).toEqual({ exit: 0, stderr: "" });
    expect(JSON.parse(stdout)).toEqual({ outcome, uncertain: outcome === null, sent: outcome === false ? 6 : 5, limited: true });
  } finally { rmSync(home, { recursive: true, force: true }); }
});
