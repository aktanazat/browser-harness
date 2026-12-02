// daemon/front.ts reads the browser mode once, as it loads, from BROWSER_HARNESS_MODE or else the Mac's `browser mode` choice.
process.env.BROWSER_HARNESS_MODE ??= (process.argv[1] ?? "").endsWith(".safari.ts") ? "safari" : "webkit";
