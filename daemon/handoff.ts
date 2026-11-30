// The daemon shows the tab and watches for the user to finish. This caller
// sends one phone alert if they are away and includes the viewer link when
// configured. A background call returns the handoff ID for later checks.

import { removeCapture } from "./evidence.ts";
import { BROWSER_NAME } from "./front.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Challenge } from "./challenge.ts";
import { alert, alertFailureText, dataFile, isAway, readJson } from "./phone.ts";
import { rpc } from "./rpc.ts";
import { resolveTab, TAB, type Tool } from "./tools.ts";
import { rowsOf } from "./tabs-view.ts";

// An MCP client set up as README.md says gives up on a tool call at 130 s,
// and its agent hears nothing: on 10-05 a handoff on AWS's captcha page had
// not answered by then, so the agent never called again and the captcha ran
// out. So a call answers within its ms, at most LIMIT_MS, of its start,
// whatever finding the tab, the away probe, the alert, or the daemon still
// have under way; the 20 s left are for the MCP server's own steps around
// the call. Within a call, the daemon is asked in slices, so a user who
// walks away midway is alerted within a slice.
const LIMIT_MS = 110000;
const SLICE_MS = 15000;

// alert: true tells this call to send the alert; alerted is how it went.
// why is what the user is to do, as the call that started it said.
type Handed = { done: boolean; waitedMs: number; url?: string; title?: string; challenge?: Challenge; byItself?: true; joined?: true; alerted?: string; alert?: true; id?: number; why?: string; hint?: string };

// A picture of the page (in front by now), with one plain line under it.
async function alertUser(tab: number, h: Handed, end: number): Promise<string> {
  const site = h.url && URL.canParse(h.url) ? new URL(h.url).hostname.replace(/^www\./, "") : "a site";
  const [what, until] = h.challenge ? ["a check", "clear it"] : ["you", "are done"];
  const viewer = readJson(dataFile("screen-viewer.json"));
  const link = typeof viewer === "string" ? `\n\nopen your mac:\n${viewer}` : "";
  const line = `${process.env.BROWSER_HARNESS_AWAY === "1" ? "test of the bot-check alert: " : ""}${site} is waiting on ${what} in ${BROWSER_NAME.toLowerCase()} on your mac. the agent carries on by itself once you ${until}.${link}`;
  const picture = join(tmpdir(), `browser-harness-${tab}-${Date.now()}.png`);
  try {
    const shot = await rpc("shot", { tab, out: picture }).then(() => undefined, (e: Error) => e.message);
    // The call may have ended while the picture was being taken. Remove
    // that late picture, but do not start a phone send after the deadline.
    if (Date.now() >= end) return "not sent: the call ended before the picture arrived";
    await alert(line, shot ? undefined : picture);
    return shot ? `sent, without the picture: ${shot}` : "sent";
  } finally {
    await removeCapture(picture);
  }
}

