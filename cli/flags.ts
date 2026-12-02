import { CALLER_TOOLS } from "../daemon/caller.ts";
import { nameIn, paramFor } from "../daemon/guard.ts";
import { TOOLS, type Tool } from "../daemon/tools.ts";

export const ALIAS: Record<string, string> = { focus: "activate", back: "history", forward: "history", reload: "history", clickat: "click", "history-search": "browsing_history", "browsing-history": "browsing_history" };
// CLI switches not determined by a tool's parameter schema.
const SWITCHES = new Set(["bg", "keep", "append", "clear", "snapshot", "approved", "clipboard", "diff", "updates", "ifChanged", "page", "annotate", "full", "live", "tiles", "history", "json", "list", "save", "all", "quiet", "changed", "showHidden", "base64", "front", "dry", "scheduled", "background", "raw", "id", "fresh", "deep", "digest", "end", "confirm", "close", "stats"]);
export const COMMON_FLAGS = ["json", "host", "help", "tab", "save", "snapshot", "quiet", "owner"];
export const COMMAND_FLAGS: Record<string, string[]> = {
  tabs: ["site"], open: ["bg", "id"], snapshot: ["max"], shot: ["full"], shots: ["full"], status: ["stats"],
  eval: ["file", "timeout", "raw"], type: ["env", "origin"], wait: ["timeout"], window: ["size"],
  run: ["steps-file"], repl: ["session", "list", "close", "file", "out"],
  imessage: ["from", "chat", "limit", "since", "days", "seconds", "out", "clipboard", "approve"],
  routine: ["at", "every", "on", "watch", "script", "kind", "search", "type", "digest", "model", "selector", "text", "eval", "dry", "scheduled", "generation"],
  doctor: ["deep"], owner: ["end"], host: ["default"],
};

export const toolsOf = (tool: string): Record<string, Tool> => Object.hasOwn(TOOLS, tool) ? TOOLS : CALLER_TOOLS;
export const toolName = (cmd: string): string | undefined => Object.hasOwn(ALIAS, cmd) ? ALIAS[cmd] : nameIn([...Object.keys(TOOLS), ...Object.keys(CALLER_TOOLS)], cmd);
export const isShortFlag = (word: string): boolean => /^-[a-zA-Z]/.test(word);
export const isFlag = (word: string): boolean => word.startsWith("--") || isShortFlag(word);

export function isSavePath(i: number, argv: string[]): boolean {
  return argv[i - 1] === "--save" && /^\.{0,2}\//.test(argv[i] ?? "");
}

export function jsonObject(word: string | undefined): boolean {
  if (!word?.trimStart().startsWith("{")) return false;
  try {
    const v: unknown = JSON.parse(word);
    return v !== null && typeof v === "object" && !Array.isArray(v);
  } catch {
    return false;
  }
}

export function isSnapshotJson(i: number, argv: string[]): boolean {
  return argv[i - 1] === "--snapshot" && jsonObject(argv[i]);
}

export function isKnownFlag(word: string, cmd?: string, tool?: string): boolean {
  if (!word.startsWith("--")) return false;
  const eq = word.indexOf("=");
  const name = word.slice(2, eq < 0 ? undefined : eq);
  if (COMMON_FLAGS.includes(name) || SWITCHES.has(name)) return true;
  if (cmd && COMMAND_FLAGS[cmd]?.includes(name)) return true;
  if (tool) {
    const tools = toolsOf(tool);
    const def = tools[tool];
    if (paramFor(tools, tool, name) !== undefined) return true;
    if (name === "out" && def && Object.hasOwn(def.params, "save") && !Object.hasOwn(def.params, "out")) return true;
  }
  return false;
}

export function isFlagValue(i: number, argv: string[], tool?: string, cmd?: string): boolean {
  if (i <= 0 || isFlagValue(i - 1, argv, tool, cmd)) return false;
  if (isKnownFlag(argv[i], cmd, tool)) return false;
  const prev = argv[i - 1];
  if (prev === "-j") return true;
  const bare = (name: string) => SWITCHES.has(name) || (tool !== undefined && paramFor(toolsOf(tool), tool, name)?.[1].type === "boolean");
  if (prev.startsWith("--") && !prev.includes("=") && (!bare(prev.slice(2)) || argv[i] === "true" || argv[i] === "false")) {
    return !argv[i].startsWith("--") || !bare(prev.slice(2));
  }
  return isSavePath(i, argv) || isSnapshotJson(i, argv);
}

export function splitCommand(words: string[]): { commandLine: string[]; chain?: string[] } {
  const first = words.findIndex((word) => word !== "-q");
  if (words[first] !== "run") return { commandLine: words };
  const runWords = words.slice(first + 1);
  const firstStep = runWords.findIndex((word, i) => !isFlag(word) && !isFlagValue(i, runWords, "run", "run"));
  if (firstStep < 0 || runWords[firstStep].trimStart().startsWith("[")) return { commandLine: words };
  const at = first + 1 + firstStep;
  return { commandLine: words.slice(0, at), chain: words.slice(at).filter((word) => word !== "-q") };
}

export function hasHelpFlag(cmd: string, args: string[]): boolean {
  const tool = toolName(cmd);
  return args.some((word, i) => (word === "--help" || word === "-h") && !isFlagValue(i, args, tool, cmd));
}
