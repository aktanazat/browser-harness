import { expect, test } from "bun:test";
import { invalidWaitComparison, scoreWaitReceipts } from "./wait-receipts.ts";

test("an errored select does not pass as correctly unchanged", () => {
  const cell = scoreWaitReceipts("select_unchanged", [
    { ms: 6, ok: false, rejected: false, error: "The control disappeared" },
    { ms: 9, ok: true, rejected: false },
    { ms: 310, ok: true, states: 0, rejected: false },
  ]);
  expect(cell).toEqual({ right: 1, wrong: 0, rejected: 0, invalid: [
    { sample: 1, reason: "The control disappeared" },
    { sample: 2, reason: "action returned no successful receipt" },
  ] });
  expect(invalidWaitComparison({ baseline: cell }, "baseline", 3)[0]).toContain("2/3 invalid receipts (The control disappeared)");
});

test("a baseline claiming rejected input was kept fails even with no variant", () => {
  const baseline = scoreWaitReceipts("type", [{ ms: 300, ok: true, kept: true, rejected: true }]);
  const repaired = scoreWaitReceipts("type", [{ ms: 300, ok: true, kept: false, rejected: true }]);
  expect(invalidWaitComparison({ baseline }, "baseline", 1)).toEqual(["baseline: 1/1 incorrect baseline receipts"]);
  expect(invalidWaitComparison({ repaired }, "repaired", 1)).toEqual([]);
  expect(invalidWaitComparison({ repaired, candidate: baseline }, "repaired", 1)).toEqual(["candidate: 0/1 correct; repaired: 1/1"]);
});
