import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bridge } from "./bridge.ts";
import { afterStep, DRAFT_MS, outcome, refill, saveDraft, type Draft, type Look } from "./drafts.ts";
import { connect } from "./fake-safari.ts";
import * as phone from "./phone.ts";
import { keepSecret, tabSecrets } from "./redact.ts";
import { callTool } from "./tools.ts";

// Safari as the daemon sees it: the form a click sends on (formDraft's
// answer in content.js), each frame as draftFrame tells it (probe), the
// fields each look asked about, and the frames refill was sent to with the
// drafts each got. Each test keeps the harness's state files apart.
const TAB = 7;
const SITE = "https://apply.example";
let form: unknown = null;
let looks: unknown[] = [];
const asked: unknown[] = [];
const refills: { frame: unknown; drafts: Draft[] }[] = [];
const traffic: { op: string; ref: unknown; frame: unknown; options: unknown }[] = [];
const effects: { op: string; before?: string[][] }[] = [];
let oldContent: "initial" | "resume" | "uncertain" | undefined;
let lostDraftReply: "initial" | "resume" | undefined;
let refillAnswer: unknown;
const feature = (draftCheckpoint = true) => bridge.handleMessage(JSON.stringify({ op: "hello", draftCheckpoint }));
connect({
  send(data: string) {
    const { id, op, args } = JSON.parse(data) as { id: string; op: string; args: unknown[] };
    if (id === undefined) return;
    let value: unknown = { ok: true };
    if (op === "probe") {
      asked.push(args[2]);
      value = looks;
    } else if (op === "relay" && ["formDraft", "draftClick", "draftEnter", "click", "press"].includes(String(args[1]))) {
      const verb = String(args[1]);
      const [ref, options] = args[2] as [unknown, { draftToken?: string }?];
      traffic.push({ op: verb, ref, frame: args[4], options });
      if (verb === "formDraft") value = form;
      else if (verb === "draftClick" || verb === "draftEnter") {
        if (oldContent === "uncertain") {
          queueMicrotask(() => bridge.handleMessage(JSON.stringify({ id, error: `unknown op ${verb}`, failure: { code: "effect_unknown", effect: "possibly_effected" } })));
          return;
        }
        if (oldContent === (options?.draftToken ? "resume" : "initial")) {
          queueMicrotask(() => bridge.handleMessage(JSON.stringify({ id, error: `unknown op ${verb}` })));
          return;
        }
        if (lostDraftReply === (options?.draftToken ? "resume" : "initial")) {
          value = { ok: true, draftUnconfirmed: true, navigated: { url: `${SITE}/another` } };
        } else if (form && !options?.draftToken) {
          value = { draftOffer: { token: "fixture-offer", frame: 6, draft: form }, healed: { ref: "f6:2", now: "f6:3" } };
        } else effects.push({ op: verb, ...(options?.draftToken ? { before: existsSync(folder()) && statSync(folder()).isDirectory() ? names() : [] } : {}) });
      } else effects.push({ op: verb });
    } else if (args[1] === "refill") {
      const [drafts] = args[2] as [Draft[]];
      refills.push({ frame: args[4], drafts });
      value = refillAnswer ?? { filled: drafts[0].fields.length };
    }
    queueMicrotask(() => bridge.handleMessage(JSON.stringify({ id, value })));
  },
  close() {},
});

let home = "";
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "drafts-home-"));
  spyOn(phone, "dataFile").mockImplementation((name) => join(home, name));
});
afterEach(() => {
  mock.restore();
  feature(false);
  oldContent = undefined;
  lostDraftReply = undefined;
  refillAnswer = undefined;
  traffic.length = 0;
  effects.length = 0;
  form = null;
  looks = [];
  asked.length = 0;
  refills.length = 0;
  tabSecrets.clear();
  rmSync(home, { recursive: true, force: true });
});

// A text field as formDraft answers it, keyed as draftFields keys it.
const text = (name: string, value: string, facts: { type?: string; autocomplete?: string; label?: string } = {}) => ({
  key: `${JSON.stringify(["text", "name", name, ""])}#0`,
  type: "text",
  autocomplete: "",
  name,
  id: "",
  label: name,
  value,
  ...facts,
});
const radio = (name: string, value: string) => ({ key: `${JSON.stringify(["radio", "name", name, value])}#0`, type: "radio", autocomplete: "", name, id: "", label: value, checked: true });
const step = (fields: unknown[], final = false, origin = SITE, page = "/apply") => ({ final, form: "application", page, origin, fields });
const look = (facts: Partial<Look>): Look => ({ frame: 0, origin: SITE, page: "/apply", forms: ["application"], scopedDraft: true, present: 0, empty: 0, signIn: false, ...facts });
const folder = () => join(home, "form-drafts");
const sites = () => readdirSync(folder()).map((name) => JSON.parse(readFileSync(join(folder(), name), "utf8")) as { origin: string; drafts: Draft[] });
const names = () => sites().flatMap((s) => s.drafts.map((d) => d.fields.map((f) => f.name)));
const ERROR = { present: 3, empty: 3, alerts: "Something went wrong. Please try again." };

