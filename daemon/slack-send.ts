// A Slack message sent from Slack's own page skips the draft the owner approves (sites/slack.ts, kit.ts draftOrSend).

import { HarnessError } from "./failures.ts";

const SLACK = /(?:^|\.)slack\.com\.?$/i;
const ENTER = /^(?:(?:cmd|meta|command|ctrl|control)\+)*(?:enter|return)$/i;
export const slackEnter = (key: string) => ENTER.test(key.replace(/\s+/g, ""));

const REFUSED = "a message sent from Slack's own page skips the draft the owner approves; send it with the slack global in browser repl (client.postMessage, upload or update), whose draft he sees first";

export type SlackAct =
  | { tool: "click" }
  | { tool: "press"; key: string }
  | { tool: "type"; text: string }
  | { tool: "eval"; code: string };

// The data-qa of the element at at (a page expression for an element) or of the nearest one around it.
export const qaAround = (at: string) => `${at}?.closest("[data-qa]")?.getAttribute("data-qa") ?? null`;

const blocked = () => new HarnessError("blocked", REFUSED, { effect: "none", next: "draft it with the slack global and show the owner the draft" });

// Refuses act when it would send a Slack message from a page on host. qa answers the data-qa attribute of the element act lands on.
export async function refuseSlackSend(host: string | undefined, act: SlackAct, qa: () => Promise<string | null | undefined>): Promise<void> {
  if (host === undefined || !SLACK.test(host)) return;
  if (act.tool === "eval") {
    if (act.code.includes("texty_send_button") || (act.code.includes("texty_input") && /\bEnter\b|keyCode\s*[:=]+\s*13\b/.test(act.code))) throw blocked();
    return;
  }
  if (act.tool === "press" && !slackEnter(act.key)) return;
  if (act.tool === "type" && !/[\r\n]/.test(act.text)) return;
  const on = await qa();
  if (on === (act.tool === "click" ? "texty_send_button" : "texty_input")) throw blocked();
}
