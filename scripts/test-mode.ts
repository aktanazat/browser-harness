// daemon/front.ts reads the browser mode once, as it loads, from
// BROWSER_HARNESS_MODE or else the Mac's `browser mode` choice, so the
// suite tested whichever browser the Mac running it had chosen. A run tests
// Harness Browser's paths, where agents' tabs live, unless it names another
// or runs `*.safari.ts` files: those test Safari's, which hold only the
// user's own tabs. `bun test` finds no such file by itself; each runs alone
// from daemon/safari-mode.test.ts.
process.env.BROWSER_HARNESS_MODE ??= process.argv.some((arg) => arg.endsWith(".safari.ts")) ? "safari" : "webkit";
