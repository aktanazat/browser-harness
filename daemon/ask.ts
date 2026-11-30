// Notify the user when they are away. The answer belongs in the agent's chat.

import { alert, alertFailure, isAway } from "./phone.ts";
import type { Tool } from "./tools.ts";

type Asked = { sent: true; hint: string } | { sent: false | null; why: string; hint: string } | { atMac: true; hint: string };

async function ask(question: string): Promise<Asked> {
  if (!(await isAway())) return { atMac: true, hint: "the user is at the Mac: ask in your own chat; nothing was sent" };
  try {
    await alert(`${process.env.BROWSER_HARNESS_AWAY === "1" ? "test of the question alert: " : ""}an agent asks: ${question} answer it in the agent's chat on your mac.`);
  } catch (e) {
    const failure = alertFailure(e);
    return { ...failure, hint: `${failure.sent === false ? "nothing reached his phone" : "the phone alert may have gone through"}: ask it in your own chat` };
  }
  return { sent: true, hint: "the question is on his phone, where he cannot answer it: ask it in your own chat too, and he answers there once he is back at the Mac" };
}

export const ASK_TOOLS: Record<string, Tool> = {
  ask: {
    desc: "Ask the user a question only he can answer. Away from the Mac, it goes to his phone, where he reads it but cannot answer: ask in your chat too, where he answers once back. At the Mac, sends nothing (atMac): ask in your chat.",
    params: { question: { type: "string", description: "one short line" } },
    required: ["question"],
    run: async (a) => {
      if (typeof a.question !== "string" || !a.question.trim()) throw new Error("question must be a line of text");
      return ask(a.question.trim());
    },
  },
};
