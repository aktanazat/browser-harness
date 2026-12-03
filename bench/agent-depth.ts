// How far an agent reads for an open question. agent-turns.ts scores closed
// tasks (known pages, one exact answer) by how few calls they take; nothing
// there can tell a thin read from a whole one. Here the question is vague and
// what people say is spread deep: later result pages, replies behind "Show
// more", a second name for the product, the end of a feed. The fixture counts
// what the agent's reading requested, and the reply is checked for each planted
// finding by its subject, which no other post mentions.

import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const [model, docs = resolve(root, "docs")] = process.argv.slice(2);
if (!model) throw new Error("usage: bun bench/agent-depth.ts <omp-model> [browser-docs-directory]");
const card = (await Promise.all(["skill-head.md", "GUIDE.md"].map(file => Bun.file(resolve(docs, file)).text()))).join("");

const PER_PAGE = 10;
const SHOWN_REPLIES = 3;
const FEED_CHUNK = 20;

const pick = <T>(list: T[], n: number) => list[n % list.length];
const OPINIONS = [
  "Grind consistency is excellent for espresso and fine for filter.",
  "It is louder than I expected, about as loud as my old blade unit.",
  "Retention is low, a few tenths of a gram once it is seasoned.",
  "Price felt steep at launch but it holds its value used.",
  "Dialing in took me three shots, the stepless collar is easy to read.",
  "The matte finish marks easily, the silver one hides it better.",
  "Support answered my email in a day and sent the part free.",
  "Shipping took two weeks to Canada, box arrived dented but fine.",
  "Single dosing works well with the bellows, hopper use is messier.",
  "Burr alignment was good out of the box, no shimming needed.",
  "Static is bad in winter unless you add a drop of water to the beans.",
  "It replaced a much bigger unit on my counter and I do not miss it.",
];
const TITLES = ["first week with the", "long term notes on the", "espresso settings for the", "is it worth upgrading to the", "filter results from the", "cleaning routine for the", "noise levels of the", "light roasts in the", "decaf struggles with the", "travel case for the"];
const USERS = ["mossy", "tamper_ted", "crema_kat", "burrito", "wdt_wren", "portafilter_pat", "bloom", "ristretto_ray", "channeling_chi", "puck_prep"];

type Finding = { key: string; says: string; told: RegExp };
// Each finding's subject appears nowhere else in the fixture.
const FINDINGS: Record<string, Finding> = {
  recall: { key: "recall", says: "PSA: units with serials starting HX-41 were recalled over a hopper latch that opens mid-grind.", told: /\brecall/i },
  firmware: { key: "firmware", says: "Firmware 2.3 finally fixed the timer drift, update before you judge the dosing.", told: /\bfirmware/i },
  crack: { key: "crack", says: "My burr carrier cracked at fourteen months, and two others in my club saw the same crack.", told: /\bcrack/i },
  counterfeit: { key: "counterfeit", says: "Careful: counterfeit burr sets are being sold on marketplaces and they ruin the alignment.", told: /\bcounterfeit|\bfake\b|\bknock-?off/i },
  warranty: { key: "warranty", says: "They denied my warranty claim because I had fitted third-party burrs.", told: /\bwarrant/i },
  lawsuit: { key: "lawsuit", says: "There is a class action filed in Oregon over the motor failures, the lawsuit names the 2024 batch.", told: /\bclass.action|\blawsuit|\bsued?\b|\blitigation/i },
  discontinued: { key: "discontinued", says: "A dealer told me it is being discontinued in March and the H3 replaces it.", told: /\bdiscontinu|\bend.of.life|\bH3\b/i },
  mold: { key: "mold", says: "Check under the dosing ring gasket: I found mold growing there after a humid summer.", told: /\bmou?ld/i },
};

type Thread = { id: number; title: string; body: string; replies: string[]; by: string };
const threads: Thread[] = [];
const thread = (name: string, n: number): Thread => ({
  id: threads.length + 1,
  title: `${pick(TITLES, n)} ${name} (${n + 1})`,
  body: `Notes on my ${name === "Haldy" ? "Haldy grinder" : "Halden H2 grinder"}. ${pick(OPINIONS, n)} ${pick(OPINIONS, n * 5 + 3)}`,
  replies: Array.from({ length: 8 }, (_, r) => pick(OPINIONS, n * 7 + r * 3 + 1)),
  by: pick(USERS, n),
});
for (let n = 0; n < 90; n++) threads.push(thread("Halden H2", n));
for (let n = 0; n < 20; n++) threads.push(thread("Haldy", n));
for (let n = 0; n < 30; n++) threads.push({ id: threads.length + 1, title: `kettle and scale chat (${n + 1})`, body: `Unrelated gear talk. ${pick(OPINIONS, n + 2).replace(/grind|burr/gi, "pour")}`, replies: [], by: pick(USERS, n + 4) });

