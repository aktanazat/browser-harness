import { expect, test } from "bun:test";
import { phoneRequest } from "./requests.ts";

// The phone's search arrives through `tailscale serve` with the Mac's
// tailnet name as its Host; every other route, and anything a web page
// sends, stays local-only.
test("only the phone's ask route, by a tailnet name and from no web page, passes as the phone", () => {
  const at = (address: string, headers: Record<string, string> = {}) => {
    const req = new Request(address, { headers });
    return phoneRequest(req, new URL(req.url));
  };
  expect(at("https://mac.tail6545c8.ts.net:8451/v1/ask?q=x")).toBe(true);
  expect(at("https://mac.tail6545c8.ts.net:8451/v1/read?url=x")).toBe(false);
  expect(at("https://mac.tail6545c8.ts.net:8451/rpc")).toBe(false);
  expect(at("https://mac.tail6545c8.ts.net:8451/v1/ask?q=x", { origin: "https://evil.example" })).toBe(false);
  expect(at("https://mac.tail6545c8.ts.net:8451/v1/ask?q=x", { "sec-fetch-site": "cross-site" })).toBe(false);
  expect(at("https://mac.tail6545c8.ts.net:8451/v1/ask?q=x", { "sec-fetch-site": "none" })).toBe(true);
  expect(at("http://evil.example:37336/v1/ask?q=x")).toBe(false);
});
