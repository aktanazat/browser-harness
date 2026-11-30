// The passwords tool as callers run it: the card steps run here, in the
// caller (cards.ts), and every other step in the daemon (passwords.ts). No
// reply carries what was filled, only which fields got it.

import { TOOLS, type Tool } from "./tools.ts";
import { rpc } from "./rpc.ts";
import { cards } from "./cards.ts";

export const FILL_TOOLS: Record<string, Tool> = {
  // The daemon's own tool (tools.ts), listed once from there.
  passwords: { ...TOOLS.passwords, hidden: true, run: (a) => (typeof a.do === "string" && a.do.startsWith("card") ? cards(a) : rpc("passwords", a)) },
};
