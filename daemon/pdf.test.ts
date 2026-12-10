import { expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type * as Pdf from "./pdf.ts";

const HTML = "<!doctype html><p>Printed text.</p><div hidden>Unprinted test marker</div>";

test.each([false, true])("only the requested PDF reaches the output directory (renderer fails: %s)", async (fails) => {
  const root = await mkdtemp(join(tmpdir(), "pdf-staging-test-"));
  try {
    const daemon = join(root, "daemon");
    const scripts = join(root, "scripts");
    const shared = join(root, "shared");
    await Promise.all([mkdir(daemon), mkdir(scripts), mkdir(shared, { mode: 0o755 })]);
    const source = join(daemon, "pdf.ts");
    await copyFile(join(import.meta.dir, "pdf.ts"), source);
    const observed = join(root, "observation");
    await writeFile(join(scripts, "pdfkit"), `#!/bin/sh
set -eu
/usr/bin/stat -f '%Lp' "$2" "$(/usr/bin/dirname "$2")" > '${observed}'
printf '%s\\n' "$2" >> '${observed}'
/bin/cat "$2" >> '${observed}'
${fails ? "echo 'synthetic print failure' >&2; exit 1" : `printf '%%PDF-1.7\\n' > "$4"; printf '%s\\n' '${JSON.stringify({ path: join(shared, "page.pdf"), pages: 1, bytes: 9 })}'`}
`, { mode: 0o700 });
    const { renderPdf } = await import(pathToFileURL(source).href) as typeof Pdf;
    const out = join(shared, "page.pdf");
    const response = renderPdf(HTML, "https://fixture.example/", out);
    if (fails) await expect(response).rejects.toThrow("synthetic print failure");
    else expect(await response).toMatchObject({ path: out, pages: 1 });
    const [mode, directoryMode, staged, html] = (await readFile(observed, "utf8")).split("\n");
    expect({ mode, directoryMode, html }).toEqual({ mode: "600", directoryMode: "700", html: HTML });
    if (!staged) throw new Error("the renderer did not report its input path");
    expect(staged.startsWith(shared + "/")).toBe(false);
    await expect(readdir(join(staged, ".."))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readdir(shared)).toEqual(fails ? [] : ["page.pdf"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Until 12-09 a PDF's text read kept 200,000 characters unless maxBytes was set.
test("a PDF's text read without maxBytes comes back whole, past 200,000 characters; maxBytes cuts it", async () => {
  const root = await mkdtemp(join(tmpdir(), "pdf-text-test-"));
  try {
    const [daemon, scripts] = [join(root, "daemon"), join(root, "scripts")];
    await Promise.all([mkdir(daemon), mkdir(scripts)]);
    const source = join(daemon, "pdf.ts");
    await copyFile(join(import.meta.dir, "pdf.ts"), source);
    const built = Bun.spawnSync(["swiftc", "-O", join(import.meta.dir, "..", "scripts", "pdfkit.swift"), "-o", join(scripts, "pdfkit")]);
    expect(built.exitCode, built.stderr.toString()).toBe(0);
    const { pdfText, renderPdf } = await import(pathToFileURL(source).href) as typeof Pdf;
    const lines = Array.from({ length: 12_000 }, (_, i) => `Line ${i} of a long document.`);
    const pdf = join(root, "long.pdf");
    await renderPdf(`<!doctype html>${lines.map((line) => `<p>${line}</p>`).join("")}`, "https://fixture.example/", pdf);
    const whole = await pdfText(pdf);
    expect(whole.truncated).toBe(false);
    expect(whole.text.length).toBeGreaterThan(200_000);
    expect(whole.text).toContain(lines.at(-1));
    const cut = await pdfText(pdf, 1_000);
    expect(cut.truncated).toBe(true);
    expect(cut.text.length).toBeLessThanOrEqual(1_000);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);