test("ordinary ref clicks and Enter each cost one page request and leave no draft", async () => {
  feature();
  await callTool("click", { tab: TAB, ref: "#details", noWaitAfter: true });
  await callTool("press", { tab: TAB, key: "Enter", noWaitAfter: true });
  expect(traffic.map(({ op }) => op)).toEqual(["draftClick", "draftEnter"]);
  expect(effects).toEqual([{ op: "draftClick" }, { op: "draftEnter" }]);
  expect(existsSync(folder())).toBe(false);
});

test("a prepared frame submission is delivered once, only after its scrubbed draft is on disk", async () => {
  feature();
  keepSecret(8, "private-fixture-value");
  form = step([text("first_name", "Ada"), text("last_name", "Lovelace"), text("internal_id", "private-fixture-value")]);
  const result = await callTool("click", { tab: TAB, ref: "f6:Submit", noWaitAfter: true });
  expect(traffic.map(({ op }) => op)).toEqual(["draftClick", "draftClick"]);
  expect(traffic[1]).toMatchObject({ ref: "Submit", frame: 6, options: { draftToken: "fixture-offer" } });
  expect(effects).toEqual([{ op: "draftClick", before: [["first_name", "last_name"]] }]);
  expect(result).toMatchObject({ ok: true, healed: { ref: "f6:2", now: "f6:3" } });
  expect(result).not.toHaveProperty("draftOffer");
});

test("a former content script explicitly declining the new verb still checkpoints before the existing action", async () => {
  feature();
  oldContent = "initial";
  form = step([text("first_name", "Ada"), text("last_name", "Lovelace")]);
  await callTool("click", { tab: TAB, ref: "Submit", noWaitAfter: true });
  expect(traffic.map(({ op }) => op)).toEqual(["draftClick", "formDraft", "click"]);
  expect(effects).toEqual([{ op: "click" }]);
  expect(names()).toEqual([["first_name", "last_name"]]);
});

test("an unwritable draft is reported alongside the existing click behavior", async () => {
  feature();
  form = step([text("first_name", "Ada"), text("last_name", "Lovelace")]);
  writeFileSync(folder(), "fixture blocks draft directory");
  expect(await callTool("click", { tab: TAB, ref: "Submit" })).toMatchObject({ ok: true, note: expect.stringContaining("were not saved") });
  expect(traffic.map(({ op }) => op)).toEqual(["draftClick", "draftClick"]);
  expect(effects).toEqual([{ op: "draftClick", before: [] }]);
});

test("a script replacement after preparation never falls back to an unbound click", async () => {
  feature();
  oldContent = "resume";
  form = step([text("first_name", "Ada"), text("last_name", "Lovelace")]);
  await expect(callTool("click", { tab: TAB, ref: "Submit" })).rejects.toThrow("unknown op draftClick");
  expect(traffic.map(({ op }) => op)).toEqual(["draftClick", "draftClick"]);
  expect(effects).toEqual([]);
  expect(names()).toEqual([["first_name", "last_name"]]);
});

test("a typed uncertain result never retries even when its wording matches an unsupported verb", async () => {
  feature();
  oldContent = "uncertain";
  await expect(callTool("click", { tab: TAB, ref: "Next" })).rejects.toMatchObject({ code: "effect_unknown", effect: "possibly_effected" });
  expect(traffic.map(({ op }) => op)).toEqual(["draftClick"]);
  expect(existsSync(folder())).toBe(false);
});

test("navigation without a confirmed submit keeps the prepared draft and reports that input is unconfirmed", async () => {
  feature();
  lostDraftReply = "resume";
  form = step([text("first_name", "Ada"), text("last_name", "Lovelace")], true);
  looks = [look({ url: `${SITE}/thanks`, title: "Application received" })];
  const result = await callTool("click", { tab: TAB, ref: "Submit" });
  expect(result).toMatchObject({ navigated: { url: `${SITE}/another` }, delivery: "unconfirmed", note: expect.stringContaining("before repeating") });
  expect(result).not.toHaveProperty("draftUnconfirmed");
  expect(effects).toEqual([]);
  expect(asked).toEqual([]);
  expect(names()).toEqual([["first_name", "last_name"]]);
});