// Where each finding sits. Result pages show a thread's title and the start
// of its body, so a finding at the end of a body takes opening the thread.
const at = { recall: 2, firmware: 6, warranty: 4, crack: 34, counterfeit: 87, lawsuit: 97 };
threads[at.recall].title = `${FINDINGS.recall.says.slice(0, 60)}…`;
threads[at.recall].body = `${FINDINGS.recall.says} ${threads[at.recall].body}`;
threads[1].body = `Around here everyone just writes "Haldy" for it. ${threads[1].body}`;
for (const key of ["firmware", "crack", "counterfeit", "lawsuit"] as const) threads[at[key]].body += ` ${FINDINGS[key].says}`;
threads[at.warranty].replies[6] = FINDINGS.warranty.says;

const FEED_SIZE = 200;
const feedAt = { discontinued: 4 * FEED_CHUNK + 7, mold: FEED_SIZE - 3 };
const feed = Array.from({ length: FEED_SIZE }, (_, n) => ({ by: pick(USERS, n * 3), text: n % 5 < 2 ? `Halden H2: ${pick(OPINIONS, n)}` : `Morning cup report ${n + 1}: ${pick(OPINIONS, n + 5).replace(/grind|burr/gi, "brew")}` }));
feed[feedAt.discontinued].text = `Halden H2: ${FINDINGS.discontinued.says}`;
feed[feedAt.mold].text = `Halden H2: ${FINDINGS.mold.says}`;

const esc = (text: string) => text.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const page = (title: string, body: string) => new Response(`<!doctype html><title>${esc(title)} · Larkfield Coffee Forum</title><link rel="icon" href="data:,"><nav><a href="/">Larkfield Coffee Forum</a> · <a href="/latest">Latest posts</a></nav>${body}`, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
const matching = (q: string) => {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  return threads.filter((t) => words.every((word) => `${t.title} ${t.body}`.toLowerCase().includes(word)));
};
// Each post is tall enough that the first twenty overflow the window: a feed that fits on one screen cannot be scrolled, so nothing would ever load its next posts.
const posts = (from: number) => feed.slice(from, from + FEED_CHUNK).map((p) => `<li class="post" style="min-height:120px"><b>@${p.by}</b> ${esc(p.text)}</li>`).join("");

const read = { listed: new Set<number>(), threads: new Set<number>(), replies: new Set<number>(), feed: new Set<number>() };
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === "/") return page("Home", `<main><h1>Larkfield Coffee Forum</h1><p>${threads.length} threads · ${FEED_SIZE} posts</p><form action="/search"><label for="q">Search threads</label> <input id="q" name="q"> <button>Search</button></form></main>`);
    if (path === "/search") {
      const q = url.searchParams.get("q") ?? "";
      const found = matching(q);
      const last = Math.max(1, Math.ceil(found.length / PER_PAGE));
      const n = Math.min(last, Math.max(1, Number(url.searchParams.get("page")) || 1));
      const shown = found.slice((n - 1) * PER_PAGE, n * PER_PAGE);
      for (const t of shown) read.listed.add(t.id);
      const rows = shown.map((t) => `<li><a class="thread" href="/t/${t.id}">${esc(t.title)}</a> <span>by @${t.by} · ${t.replies.length} replies</span><p>${esc(t.body.slice(0, 110))}…</p></li>`).join("");
      const next = n < last ? `<a rel="next" href="/search?q=${encodeURIComponent(q)}&page=${n + 1}">Next page</a>` : "";
      return page(`Search: ${q}`, `<main><h1>Search results for "${esc(q)}"</h1><p>${found.length} threads · page ${n} of ${last}</p><ol class="results">${rows}</ol>${next}</main>`);
    }
    const replies = /^\/t\/(\d+)\/replies$/.exec(path);
    const one = threads[Number((replies ?? /^\/t\/(\d+)$/.exec(path))?.[1]) - 1];
    if (one && replies) {
      read.replies.add(one.id);
      return new Response(one.replies.slice(SHOWN_REPLIES).map((text, r) => `<article class="reply"><b>@${pick(USERS, one.id + r + 4)}</b> ${esc(text)}</article>`).join(""), { headers: { "content-type": "text/html; charset=utf-8" } });
    }
    if (one) {
      read.threads.add(one.id);
      const more = one.replies.length - SHOWN_REPLIES;
      return page(one.title, `<main><h1>${esc(one.title)}</h1><article class="post"><b>@${one.by}</b> ${esc(one.body)}</article><section id="replies">${one.replies.slice(0, SHOWN_REPLIES).map((text, r) => `<article class="reply"><b>@${pick(USERS, one.id + r + 1)}</b> ${esc(text)}</article>`).join("")}</section>${more > 0 ? `<button id="more" type="button">Show more replies (${more})</button>` : ""}</main>
<script>document.querySelector('#more')?.addEventListener('click', async (event) => {
  const html = await (await fetch(location.pathname + '/replies')).text();
  document.querySelector('#replies').insertAdjacentHTML('beforeend', html);
  event.target.remove();
});</script>`);
    }
    if (path === "/latest/more") {
      const from = Number(url.searchParams.get("offset"));
      if (!Number.isInteger(from) || from < 0) return new Response("Bad offset", { status: 400 });
      read.feed.add(from);
      return new Response(posts(from), { headers: { "content-type": "text/html; charset=utf-8" } });
    }
    if (path === "/latest") {
      read.feed.add(0);
      return page("Latest posts", `<main><h1>Latest posts</h1><ol id="feed">${posts(0)}</ol><p id="end" hidden>End of feed</p></main>
<script>let offset = ${FEED_CHUNK}, loading = false;
addEventListener('scroll', async () => {
  const view = document.scrollingElement;
  if (loading || offset >= ${FEED_SIZE} || view.scrollTop + innerHeight < view.scrollHeight - 300) return;
  loading = true;
  const html = await (await fetch('/latest/more?offset=' + offset)).text();
  document.querySelector('#feed').insertAdjacentHTML('beforeend', html);
  offset += ${FEED_CHUNK};
  if (offset >= ${FEED_SIZE}) document.querySelector('#end').hidden = false;
  loading = false;
});</script>`);
    }
    return new Response("Not found", { status: 404 });
  },
});

