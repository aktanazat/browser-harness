import { expect, test } from "bun:test";
import { simplifyForBing } from "./query-match.ts";

// Until 12-09 a complex boolean query sent to Bing kept its first 10 words.
test("a complex boolean query simplified for Bing keeps every term", () => {
  const terms = Array.from({ length: 14 }, (_, i) => `term${i}`);
  expect(simplifyForBing(`(${terms.slice(0, 7).join(" OR ")}) ${terms.slice(7).join(" ")}`)).toBe(terms.join(" "));
});
