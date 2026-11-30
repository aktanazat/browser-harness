import { bridge } from "./bridge.ts";
import { HarnessError } from "./failures.ts";
import type { Tool } from "./tools.ts";

export type InputTarget = boolean | { x: number; y: number };
export type InputBinding = { target: InputTarget; document?: string };
export type InputState = { marks: number; focus: boolean; document?: string };
export type InputStateOptions = { focus: boolean; after: number; ms: number; binding?: InputBinding };
type ReadInputState = (tab: number, frame: number, options: InputStateOptions) => Promise<unknown>;
const isolatedState: ReadInputState = (tab, frame, options) => bridge.tab(tab, "inputState", [options], options.ms + 1000, frame);
const FIELDS: Record<string, true> = { tab: true, frame: true, focus: true, after: true, ms: true, binding: true };

function integer(value: unknown, name: string, minimum: number, maximum: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new HarnessError("invalid_argument", `${name} must be an integer from ${minimum} to ${maximum}`, { effect: "none" });
  }
  return value;
}

function bindingOf(raw: unknown): InputBinding | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === "object" && raw !== null && "target" in raw) {
    const token = "document" in raw ? raw.document : undefined;
    const target = raw.target;
    if (token === undefined || typeof token === "string") {
      const document = typeof token === "string" ? token : undefined;
      if (typeof target === "boolean") return { target, document };
      if (target && typeof target === "object" && "x" in target && "y" in target &&
          typeof target.x === "number" && Number.isFinite(target.x) && typeof target.y === "number" && Number.isFinite(target.y)) {
        return { target: { x: target.x, y: target.y }, document };
      }
    }
  }
  throw new HarnessError("invalid_argument", "invalid native-input target binding", { effect: "none" });
}

export function inputStateTool(read: ReadInputState = isolatedState): Tool {
  return {
    desc: "Read only trusted native-input completion count and page focus.",
    hidden: true,
    params: {
      tab: { type: "number", description: "resolved tab id" },
      frame: { type: "number", description: "frame id, default zero" },
      focus: { type: "boolean", description: "wait for keyboard focus too" },
      after: { type: "number", description: "completion count to exceed, or minus one" },
      ms: { type: "number", description: "maximum wait, zero to 3000 ms" },
      binding: { type: "object", description: "target and expected browser document for a pending native action" },
    },
    required: ["tab", "focus", "after", "ms"],
    run: async (args) => {
      for (const name of Object.keys(args)) {
        if (!Object.hasOwn(FIELDS, name)) throw new HarnessError("invalid_argument", `input_state does not accept ${name}`, { effect: "none" });
      }
      const tab = integer(args.tab, "tab", 0, Number.MAX_SAFE_INTEGER);
      const frame = integer(args.frame ?? 0, "frame", 0, Number.MAX_SAFE_INTEGER);
      const after = integer(args.after, "after", -1, Number.MAX_SAFE_INTEGER);
      const ms = integer(args.ms, "ms", 0, 3000);
      if (typeof args.focus !== "boolean") throw new HarnessError("invalid_argument", "focus must be a boolean", { effect: "none" });
      const binding = bindingOf(args.binding);
      const raw = await read(tab, frame, { focus: args.focus, after, ms, ...(binding ? { binding } : {}) });
      if (!raw || typeof raw !== "object"
        || !("marks" in raw) || typeof raw.marks !== "number" || !Number.isSafeInteger(raw.marks) || raw.marks < 0
        || !("focus" in raw) || typeof raw.focus !== "boolean") {
        throw new HarnessError("unavailable", "the page did not report its native input state", { effect: "none" });
      }
      if (binding) {
        const document = "document" in raw ? raw.document : undefined;
        if (typeof document !== "string" || !document) {
          throw new HarnessError("unavailable", "the browser did not identify the document for native input; reload the browser extension and read the page again", { effect: "none", retryable: false });
        }
        if (binding.document !== undefined && binding.document !== document) {
          throw new HarnessError("stale_view", "the native input target changed; read the page again", { effect: "none" });
        }
        return { marks: raw.marks, focus: raw.focus, document };
      }
      return { marks: raw.marks, focus: raw.focus };
    },
  };
}
