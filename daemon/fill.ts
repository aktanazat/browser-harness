// The Apple Passwords half of passwords: the pairing that opens it
// (pair.ts) runs in the caller, since the Mac's pairing code is read off
// its window with the terminal's Accessibility access. No reply carries
// what was filled, only which fields got it.

import { TOOLS, type Tool } from "./tools.ts";
import { rpc } from "./rpc.ts";
import { confirmSave, pairPasswords } from "./pair.ts";
import { LOCKED } from "./passwords.ts";
import { cards } from "./cards.ts";

// Apple Passwords with no touch. pair, or a call that fails because it is
// locked, pairs first (pair.ts): the code the Mac shows is read off its
// window, or typed by the user into a prompt there. A call that fails for
// any other reason (no sign-in form, a tab that moved) pairs nothing: that
// prompt would be his for nothing. The agent learns only whether it
// paired, and the call goes on. The card steps run here too (cards.ts).
async function applePasswords(a: Record<string, unknown>): Promise<unknown> {
  if (typeof a.do === "string" && a.do.startsWith("card")) return cards(a);
  const unlocked = async () => {
    const status = await rpc("passwords", { do: "status" });
    return !!status && typeof status === "object" && "unlocked" in status && status.unlocked === true;
  };
  const call = () => (a.do === "change" ? change(a) : rpc("passwords", a));
  if (a.do !== "pair") {
    try {
      return await call();
    } catch (e) {
      const locked = e instanceof Error && e.message.startsWith(LOCKED);
      if (!["logins", "fill", "code", "change", "setup-code"].includes(String(a.do)) || !locked || (await unlocked())) throw e;
    }
  } else if (await unlocked()) {
    return { paired: true };
  }
  const paired = await pairPasswords();
  return a.do === "pair" || !paired.paired ? paired : call();
}

// A changed password is saved the way Safari saves one it suggested, and
// Apple's helper then asks in its own window whether to update the saved
// one, or to save a new login, and never answers the request: that
// window's button is the only sign it saved. Nobody watches the window for
// an agent, so its default button is pressed here, where the terminal's
// Accessibility access is, only in the window naming the form's site, or
// for a new login the one window asking to save it, and only then is the
// new password typed into the page.
async function change(a: Record<string, unknown>): Promise<unknown> {
  const asked = (await rpc("passwords", a)) as { site: string; helper?: number; newLogin?: true };
  const pressed = asked.helper === undefined
    ? { why: "Apple's password helper is not running" }
    : await confirmSave(asked.helper, asked.site, asked.newLogin === true);
  if ("why" in pressed) {
    await rpc("passwords", { do: "change-drop", tab: a.tab });
    throw new Error(`Apple Passwords did not confirm saving the new password for ${asked.site} (${pressed.why}); nothing was typed into the page. If its window asking to save or update the password is still up, press Not Now, then call change again`);
  }
  return rpc("passwords", { do: "change-type", tab: a.tab });
}

export const FILL_TOOLS: Record<string, Tool> = {
  // The daemon's own tool (tools.ts), listed once from there, with the
  // one-touch pairing in front.
  passwords: { ...TOOLS.passwords, hidden: true, run: applePasswords },
};