// Each await shares one deadline, including finding the tab. When it wins,
// this call stops; only the daemon keeps watching the handoff. An alert
// already sending cannot be recalled, and its late outcome is not reported
// by a continuation: a CLI caller exits as soon as it prints the answer.
async function handoff(given: unknown, why: string | undefined, ms = 60000, until?: string, background = false, id?: number): Promise<Handed> {
  const start = Date.now();
  const end = start + Math.min(ms, LIMIT_MS);
  const expired = Symbol("handoff deadline");
  let timer: Timer | undefined;
  const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(expired), Math.max(0, end - Date.now())); });
  const beforeEnd = <T>(work: Promise<T>): Promise<T> => Promise.race([work, deadline]);
  let first: Handed | undefined;
  let h: Handed = { done: false, waitedMs: 0 };
  let heardAt = start;
  let lastAway: boolean | undefined;
  try {
    const tab = await beforeEnd(resolveTab(given, async () => rowsOf(await rpc("tabs"))));
    if (Date.now() < end) {
      const wait = async (o: { ms: number; away?: boolean; alerted?: string; id?: number; until?: string; background?: true }) => {
        h = (await beforeEnd(rpc("handoff_wait", { tab, ...(why === undefined ? {} : { why }), ...o }))) as Handed;
        heardAt = Date.now();
        return h;
      };
      // until and background go with the call that starts the handoff; the
      // later ones join it, and a background check names it by id
      first = await wait({ ms: 0, ...(until === undefined ? {} : { until }), ...(background ? { background: true } : {}), ...(id === undefined ? {} : { id }) });
      while (!h.done && Date.now() < end) {
        const alerted = h.alert ? await beforeEnd(alertUser(tab, h, end).catch((error: unknown) => `${alertFailureText(error)}; tell the user in your chat`)) : undefined;
        if (alerted !== undefined) h = { ...h, alerted };
        // A probe that fails reads as at the Mac: the notification is up either way.
        const away = alerted === undefined && h.alerted === undefined && (await beforeEnd(isAway().catch(() => false)));
        if (alerted === undefined && h.alerted === undefined) lastAway = away;
        const left = end - Date.now();
        if (left <= 0) break;
        await wait({ ms: background ? 0 : Math.min(SLICE_MS, left), away, id: first.id, ...(alerted === undefined ? {} : { alerted }) });
        // a background call stays only to send the alert it was asked to
        if (background && !h.alert) break;
      }
    }
  } catch (e) {
    if (e !== expired) throw e;
  } finally {
    clearTimeout(timer);
  }
  return answer({ ...h, waitedMs: h.waitedMs + (h.done ? 0 : Date.now() - heardAt), alerted: h.alerted ?? (lastAway === false ? "not sent: at the Mac" : "not sent yet") }, first, background);
}

// joined is this call's own (its later slices join its handoff too); alert
// passes only between it and the daemon, and so does id, but for a
// background call, whose agent checks back with it. alerted is always
// there: on 09-29 two handoffs that ran out said nothing of the user's
// phone, so the agent could not tell a user at the Mac from an alert that
// never went.
function answer(h: Handed, first: Handed | undefined, background: boolean): Handed {
  const out: Handed = { ...h, alerted: h.alerted ?? "not sent: at the Mac" };
  if (!background) delete out.id;
  delete out.alert;
  delete out.why;
  if (out.alerted === "sending") out.alerted = "sending; outcome not confirmed";
  if (!out.done) {
    out.hint = !background ? "call handoff again on the same tab"
      : h.id === undefined ? "call handoff with background again on the same tab"
      : `the user has the tab: go on with other steps, then call handoff with background and id ${h.id} on this tab to see whether he is done`;
  }
  if (!first?.joined) delete out.joined;
  return out;
}

export const HANDOFF_TOOLS: Record<string, Tool> = {
  handoff: {
    desc: "For a step only the user can do: a bot check (challenge in a result), Touch ID, a code off his card, consent. A passkey is not one: take the site's password way in. Shows him the tab and why, alerts his phone when away; returns when done; done: false: call again.",
    params: {
      tab: TAB,
      why: { type: "string", description: "what to do, for the notice" },
      ms: { type: "number", description: "default 60000, max 110000" },
      until: { type: "string", description: "text shown once done" },
      background: { type: "boolean", description: "return at once" },
      id: { type: "number", description: "check a background handoff" },
    },
    required: ["tab"],
    run: async (a) => {
      if (a.why !== undefined && typeof a.why !== "string") throw new Error("why must be a string");
      if (a.why === undefined && a.id === undefined) throw new Error("why must say what the user is to do");
      if (a.until !== undefined && typeof a.until !== "string") throw new Error("until must be text the page shows once the user is done");
      const ms = a.ms === undefined ? undefined : Number(a.ms);
      if (ms !== undefined && !Number.isFinite(ms)) throw new Error("ms must be a number");
      const id = a.id === undefined ? undefined : Number(a.id);
      if (id !== undefined && !Number.isInteger(id)) throw new Error("id must be the number a background handoff returned");
      return handoff(a.tab, a.why, ms, a.until, a.background === true, id);
    },
  },
};
