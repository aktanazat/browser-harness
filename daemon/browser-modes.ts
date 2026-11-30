export const MODES = { webkit: "at.aktan.browser-harness.webkit", safari: "com.apple.Safari" } as const;
export type Mode = keyof typeof MODES;

export function isMode(name: unknown): name is Mode {
  return typeof name === "string" && Object.hasOwn(MODES, name);
}