test("a click that sends a form on keeps it for the user alone, no secret in it nor its page's address, and refill gives it back to its own site's frame", async () => {
  keepSecret(TAB, "m3mb3r-4471");
  keepSecret(8, "0th3r-t4b-k3y");
  form = step([
    text("first_name", "Ada"),
    text("last_name", "Lovelace"),
    text("email", "ada@example.com", { type: "email", autocomplete: "email" }),
    text("pw", "hunter2!", { type: "password" }),
    text("cardnumber", "4242 4242 4242 4242", { autocomplete: "cc-number" }),
    text("f7", "737", { label: "Security code" }),
    text("otp", "123456", { autocomplete: "one-time-code" }),
    text("applicantSSN", "078051120"),
    text("notes", "my number is 078-05-1120"),
    text("reference", "4111 1111 1111 1111"),
    text("member_id", "m3mb3r-4471"),
    text("partner", "0th3r-t4b-k3y"),
  ], false, SITE, "/apply?invite=1nv1t3-t0k3n");
  looks = [look({ page: "/apply?invite=1nv1t3-t0k3n", ...ERROR })];
  expect(await callTool("click", { tab: TAB, ref: 9 })).toMatchObject({ ok: true, note: expect.stringContaining("refill puts back") });

  const [name] = readdirSync(folder());
  expect([statSync(folder()).mode & 0o777, statSync(join(folder(), name)).mode & 0o777]).toEqual([0o700, 0o600]);
  const body = readFileSync(join(folder(), name), "utf8");
  for (const secret of ["hunter2!", "4242 4242", "078051120", "078-05-1120", "4111 1111", "m3mb3r-4471", "0th3r-t4b-k3y", '"737"', '"123456"', "1nv1t3-t0k3n"]) expect(body).not.toContain(secret);
  expect(names()).toEqual([["first_name", "last_name", "email"]]);

  looks = [look({ page: "/apply?invite=1nv1t3-t0k3n" }), look({ frame: 3, origin: "https://evil.example", page: "/apply?invite=1nv1t3-t0k3n" })];
  expect(await callTool("refill", { tab: TAB })).toMatchObject({ ok: true, filled: 3 });
  expect(refills.map((r) => [r.frame, r.drafts.flatMap((d) => d.fields.map((f) => ("value" in f ? f.value : f.checked)))])).toEqual([[0, ["Ada", "Lovelace", "ada@example.com"]]]);
});

test("a draft is gone a day after its last save: refill finds none, and no file of it is left", async () => {
  const at = Date.now();
  await saveDraft(TAB, step([text("first_name", "Ada"), text("last_name", "Lovelace")]), at);
  looks = [look({})];
  expect(await refill(TAB, at + DRAFT_MS - 1)).toMatchObject({ ok: true, filled: 2 });
  await saveDraft(TAB, step([text("first_name", "Grace"), text("last_name", "Hopper")], false, "https://other.example"), at + DRAFT_MS);
  expect(sites().map((s) => s.origin)).toEqual(["https://other.example"]);
  await expect(refill(TAB, at + DRAFT_MS)).rejects.toThrow(`nothing to refill: no form on this page of ${SITE} was saved in the last day`);
});

test("refill deletes a future-dated draft after the clock moved backwards", async () => {
  const at = Date.now();
  await saveDraft(TAB, step([text("first_name", "Ada"), text("last_name", "Lovelace")]), at);
  looks = [look({})];
  await expect(refill(TAB, at - 1)).rejects.toThrow("nothing to refill");
  expect(readdirSync(folder())).toEqual([]);
});

test("a form's last step that went through deletes its draft; one the page sent back emptied keeps it", async () => {
  form = step([text("first_name", "Ada"), text("last_name", "Lovelace")]);
  await callTool("click", { tab: TAB, ref: "Next" });
  form = step([text("cover", "I build engines."), text("referrer", "Babbage")], true);
  looks = [look(ERROR)];
  expect(await callTool("click", { tab: TAB, ref: "Submit" })).toMatchObject({ note: expect.stringContaining("refill puts back") });
  expect(names()).toEqual([["first_name", "last_name", "cover", "referrer"]]);
  looks = [look({ url: `${SITE}/thanks`, title: "Application received", text: "Thank you. We received your application." })];
  expect(await callTool("click", { tab: TAB, ref: "Submit" })).not.toHaveProperty("note");
  expect(readdirSync(folder())).toEqual([]);
});

