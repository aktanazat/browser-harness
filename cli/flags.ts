import { CALLER_TOOLS } from "../daemon/caller.ts";
import { nameIn, paramFor } from "../daemon/guard.ts";
import { TOOLS, type Tool } from "../daemon/tools.ts";

export const ALIAS: Record<string, string> = { focus: "activate", back: "history", forward: "history", reload: "history", clickat: "click", "history-search": "browsing_history", "browsing-history": "browsing_history" };
// CLI switches not determined by a tool's parameter schema.
const SWITCHES = new Set(["bg", "keep", "append", "clear", "snapshot", "approved", "clipboard", "diff", "updates", "ifChanged", "page", "annotate", "full", "live", "tiles", "history", "json", "list", "save", "all", "quiet", "changed", "showHidden", "base64", "front", "dry", "scheduled", "background", "raw", "id", "fresh"]);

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

export function isFlagValue(i: number, argv: string[], tool?: string): boolean {
  if (i <= 0 || argv[i].startsWith("--") || isFlagValue(i - 1, argv, tool)) return false;
  const prev = argv[i - 1];
  if (prev === "-j") return true;
  const bare = (name: string) => SWITCHES.has(name) || (tool !== undefined && paramFor(toolsOf(tool), tool, name)?.[1].type === "boolean");
  return (prev.startsWith("--") && !prev.includes("=") && (!bare(prev.slice(2)) || argv[i] === "true" || argv[i] === "false")) || isSavePath(i, argv) || isSnapshotJson(i, argv);
}

export function splitCommand(words: string[]): { commandLine: string[]; chain?: string[] } {
  const first = words.findIndex((word) => word !== "-q");
  if (words[first] !== "run") return { commandLine: words };
  const runWords = words.slice(first + 1);
  const firstStep = runWords.findIndex((word, i) => !isFlag(word) && !isFlagValue(i, runWords, "run"));
  if (firstStep < 0 || runWords[firstStep].trimStart().startsWith("[")) return { commandLine: words };
  const at = first + 1 + firstStep;
  return { commandLine: words.slice(0, at), chain: words.slice(at).filter((word) => word !== "-q") };
}

export function hasHelpFlag(cmd: string, args: string[]): boolean {
  return args.some((word, i) => word === "--help" || (word === "-h" && !isFlagValue(i, args, toolName(cmd))));
}
