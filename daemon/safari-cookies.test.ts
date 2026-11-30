import { expect, test } from "bun:test";
import { parseBinaryCookies } from "./safari-cookies.ts";

// A Cookies.binarycookies CFNetwork wrote on 11-30 (Safari's own format),
// with one cookie for each SameSite: Strict, Lax, none given, and None
// written as "none" and as "None", the last two secure.
const FIXTURE = Buffer.from([
  "Y29vawAAAAEAAAL3AAABAAUAAAAgAAAAsgAAAEEBAADSAQAAYgIAAAAAAACSAAAAAAAAABhCAAAAAAAAOAAAAEUAAABMAAAATgAA",
  "AAAAAAAAAAAAAACA925fyEEAAIA3xl7IQS5leGFtcGxlLm9yZwBzdHJpY3QALwB2AGJwbGlzdDAw0QECWkFjY2Vzc1RpbWUjQche",
  "xjfrL6EICxYAAAAAAAABAQAAAAAAAAADAAAAAAAAAAAAAAAAAAAAH48AAAAAAAAACEIAAAAAAAA4AAAARQAAAEkAAABLAAAAAAAA",
  "AAAAAAAAAID3bl/IQQAAgDfGXshBLmV4YW1wbGUub3JnAGxheAAvAHYAYnBsaXN0MDDRAQJaQWNjZXNzVGltZSNByF7GN+sxkAgL",
  "FgAAAAAAAAEBAAAAAAAAAAMAAAAAAAAAAAAAAAAAAAAfkQAAAAAAAAAQQgAAAAAAADgAAABFAAAASwAAAE0AAAAAAAAAAAAAAAAA",
  "gPduX8hBAACAN8ZeyEEuZXhhbXBsZS5vcmcAdW5zZXQALwB2AGJwbGlzdDAw0QECWkFjY2Vzc1RpbWUjQchexjfrMtcICxYAAAAA",
  "AAABAQAAAAAAAAADAAAAAAAAAAAAAAAAAAAAH5AAAAAAAAAAAUIAAAAAAAA4AAAARQAAAEoAAABMAAAAAAAAAAAAAAAAAID3bl/I",
  "QQAAgDfGXshBLmV4YW1wbGUub3JnAG5vbmUALwB2AGJwbGlzdDAw0QECWkFjY2Vzc1RpbWUjQchexjfrNEAICxYAAAAAAAABAQAA",
  "AAAAAAADAAAAAAAAAAAAAAAAAAAAH5UAAAAAAAAAAUIAAAAAAAA4AAAARQAAAE8AAABRAAAAAAAAAAAAAAAAAID3bl/IQQAAgDfG",
  "XshBLmV4YW1wbGUub3JnAG5vbmVVcHBlcgAvAHYAYnBsaXN0MDDRAQJaQWNjZXNzVGltZSNByF7GN+s1sQgLFgAAAAAAAAEBAAAA",
  "AAAAAAMAAAAAAAAAAAAAAAAAAAAfAAAqbAcXIAUAAABLYnBsaXN0MDDRAQJfEBhOU0hUVFBDb29raWVBY2NlcHRQb2xpY3kQAAgL",
  "JgAAAAAAAAEBAAAAAAAAAAMAAAAAAAAAAAAAAAAAAAAo",
].join(""), "base64");

test("Safari's cookies keep their SameSite, secure flag, domain, path and expiry", () => {
  const cookies = parseBinaryCookies(FIXTURE);
  expect(cookies.map(({ name, sameSite, secure, domain, path, value }) => ({ name, sameSite, secure, domain, path, value }))).toEqual([
    { name: "strict", sameSite: "strict", secure: false, domain: ".example.org", path: "/", value: "v" },
    { name: "lax", sameSite: "lax", secure: false, domain: ".example.org", path: "/", value: "v" },
    { name: "unset", sameSite: undefined, secure: false, domain: ".example.org", path: "/", value: "v" },
    { name: "none", sameSite: "none", secure: true, domain: ".example.org", path: "/", value: "v" },
    { name: "noneUpper", sameSite: "none", secure: true, domain: ".example.org", path: "/", value: "v" },
  ]);
  for (const c of cookies) expect(c.expirationDate).toBeGreaterThan(Date.UTC(2026, 10, 30) / 1000);
});
