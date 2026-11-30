// daemon/front.ts reads the browser mode once, as it loads, from
// BROWSER_HARNESS_MODE or else the Mac's `browser mode` choice, so the
// suite tested whichever browser the Mac running it had chosen. It tests
// Safari's paths unless a run names another; a test of Harness Browser's
// starts its process with BROWSER_HARNESS_MODE=webkit.
process.env.BROWSER_HARNESS_MODE ??= "safari";
