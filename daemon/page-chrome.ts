// Shared HTML escaping, CSP script/style hashing, and warm-stone base CSS for daemon pages.

export const escHtml = (s: string): string => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export const cspHash = (s: string): string => `'sha256-${new Bun.CryptoHasher("sha256").update(s).digest("base64")}'`;

export const WARM_STONE_ROOT_CSS = String.raw`
:root {
  color-scheme: light dark;
  --bg: oklch(98.5% 0.004 90);
  --text: oklch(23% 0.01 90);
  --muted: oklch(45% 0.012 90);
  --line: oklch(89% 0.008 90);
  --hover: oklch(95% 0.006 90);
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: oklch(19% 0.006 90);
    --text: oklch(94% 0.006 90);
    --muted: oklch(73% 0.01 90);
    --line: oklch(31% 0.008 90);
    --hover: oklch(25% 0.008 90);
  }
}
* { box-sizing: border-box; }
[hidden] { display: none !important; }
body { margin: 0; background: var(--bg); color: var(--text); font: 15px/1.5 -apple-system, BlinkMacSystemFont, "Helvetica Neue", sans-serif; }
`;