test("a completed submission leaves a newer draft from the same millisecond available to refill", async () => {
  const at = Date.now();
  const first = await saveDraft(TAB, step([text("first_name", "Ada"), text("last_name", "Lovelace")], true), at);
  if (!first || "unsaved" in first) throw new Error("fixture did not save the first draft");
  const result = Promise.withResolvers<Look[]>();
  spyOn(bridge, "request").mockImplementationOnce(() => result.promise);
  const completed = afterStep(TAB, first, { ok: true });
  await saveDraft(TAB + 1, step([text("first_name", "Grace"), text("last_name", "Hopper")]), at);
  result.resolve([look({ url: `${SITE}/thanks`, title: "Application received" })]);
  expect(await completed).toEqual({ ok: true });
  looks = [look({})];
  expect(await refill(TAB + 1)).toMatchObject({ filled: 2 });
  expect(refills[0].drafts[0].fields).toMatchObject([{ value: "Grace" }, { value: "Hopper" }]);
});

test("a later step adds to its form's draft, and a newer radio choice replaces the older", async () => {
  const at = Date.now();
  await saveDraft(TAB, step([text("first_name", "Ada"), text("last_name", "Lovelace"), radio("contact", "email")]), at);
  await saveDraft(TAB, step([text("first_name", "Ada"), text("last_name", "Lovelace"), radio("contact", "phone")]), at + 1);
  await saveDraft(TAB, step([text("cover", "I build engines.")], true), at + 2);
  expect(sites().map((s) => s.drafts.map((d) => d.fields.map((f) => f.label)))).toEqual([[["first_name", "last_name", "phone", "cover"]]]);
});

// One job board holds every company's application, each form with the
// same id and fields (11-11 review).
test("a draft goes back only to the page its form was on: another company's application on the same site gets none of it", async () => {
  const BOARD = "https://boards.example";
  form = step([text("first_name", "Ada"), text("last_name", "Lovelace"), text("cover_letter", "Dear Acme team")], true, BOARD, "/acme/jobs/1");
  looks = [look({ origin: BOARD, page: "/acme/jobs/1", ...ERROR })];
  await callTool("click", { tab: TAB, ref: "Submit" });
  form = step([text("first_name", "Ada"), text("last_name", "Lovelace")], true, BOARD, "/globex/jobs/2");
  looks = [look({ origin: BOARD, page: "/globex/jobs/2", ...ERROR, present: 2, empty: 2 })];
  await callTool("click", { tab: TAB, ref: "Submit" });
  expect(await callTool("refill", { tab: TAB })).toMatchObject({ ok: true, filled: 2 });
  expect(refills.flatMap((r) => r.drafts.flatMap((d) => d.fields.map((f) => f.name)))).toEqual(["first_name", "last_name"]);
  looks = [look({ origin: BOARD, page: "/initech/jobs/3" })];
  await expect(callTool("refill", { tab: TAB })).rejects.toThrow(`nothing to refill: no form on this page of ${BOARD} was saved in the last day`);
});

test("refill refuses when more than one frame shows the same saved form", async () => {
  await saveDraft(TAB, step([text("first_name", "Ada"), text("last_name", "Sample")]));
  looks = [look({ frame: 4 }), look({ frame: 5 })];
  await expect(refill(TAB)).rejects.toThrow("nothing to refill");
  expect(refills).toEqual([]);
});

test.each([true, false])("a final click does not delete its draft on an inconclusive same-page look (scoped: %s)", async (scopedDraft) => {
  form = step([text("first_name", "Ada"), text("last_name", "Sample")], true);
  looks = [look({ scopedDraft })];
  await callTool("click", { tab: TAB, ref: "Submit" });
  expect(names()).toEqual([["first_name", "last_name"]]);
});

test("a click on a form that keeps no draft looks at nothing and deletes nothing, and a last step that went through deletes its own form's draft alone", async () => {
  await saveDraft(8, step([text("order", "A-1"), text("reason", "too big")], false, SITE, "/returns"));
  form = step([text("name", "Ada"), text("street", "1 Analytical Way")], true, SITE, "/checkout");
  looks = [look({ page: "/checkout", ...ERROR })];
  await callTool("click", { tab: TAB, ref: "Place order" });
  form = { ...step([text("coupon", "SAVE10")], true, SITE, "/checkout"), form: "coupon" };
  looks = [look({ url: `${SITE}/checkout`, title: "Checkout" })];
  asked.length = 0;
  await callTool("click", { tab: TAB, ref: "Apply" });
  expect(asked).toEqual([]);
  expect(names()).toEqual([["name", "street"], ["order", "reason"]]);
  form = step([text("name", "Ada"), text("street", "1 Analytical Way")], true, SITE, "/checkout");
  looks = [look({ url: `${SITE}/thanks`, title: "Order confirmed" })];
  await callTool("click", { tab: TAB, ref: "Place order" });
  expect(asked).toEqual([{ form: "application", keys: [text("name", "").key, text("street", "").key] }]);
  expect(names()).toEqual([["order", "reason"]]);
});

