import { isMode } from "../daemon/browser-modes.ts";

// Words before a command's own name: shell keywords, and wrappers that run
// the command after them. A Set, as an object with a then key is thenable.
const LEADS = new Set(["do", "then", "else", "elif", "if", "!", "{", "time", "command", "exec", "nohup"]);
// Flags that take no value, so `--help` or `-h` right after them is still help.
const HELP_SAFE_PREV = new Set(["--bg", "--keep", "--new", "--id", "--fresh", "--json", "--quiet", "--page", "--raw", "--full", "--diff", "--updates", "--interactive", "--all", "--append", "--front", "--changed", "--save", "--snapshot", "--annotate", "--live", "--tiles", "--deep", "--dry", "--list", "--close", "--confirm", "--end"]);
// A quoted word's text: the shell's words inside quotes are not commands.
const QUOTED = "\u0000";
type Command = string[];
type Pipeline = { commands: Command[]; pipes: number[]; start: number; end: number; top: boolean };

// Match cli/choose.ts and browser.ts: the first browser choice and -q
// can precede the subcommand. Other flags belong after it.
function ownWords(words: Command): Command {
  let i = 0;
  while (i < words.length) {
    const w = words[i];
    if (/^[A-Za-z_]\w*=/.test(w) || LEADS.has(w)) i++;
    else if (w === "timeout") {
      i++;
      while (words[i]?.startsWith("-")) i++;
      i++;
    } else break;
  }
  const name = words[i++];
  if (name !== "browser" && name !== "safari") return words.slice(i - 1);
  let chosen = false;
  for (;;) {
    const flag = words[i];
    if (flag === "-q") i++;
    else if (!chosen && flag?.startsWith("--browser=") && isMode(flag.slice("--browser=".length))) { chosen = true; i++; }
    else if (!chosen && flag === "--browser" && isMode(words[i + 1])) { chosen = true; i += 2; }
    else break;
  }
  return [name, ...words.slice(i)];
}

// The pipelines of a shell command, each a list of commands' words, in the
// order they run; a command substitution's, a subshell's and a backquoted
// command's are pipelines of their own. A here-document's lines are its
// command's input, not commands: a repl script's `for` and `|` are not the
// shell's.
function pipelinesOf(command: string): Pipeline[] {
  const lines = command.split("\n");
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    kept.push(lines[i]);
    const ends = [...lines[i].matchAll(/(?<!<)<<(?!<)-?\s*(['"]?)([A-Za-z_]\w*)\1/g)].map((m) => m[2]);
    for (const end of ends) while (i + 1 < lines.length) {
      const line = lines[++i];
      kept.push(" ".repeat(line.length));
      if (line.replace(/^\t+/, "") === end) break;
    }
  }
  const src = kept.join("\n");
  const out: Pipeline[] = [];
  const scan = (start: number, close: string | undefined): number => {
    let pipeline: Command[] = [];
    let pipes: number[] = [];
    let words: Command = [];
    let first = start;
    let word = "";
    const endWord = () => {
      if (word !== "") words.push(word);
      word = "";
    };
    const endCommand = () => {
      endWord();
      if (words.length) pipeline.push(words);
      words = [];
    };
    const endPipeline = (end: number, next = end + 1) => {
      endCommand();
      if (pipeline.length) out.push({ commands: pipeline, pipes, start: first, end, top: close === undefined });
      pipeline = [];
      pipes = [];
      first = next;
    };
    let i = start;
    while (i < src.length) {
      const c = src[i];
      const next = src[i + 1];
      if (c === close) {
        endPipeline(i);
        return i + 1;
      }
      if (c === "\\") {
        if (next !== "\n") word += next ?? "";
        i += 2;
      } else if (c === "$" && next === "'") {
        word += QUOTED;
        i += 2;
        while (i < src.length && src[i] !== "'") i += src[i] === "\\" ? 2 : 1;
        i++;
      } else if (c === "'") {
        const end = src.indexOf("'", i + 1);
        word += QUOTED;
        i = end < 0 ? src.length : end + 1;
      } else if (c === '"') {
        word += QUOTED;
        i++;
        while (i < src.length && src[i] !== '"') {
          if (src[i] === "\\") i += 2;
          else if (src[i] === "$" && src[i + 1] === "(") i = scan(i + 2, ")");
          else if (src[i] === "`") i = scan(i + 1, "`");
          else i++;
        }
        i++;
      } else if (c === "$" && next === "(") {
        word += QUOTED;
        i = scan(i + 2, ")");
      } else if (c === "`") {
        word += QUOTED;
        i = scan(i + 1, "`");
      } else if (c === "(") {
        endWord();
        i = scan(i + 1, ")");
      } else if (c === "#" && word === "") {
        while (i < src.length && src[i] !== "\n") i++;
      } else if (c === " " || c === "\t") {
        endWord();
        i++;
      } else if (c === "\n" || c === ";") {
        endPipeline(i);
        i++;
      } else if (c === "|") {
        if (next === "|") endPipeline(i, i + 2);
        else {
          pipes.push(i);
          endCommand();
        }
        i += next === "|" || next === "&" ? 2 : 1;
      } else if (c === "&" && next !== ">" && !word.endsWith(">")) {
        endPipeline(i, i + (next === "&" ? 2 : 1));
        i += next === "&" ? 2 : 1;
      } else {
        word += c;
        i++;
      }
    }
    endPipeline(i);
    return i;
  };
  scan(0, undefined);
  return out;
}

function isHelpOrGuide(own: Command): boolean {
  const sub = own[1];
  if (sub === "help" || sub === "guide") return true;
  for (let i = 2; i < own.length; i++) {
    if (own[i] !== "--help" && own[i] !== "-h") continue;
    const prev = own[i - 1];
    if (i === 2 || !(prev === "-j" || (prev.startsWith("--") && !prev.includes("=") && !HELP_SAFE_PREV.has(prev)))) return true;
  }
  return false;
}

export { ownWords, pipelinesOf };

export function browserSubcommand(own: Command): string | undefined {
  return (own[0] === "browser" || own[0] === "safari")
    && /^[a-z][a-z_-]*$/.test(own[1] ?? "") && !isHelpOrGuide(own) ? own[1] : undefined;
}

export function standaloneBrowserCommand(source: string): string | undefined {
  const [pipeline, next] = pipelinesOf(source);
  if (next || !pipeline?.top || pipeline.commands.length !== 1) return undefined;
  return browserSubcommand(ownWords(pipeline.commands[0]));
}
