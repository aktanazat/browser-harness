// --browser webkit|safari: the browser one command drives, whatever the default `browser mode` keeps.

import { isMode } from "../daemon/browser-modes.ts";

const argv = process.argv;
for (let i = 2; i < argv.length; i++) {
  const word = argv[i];
  const name = word === "--browser" ? argv[i + 1] : word.startsWith("--browser=") ? word.slice("--browser=".length) : undefined;
  if (!isMode(name)) continue;
  process.env.BROWSER_HARNESS_MODE = name;
  argv.splice(i, word === "--browser" ? 2 : 1);
  break;
}
