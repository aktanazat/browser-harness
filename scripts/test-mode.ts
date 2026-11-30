// daemon/front.ts reads the browser mode once, as it loads, from
// BROWSER_HARNESS_MODE or else the Mac's `browser mode` choice, so the
// suite tested whichever browser the Mac running it had chosen. A run tests
// Harness Browser's paths, where agents' tabs live, unless it names another
// or its file is a `*.safari.ts`: those test Safari's, which hold only the
// user's own tabs. Bun shows a preload only the run's first file, so each
// such file runs alone (it refuses otherwise), from daemon/safari-mode.test.ts
// or by its path; `bun test` finds none by itself.
process.env.BROWSER_HARNESS_MODE ??= (process.argv[1] ?? "").endsWith(".safari.ts") ? "safari" : "webkit";
