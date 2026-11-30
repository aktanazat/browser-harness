import { join } from "node:path";

export const USC_FORM = "/usc";
export const USC_PREVIEW = "/usc-preview?sex=Female&former=No&month=May&day=18&year=2004&country=United+States&region=California";
export const USC_VALIDATION = "/usc-validation?missing=7";
const SCRIPT = "/usc-form.js";
const HTML = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Practice application</title><link rel="icon" href="data:,"><style>
body { font: 16px system-ui; margin: 24px; }
main { max-width: 540px; }
form { display: grid; gap: 12px; }
fieldset { margin: 0; }
.date { display: grid; grid-template-columns: 2fr 1fr 1fr; gap: 8px; }
</style><div id="root"></div><script src="${SCRIPT}"></script>`;

export async function uscAssets(): Promise<(address: string, reviewCode: string) => Response | undefined> {
  const build = await Bun.build({ entrypoints: [join(import.meta.dir, "usc-form.tsx")], target: "browser", define: { "process.env.NODE_ENV": '"production"' }, minify: true });
  const script = build.outputs[0];
  if (!build.success || !script) throw new Error(`Material UI fixture did not build: ${build.logs.join("\n")}`);
  return (address, reviewCode) => {
    if (address === USC_FORM) return new Response(HTML, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
    if (address === SCRIPT) return new Response(script, { headers: { "content-type": "text/javascript; charset=utf-8" } });
    if (address === USC_PREVIEW) return new Response(reviewCode);
    if (address.startsWith("/usc-validation?missing=")) return new Response(null, { status: 204 });
    if (address.startsWith("/usc-preview?")) return new Response("The answers do not match the fixture.", { status: 400 });
  };
}
