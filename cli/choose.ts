// --browser safari|ladybird: the browser one command drives, whatever the
// default `browser mode` keeps. The mode is read once, as daemon/front.ts
// loads, so this runs before any module that imports it: cli/browser.ts
// imports this file first, and modules run in the order they are imported.
// The flag leaves argv, so no command sees it, and BROWSER_HARNESS_MODE
// carries it to front.ts and to every process this one starts (a REPL
// session's host, the native helpers). Only a word --browser followed by a
// browser's name, or --browser=<name>, is the flag: any other --browser is
// left to the command, as the value of a flag before it (guide --query
// --browser) or for its own error.

const NAMES = ["safari", "ladybird"];
const argv = process.argv;
for (let i = 2; i < argv.length; i++) {
  const word = argv[i];
  const name = word === "--browser" ? argv[i + 1] : word.startsWith("--browser=") ? word.slice("--browser=".length) : undefined;
  if (name === undefined || !NAMES.includes(name)) continue;
  process.env.BROWSER_HARNESS_MODE = name;
  argv.splice(i, word === "--browser" ? 2 : 1);
  break;
}
