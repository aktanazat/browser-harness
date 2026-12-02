// The bundled site guides, docs/sites/<slug>.md, each opening with `name:` and `hosts:` front matter.

import { readdirSync, readFileSync } from "node:fs";

const SITES = new URL("../docs/sites/", import.meta.url);

export type Guide = { slug: string; name: string; hosts: string[]; real: boolean; errorTitles: string[]; codeSenders: string[]; text: string };

let guides: Guide[] | undefined;

export function bundled(): Guide[] {
  return guides ??= readdirSync(SITES).filter((f) => f.endsWith(".md")).sort().map((f) => {
    const text = readFileSync(new URL(f, SITES), "utf8");
    const hosts = (/^hosts:(.*)$/m.exec(text)?.[1] ?? "").split(",").map((h) => h.trim()).filter(Boolean);
    const errorTitles = (/^error-titles:(.*)$/m.exec(text)?.[1] ?? "").split(",").map((t) => t.trim()).filter(Boolean);
    const codeSenders = (/^code-senders:(.*)$/m.exec(text)?.[1] ?? "").split(",").map((t) => t.trim()).filter(Boolean);
    return { slug: f.slice(0, -3), name: /^name:\s*(.*)$/m.exec(text)?.[1] ?? f, hosts, real: /^real-input:\s*true\s*$/m.test(text), errorTitles, codeSenders, text };
  });
}

// Whether host is domain or one of its subdomains.
export function covers(domain: string, host: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

// The guide whose hosts entry covers host and path, the longest if several.
export function covering(guides: Guide[], host: string, path: string): Guide | undefined {
  let best: { guide: Guide; score: number } | undefined;
  for (const guide of guides) {
    for (const entry of guide.hosts) {
      const cut = entry.indexOf("/");
      const [h, p] = cut < 0 ? [entry, ""] : [entry.slice(0, cut), entry.slice(cut)];
      if (covers(h, host) && path.startsWith(p) && (!best || entry.length > best.score)) best = { guide, score: entry.length };
    }
  }
  return best?.guide;
}

// The name of the bundled guide for the page at url, which the first result on its host carries.
export function guideFor(url: string): string | undefined {
  if (!URL.canParse(url)) return undefined;
  const { hostname, pathname } = new URL(url);
  return covering(bundled(), hostname, pathname)?.slug;
}

// Whether the page at url, titled title, is its site's error page, as its guide's error-titles name it.
export function errorPage(url: string, title: string): boolean {
  const parsed = URL.parse(url);
  if (!parsed || title.trim() === "") return false;
  return covering(bundled(), parsed.hostname, parsed.pathname)?.errorTitles.includes(title.trim()) ?? false;
}

// The numbers the guide for host says its site texts codes from.
export function codeSenders(host: string): string[] {
  return covering(bundled(), host, "/")?.codeSenders ?? [];
}
