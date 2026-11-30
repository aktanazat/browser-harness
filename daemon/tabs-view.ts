// Scoped callers see their own tabs and a sparse front-tab row. A site
// filter or all: true never shows another tab's query or fragment.

import { currentTask, tabInventory } from "./owner.ts";
import { siteHost } from "./notes.ts";
import { isSpacePage, windowOwners } from "./spaces.ts";
import type { TabInfo } from "./tools.ts";

export type TabList = { tabs: TabInfo[]; note?: string };
export type LearnableTab = { openedAt: number; token: string };
export type LearningAdmission = { state: "owned"; tab: number; learning?: LearnableTab } | { state: "unanswered" } | { state: "unowned" };
export type TabMetadata = { requested: number } & (
  { state: "open"; tab: TabInfo; full: boolean } | { state: "closed" } | { state: "unanswered" }
);

// The rows of a tabs answer, for a caller that lists through the daemon's
// RPC port (input.ts, handoff.ts, fill.ts, the CLI).
export function rowsOf(listed: unknown): TabInfo[] {
  if (!listed || typeof listed !== "object" || !("tabs" in listed) || !Array.isArray(listed.tabs)) throw new Error("the daemon answered tabs without a tabs list: it runs an older harness than this caller; run browser daemon install to start the current one");
  return listed.tabs;
}

function listed(tabs: TabInfo[], ...notes: (string | undefined)[]): TabList {
  const note = notes.filter((n) => n !== undefined).join("; ");
  return note === "" ? { tabs } : { tabs, note };
}

// owners: whose each background tab the harness opened is (tools.ts).
export function tabsView(tabs: TabInfo[], owners: Map<number, number | undefined>, a: Record<string, unknown>): TabList {
  const site = typeof a.host === "string" && a.host !== "" ? siteHost(a.host) : undefined;
  const onSite = (t: TabInfo) => {
    const host = URL.parse(t.url ?? "")?.hostname.toLowerCase().replace(/^www\./, "") ?? "";
    return site === undefined || host === site || host.endsWith(`.${site}`);
  };
  // A listing whose look at Safari's windows did not finish within 2.5 s
  // marks each row partial and names no front tab (background.js), which is
  // not the user having none.
  const unsure = tabs.some((t) => typeof t.partial === "string") ? "Safari did not say which tab is in front within 2.5 s; call tabs again to see it" : undefined;
  const { owner: me, terminal } = tabInventory();
  if (terminal) return listed(tabs.filter(onSite), unsure);

  // A tab the harness opened is its opener's wherever it is; any other tab
  // is the agent's whose window holds it, and the user's outside them.
  const windows = windowOwners(currentTask());
  const whose = (t: TabInfo): "mine" | "his" | "other" => {
    if (owners.has(t.id)) return me !== undefined && owners.get(t.id) === me ? "mine" : "other";
    if (t.windowId !== undefined && windows.has(t.windowId)) return me !== undefined && windows.get(t.windowId) === me ? "mine" : "other";
    return isSpacePage(t) ? "other" : "his";
  };
  if (a.all === true) return listed(tabs.filter(onSite).map((t) => (whose(t) === "mine" ? t : cutTabAddress(t))), unsure);
  if (site !== undefined) return listed(tabs.filter((t) => whose(t) === "his" && onSite(t)).map(cutTabAddress), unsure);

  const mine = tabs.filter((t) => whose(t) === "mine" && !isSpacePage(t));
  const front = tabs.find((t) => t.front && whose(t) !== "mine");
  // his tabs besides the front one, which the list shows
  const others = tabs.filter((t) => whose(t) === "his" && t.id !== front?.id).length;
  return listed(
    [...mine, ...(front ? [{ id: front.id, windowId: front.windowId, active: true, front: true }] : [])],
    others > 0 ? `the user has ${others} other tab${others === 1 ? "" : "s"}; pass host: "github.com" (CLI --site github.com) to see those on a site, or all: true` : undefined,
    unsure,
  );
}

// A tab with its address cut to origin and path: no query, no fragment.
export function cutTabAddress(t: TabInfo): TabInfo {
  const u = URL.parse(t.url ?? "");
  if (!u) return { ...t, url: undefined };
  return { ...t, url: u.protocol === "http:" || u.protocol === "https:" ? u.origin + u.pathname : `${u.protocol}…` };
}
