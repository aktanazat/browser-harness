export const SELF_TEST_HEADER = "x-browser-harness-self-test";

export function localRequest(req: Request, url: URL): boolean {
  if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") return false;
  const origin = req.headers.get("origin");
  if (origin !== null && origin !== url.origin) return false;
  const site = req.headers.get("sec-fetch-site");
  return site === null || site === "same-origin" || (site === "none" && req.method === "GET");
}

// The phone's search (web-api.ts /v1/ask) comes through `tailscale serve`,
// which keeps the phone's Host, his Mac's tailnet name. Only that route,
// only from no web page, and the route still needs the API key. A ts.net
// name resolves only inside a tailnet, so no web page can rebind one to
// this Mac.
export function phoneRequest(req: Request, url: URL): boolean {
  const site = req.headers.get("sec-fetch-site");
  return url.pathname === "/v1/ask" && url.hostname.endsWith(".ts.net") && !req.headers.has("origin") && (site === null || site === "none");
}

export function fillOrigin(raw: unknown): string | undefined {
  const address = typeof raw === "string" ? URL.parse(raw) : null;
  if (!address || address.protocol !== "https:" || address.username || address.password ||
      (raw !== address.origin && raw !== `${address.origin}/`)) return;
  return address.origin;
}
