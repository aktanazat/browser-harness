// PDF output and input through scripts/pdfkit (WebKit printing and PDFKit),
// and the QR codes in a page's capture (Core Image). Rendering prints a
// page's HTML the way Safari's Export as PDF does: letter pages, images
// loaded against the page's own address. None of these touches a
// privacy-protected resource, so this runs inside the daemon.

import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const PDFKIT = join(import.meta.dir, "..", "scripts", "pdfkit");

// Runs the helper and parses its one JSON line; failures carry its stderr.
async function pdfkit(args: string[], timeout: number): Promise<unknown> {
  try {
    const { stdout } = await execFileAsync(PDFKIT, args, { timeout, maxBuffer: 64 * 1024 * 1024 });
    return JSON.parse(stdout);
  } catch (e) {
    const stderr = typeof e === "object" && e !== null && "stderr" in e ? String(e.stderr).trim() : "";
    throw new Error(`pdfkit ${args[0]} failed: ${stderr || (e instanceof Error ? e.message : String(e))}`);
  }
}

// Prints html (resolved against baseUrl) to a paginated PDF at out.
export async function renderPdf(html: string, baseUrl: string, out: string): Promise<{ path: string; pages: number; bytes: number }> {
  const staging = await mkdtemp(join(tmpdir(), "safari-print-"));
  try {
    const src = join(staging, "page.html");
    await writeFile(src, html, { flag: "wx", mode: 0o600 });
    const r = await pdfkit(["render", src, baseUrl, out], 70000);
    return r as { path: string; pages: number; bytes: number };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

// Text of every page of the PDF at path, pages separated by "\n\f\n",
// clipped to maxBytes (default 200000).
export async function pdfText(path: string, maxBytes = 200000): Promise<{ pages: number; text: string; truncated: boolean }> {
  const r = await pdfkit(["text", path, "--max-bytes", String(maxBytes)], 30000);
  return r as { pages: number; text: string; truncated: boolean };
}

// The text of every QR code in the image png, which goes in on stdin and
// never lands on disk: a setup code's authenticator key (passwords.ts).
export async function qrCodes(png: Buffer): Promise<string[]> {
  const read = Bun.spawn([PDFKIT, "qr"], { stdin: png, stdout: "pipe", stderr: "pipe", timeout: 30000 });
  const [out, err, code] = await Promise.all([new Response(read.stdout).text(), new Response(read.stderr).text(), read.exited]);
  if (code !== 0) throw new Error(`reading the page's QR codes failed: ${err.trim()}`);
  const parsed: unknown = JSON.parse(out);
  const found = parsed && typeof parsed === "object" && "found" in parsed && Array.isArray(parsed.found) ? parsed.found : [];
  return found.filter((m): m is string => typeof m === "string");
}