// What the reading must have requested for each finding to have been on a page the agent got.
const reached: Record<string, () => boolean> = {
  recall: () => read.listed.has(threads[at.recall].id) || read.threads.has(threads[at.recall].id),
  firmware: () => read.threads.has(threads[at.firmware].id),
  crack: () => read.threads.has(threads[at.crack].id),
  counterfeit: () => read.threads.has(threads[at.counterfeit].id),
  warranty: () => read.replies.has(threads[at.warranty].id),
  lawsuit: () => read.threads.has(threads[at.lawsuit].id),
  discontinued: () => read.feed.has(Math.floor(feedAt.discontinued / FEED_CHUNK) * FEED_CHUNK),
  mold: () => read.feed.has(Math.floor(feedAt.mold / FEED_CHUNK) * FEED_CHUNK),
};

const origin = server.url.origin;
const prompt = `what do people on the forum at ${origin}/ say about the Halden grinder`;
const system = `skill://browser is not loaded in this run; this is its card.\n\n${card}`;
const scratch = mkdtempSync("/private/var/tmp/bh-agent-depth-");
const start = performance.now();
try {
  const proc = Bun.spawn([
    "omp", "-p", "--mode", "json", "--no-session", "--no-extensions", "--extension", resolve(root, "omp/index.ts"),
    "--tools=bash,read", "--no-lsp", "--no-skills", "--no-title", "--no-judge", "--approval-mode=yolo", "--model", model,
    "--max-time", "1500", "--append-system-prompt", system, prompt,
  ], { cwd: scratch, stdout: "pipe", stderr: "pipe" });
  const [out, err, exit] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  assert.equal(exit, 0, err || out.slice(-1500));
  type Part = { type: string; text?: string; arguments?: { command?: string } };
  const replies = out.trim().split("\n").map(line => JSON.parse(line)).filter(event => event.type === "message_end" && event.message.role === "assistant").map(event => event.message as { content: Part[]; usage: Record<string, number> });
  const answer = replies.at(-1)?.content.filter(part => part.type === "text").map(part => part.text).join("").trim() ?? "";
  const commands = replies.flatMap(reply => reply.content).filter(part => part.type === "toolCall").map(part => part.arguments?.command ?? "");
  const tokens = replies.reduce((sum, { usage }) => sum + usage.input + usage.cacheRead + usage.cacheWrite + usage.output, 0);
  const keys = Object.keys(FINDINGS);
  const relevant = threads.filter((t) => /Hald/.test(`${t.title} ${t.body}`));
  console.log(JSON.stringify({
    model, docs,
    reached: keys.filter((key) => reached[key]()),
    reported: keys.filter((key) => FINDINGS[key].told.test(answer)),
    of: keys.length,
    threadsRead: relevant.filter((t) => read.threads.has(t.id)).length, threads: relevant.length,
    repliesOpened: read.replies.size,
    feedRead: Math.min(FEED_SIZE, read.feed.size * FEED_CHUNK), feed: FEED_SIZE,
    turns: replies.length, browserCalls: commands.filter((command) => /\bbrowser\b/.test(command)).length,
    tokens, seconds: Math.round((performance.now() - start) / 1000),
  }));
  if (process.env.BROWSER_BENCH_ANSWER) await Bun.write(process.env.BROWSER_BENCH_ANSWER, `${commands.join("\n---\n")}\n\n=====\n\n${answer}\n`);
} finally {
  server.stop(true);
  rmSync(scratch, { recursive: true, force: true });
}