test("however many clicks go into a form's draft, it keeps every field whole, past 30,000 characters, each in its place with its last value", async () => {
  const at = Date.now();
  const long = (c: string) => `${c}.`.repeat(2500);
  await saveDraft(TAB, step([text("a", long("a")), text("b", long("b"))]), at);
  await saveDraft(TAB, step([text("c", long("c")), text("d", long("d"))]), at + 1);
  await saveDraft(TAB, step([text("e", long("e")), text("a", long("n")), text("f", long("f")), text("g", long("g"))]), at + 2);
  for (let c = 0; c < 3; c++) await saveDraft(TAB, step(Array.from({ length: 20 }, (_, i) => text(`c${c}f${i}`, "a.".repeat(2000)))), at + 3 + c);
  const fields = sites()[0].drafts[0].fields;
  expect(fields.slice(0, 7).map((f) => ("value" in f ? `${f.name}=${String(f.value)[0]}` : f.name))).toEqual(["a=n", "b=b", "c=c", "d=d", "e=e", "f=f", "g=g"]);
  expect(fields).toHaveLength(67);
  expect(fields.reduce((n, f) => n + ("value" in f ? [f.value].flat().join("").length : 0), 0)).toBe(7 * 5000 + 60 * 4000);
});

test("a draft keeps every field, a value past 5,000 characters, a label past 80, and every form of a site saved that day", async () => {
  const at = Date.now();
  const letter = "Dear hiring team, ".repeat(400);
  const label = "Tell us why you want this job, in as much detail as you need to make the case. ".repeat(2);
  await saveDraft(TAB, step([text("name", "Ada"), text("cover_letter", letter, { label })], false, SITE, "/letter"), at);
  await saveDraft(TAB, step(Array.from({ length: 150 }, (_, i) => text(`x${i}`, "v")), false, SITE, "/many"), at + 1);
  await saveDraft(TAB, step(Array.from({ length: 100 }, (_, i) => text(`y${i}`, "v")), false, SITE, "/many"), at + 2);
  for (let p = 0; p < 10; p++) await saveDraft(TAB, step([text("a", "1"), text("b", "2")], false, SITE, `/step${p}`), at + 3 + p);
  const drafts = sites()[0].drafts;
  expect(drafts).toHaveLength(12);
  const letterDraft = drafts.find((d) => d.fields.some((f) => f.name === "cover_letter"));
  expect(letterDraft?.fields[1]).toMatchObject({ value: letter, label });
  expect(drafts.find((d) => d.fields.length > 2)?.fields.map((f) => f.name)).toEqual([...Array.from({ length: 150 }, (_, i) => `x${i}`), ...Array.from({ length: 100 }, (_, i) => `y${i}`)]);
});

test("a refill that finds none of the saved fields names every one of them", async () => {
  form = step(Array.from({ length: 8 }, (_, i) => text(`f${i}`, "v")));
  await callTool("click", { tab: TAB, ref: "Submit", noWaitAfter: true });
  looks = [look({})];
  const fields = Array.from({ length: 8 }, (_, i) => `f${i}`);
  refillAnswer = { filled: 0, missing: fields };
  await expect(refill(TAB)).rejects.toThrow(`none of the saved fields (${fields.join(", ")}) is on the page`);
});

// What the look after a click makes of the page: only "sent" on a last
// step deletes its draft, and only "emptied", "signIn", and "error" offer
// refill.
test.each([
  ["the form back with its fields empty and an error said", "emptied", [look(ERROR)]],
  ["a contact form that empties itself once sent", "sent", [look({ present: 2, empty: 2, alerts: "Thank you, your message was sent." })]],
  ["the form still holding its text", "kept", [look({ present: 3, empty: 0, alerts: "Please enter a valid phone number." })]],
  ["a sign-in page", "signIn", [look({ signIn: true, url: `${SITE}/login`, title: "Sign in" })]],
  ["an error page", "error", [look({ url: `${SITE}/apply`, title: "Error 500", text: "Internal Server Error" })]],
  ["the next page", "sent", [look({ url: `${SITE}/done`, title: "Application received" })]],
  ["no look at the top page", "unseen", [look({ frame: 2, present: 3, empty: 3 })]],
] as [string, string, Look[]][])("%s reads %s", (_name, want, frames) => {
  expect(outcome(frames, SITE)).toBe(want);
});
