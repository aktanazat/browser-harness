import { afterEach, expect, mock, setSystemTime, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { bridge } from "./bridge.ts";
import { captureFixture, connect } from "./fake-safari.ts";
import { failureOf, HarnessError } from "./failures.ts";
import { runAs } from "./owner.ts";
import { Passwords, passwords } from "./passwords.ts";
import { tabSecrets } from "./redact.ts";
import { callTool } from "./tools.ts";
import type { ChangeAccount, ChangeOutcome, Vault } from "./vault.ts";

// Passwords stay in the vault and the document, not in tool replies.

const SECRET = "correct horse battery staple";
// RFC 6238's SHA-1 key ("12345678901234567890") and its 8-digit code at
// 59 s, the time the code tests set.
const OTPAUTH = "otpauth://totp/Example:aktan@example.com?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&digits=8&issuer=Example";
const OTP = "94287082";
const T59 = new Date(59_000);
const SITE = "login.example.com";
const USER = "aktan@example.com";

type Kept = { username: string; password: string; otpauth?: string };

// The vault (vault.ts) as a map from host to the logins kept there. As
// there, keeping a login again replaces what it names and leaves its
// verification-code key be. It keeps USER's login on SITE, with its code
// key, unless a test hands in others.
function memoryVault(logins: Record<string, Kept[]> = { [SITE]: [{ username: USER, password: SECRET, otpauth: OTPAUTH }] }) {
  const kept = new Map(Object.entries(logins));
  const proposals = new Map<string, ChangeAccount & { password: string }>();
  const vault: Vault = {
    logins: async (host) => (kept.get(host) ?? []).map((l) => ({ ...l, host })),
    keep: async (logins) => {
      for (const { host, ...login } of logins) {
        const was = kept.get(host) ?? [];
        const old = was.find((l) => l.username === login.username);
        kept.set(host, [...was.filter((l) => l !== old), { ...old, ...login }]);
      }
    },
    setAuthenticator: async (host, username, uri, replace) => {
      const login = kept.get(host)?.find((item) => item.username === username);
      if (!login) throw new Error("the QR names a different account than the logins kept for this site; no key was kept");
      if (login.otpauth !== undefined && !replace) throw new Error(`the vault already keeps a verification-code key for ${username} on ${host}, so the new one was not kept`);
      login.otpauth = uri;
    },
    ready: async () => {},
    health: async () => ({ ok: true, detail: "kept in memory" }),
    copies: async (username, password) => [...kept].flatMap(([host, logins]) => (logins.some((l) => l.username === username && l.password === password) ? [host] : [])).sort(),
    stage: async (id, account, _previous, password) => { proposals.set(id, { ...account, password }); },
    discardChange: async (id) => { proposals.delete(id); },
    proposedChange: async (id) => {
      const pending = proposals.get(id);
      if (!pending) throw new Error("no pending password change");
      const { password: _, ...account } = pending;
      return account;
    },
    confirmChange: async (id) => {
      const pending = proposals.get(id);
      if (!pending) throw new Error("no pending password change");
      await vault.keep(pending.hosts.map((host) => ({ host, username: pending.username, password: pending.password })));
      proposals.delete(id);
    },
  };
  return { kept, vault, proposals };
}

const scratch = (vault = memoryVault().vault) => new Passwords({ vault });


// The Safari tab: a page whose sign-in form (in the top page, or in an
// embedded frame from another site, as Apple's is) records what was typed.
// Its change-password form has an empty current-password field, unless
// current is "none", and two new-password fields, which allow
// form.maxLength characters when given. A page that asks how to send a code
// before it shows a field offers form.methods.
// As in the content script, a fill lands only when sent to the frame that
// holds the form, for the site that frame is on. A form that submits itself
// once filled takes the page away before it can answer, so the extension
// answers where the page went instead (act in background.js).
function fakeTab(url: string, form: { frame: number; url: string; document?: string; maxLength?: number; rules?: string; current?: "none"; methods?: string[]; fresh?: number; outcome?: ChangeOutcome } = { frame: 0, url }, navigated?: { url: string; title: string }) {
  const page: { username?: string; password?: string; code?: string; current?: string; fresh?: string } = {};
  connect({
    send(data: string) {
      const { id, op: outer, args } = JSON.parse(data);
      const answer = (reply: { value: unknown } | { error: string }) => queueMicrotask(() => bridge.handleMessage(JSON.stringify({ id, ...reply })));
      if (outer === "probe") {
        const holds = args[1] === "login" ? { username: true, password: true }
          : args[1] === "change" ? { fresh: form.fresh ?? 2, changeReceipt: true, outcome: form.outcome, ...(form.current === "none" ? {} : { current: "empty" }), ...(form.maxLength ? { maxLength: form.maxLength } : {}), ...(form.rules ? { rules: form.rules } : {}) }
          : form.methods ? { found: false, methods: form.methods } : { found: true };
        const frames = [{ frame: 0, origin: new URL(url).origin }, { frame: form.frame, origin: new URL(form.url).origin, document: form.document ?? "fixture-document", ...holds }];
        return answer({ value: form.frame ? frames : [frames[1]] });
      }
      // The page repeats what was typed into it, as USCIS's code field did
      // (09-30); the tab's answers must not.
      if (args[1] === "extract") return answer({ value: { text: Object.values(page).join(" ") } });
      const [, op, opArgs, , frame] = args;
      if (frame !== form.frame || opArgs[0]?.origin !== new URL(form.url).origin || opArgs[0]?.document !== (form.document ?? "fixture-document")) return answer({ error: "nothing was filled" });
      if (op === "fillLogin") Object.assign(page, { username: opArgs[1], password: opArgs[2] });
      if (op === "fillCode") Object.assign(page, { code: opArgs[1] });
      if (op === "fillNewPassword") Object.assign(page, { current: opArgs[1], fresh: opArgs[2] });
      const filled = op === "fillCode" ? ["code"] : op === "fillNewPassword" ? ["current password", "new password", "confirm password"] : ["username", "password"];
      answer({ value: navigated ? { ok: true, navigated } : { ok: true, filled } });
    },
    close() {},
  });
  return page;
}


const message = (call: Promise<unknown>) => call.then(() => "no error", (e: Error) => e.message);

afterEach(() => {
  mock.restore();
  setSystemTime();
  tabSecrets.clear();
});

test("fill types the login the vault keeps into the page but never returns it", async () => {
  const p = scratch();
  const page = fakeTab(`https://${SITE}/signin`);
  expect(await p.fill(7)).toEqual({ filled: ["username", "password"], username: USER, site: SITE });
  expect(page).toEqual({ username: USER, password: SECRET });
  expect(await bridge.tab(7, "extract")).toEqual({ text: `${USER} ...` });
});

// On 10-05 an agent asked which logins were saved for accounts.google.com
// before a sign-in page was open, and logins wanted a tab (01a10ea8). On
// 11-29 the vault became the only place logins lists.
test("logins lists the usernames the vault keeps, for a host named with no page open and for the tab's form, never a password", async () => {
  const p = scratch(memoryVault({ [SITE]: [{ username: USER, password: SECRET }, { username: "other@example.com", password: "other password" }] }).vault);
  expect(await p.loginsAt(SITE)).toEqual({ site: SITE, usernames: [USER, "other@example.com"] });
  fakeTab(`https://${SITE}/signin`);
  expect(await p.loginsFor(7)).toEqual({ site: SITE, usernames: [USER, "other@example.com"] });
  expect(await p.loginsAt("nothing.example.org")).toEqual({ site: "nothing.example.org", usernames: [] });
});

test("code types the current code of the key the vault keeps into the page but never returns it", async () => {
  setSystemTime(T59);
  const p = scratch();
  const page = fakeTab(`https://${SITE}/verify`);
  expect(await p.fillCode(7)).toEqual({ filled: ["code"], username: USER, site: SITE });
  expect(page).toEqual({ code: OTP });
  expect(await bridge.tab(7, "extract")).toEqual({ text: "..." });
});

test("code where the vault keeps no code key for the site types nothing and says nothing happened", async () => {
  const p = scratch(memoryVault({ [SITE]: [{ username: USER, password: SECRET }] }).vault);
  const page = fakeTab(`https://${SITE}/verify`);
  const error = await p.fillCode(7).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toStartWith(`the vault keeps no verification-code key for any login on ${SITE}`);
  expect(failureOf(error, { effectful: true })).toMatchObject({ effect: "none" });
  expect(page).toEqual({});
});

// Instagram asked how to send its code before it showed a field, and code
// answered only that no field was there.
test("code on a page that asks how to send the code names the choices it shows and types nothing", async () => {
  const p = scratch();
  const page = fakeTab(`https://${SITE}/challenge`, { frame: 0, url: `https://${SITE}/challenge`, methods: ["Authentication app", "Text message"] });
  await expect(p.fillCode(7)).rejects.toMatchObject({ code: "not_content", effect: "none", message: expect.stringContaining('"Authentication app", "Text message"') });
  expect(page).toEqual({});
});

test("typing a proposed password does not replace the login before the site accepts it", async () => {
  const { kept, vault, proposals } = memoryVault();
  const p = scratch(vault);
  const page = fakeTab(`https://${SITE}/account/password`);
  const changed = await p.change(7);
  expect(kept.get(SITE)).toEqual([{ username: USER, password: SECRET, otpauth: OTPAUTH }]);
  expect(changed).toMatchObject({ filled: ["current password", "new password", "confirm password"], username: USER, site: SITE });
  expect(page.current).toBe(SECRET);
  expect(page.fresh).toBeString();
  expect(page.fresh).not.toBe(SECRET);
  expect(proposals.get(changed.stagedChange)).toMatchObject({ site: SITE, origin: `https://${SITE}`, password: page.fresh });
  expect(await bridge.tab(7, "extract")).toEqual({ text: "... ..." });
  await scratch(vault).fill(7);
  expect(page.password).toBe(SECRET);
});

test("the original task can save a proposal after the original page shows fresh acceptance", async () => {
  const { vault, kept } = memoryVault();
  const p = scratch(vault);
  const reset = `https://${SITE}/reset`;
  const page = fakeTab(reset);
  const as = <T>(fn: () => T, task = "original") => runAs(723, fn, task);
  const pending = await as(() => p.change(7));
  const proposal = pending.proposal!;
  expect(proposal).toBeString();

  await expect(as(() => p.finishChange(7, pending.stagedChange, "accepted"))).rejects.toMatchObject({ code: "blocked" });
  fakeTab(reset, { frame: 0, url: reset, outcome: "accepted" });
  await expect(as(() => p.finishChange(7, proposal, "accepted"))).rejects.toMatchObject({ code: "not_content" });
  const other = "https://different.example.test/result";
  fakeTab(other, { frame: 0, url: other, fresh: 0, outcome: "accepted" });
  await expect(as(() => p.finishChange(7, proposal, "accepted"))).rejects.toMatchObject({ code: "not_content" });
  const unrelated = `https://${SITE}/notices`;
  fakeTab(unrelated, { frame: 0, url: unrelated, fresh: 0, document: "notices-document", outcome: "accepted" });
  await expect(as(() => p.finishChange(7, proposal, "accepted"))).rejects.toMatchObject({ code: "not_content" });
  fakeTab(reset, { frame: 0, url: reset, fresh: 0 });
  await expect(as(() => p.finishChange(7, proposal, "accepted"))).rejects.toMatchObject({ code: "not_content" });
  expect(kept.get(SITE)?.[0].password).toBe(SECRET);

  fakeTab(reset, { frame: 0, url: reset, fresh: 0, outcome: "accepted" });
  await expect(as(() => p.finishChange(7, proposal, "accepted"), "another task")).rejects.toMatchObject({ code: "blocked" });
  await expect(runAs(724, () => p.finishChange(7, proposal, "accepted"), "original")).rejects.toMatchObject({ code: "blocked" });
  await expect(as(() => p.finishChange(8, proposal, "accepted"))).rejects.toMatchObject({ code: "blocked" });
  expect(await as(() => p.finishChange(7, proposal, "accepted"))).toEqual({ confirmed: true });
  expect(kept.get(SITE)?.[0].password).toBe(page.fresh);
});

test("a site rejection discards the proposal without replacing the saved login", async () => {
  const { vault, kept, proposals } = memoryVault();
  const p = scratch(vault);
  const url = `https://${SITE}/reset`;
  fakeTab(url);
  await runAs(723, async () => {
    const pending = await p.change(7);
    fakeTab(url, { frame: 0, url, document: "stale-document", outcome: "rejected" });
    await expect(p.finishChange(7, pending.proposal!, "rejected")).rejects.toMatchObject({ code: "not_content" });
    fakeTab(url, { frame: 0, url, outcome: "rejected" });
    await expect(p.finishChange(7, pending.proposal!, "accepted")).rejects.toMatchObject({ code: "not_content" });
    expect(await p.finishChange(7, pending.proposal!, "rejected")).toEqual({ discarded: true });
  }, "original");
  expect(kept.get(SITE)?.[0].password).toBe(SECRET);
  expect(proposals.size).toBe(0);
});

test("a success message visible before typing is not proof of a new change", async () => {
  const p = scratch();
  const url = `https://${SITE}/reset`;
  fakeTab(url, { frame: 0, url, outcome: "accepted" });
  await runAs(723, async () => {
    const pending = await p.change(7);
    fakeTab(url, { frame: 0, url, fresh: 0, outcome: "accepted" });
    await expect(p.finishChange(7, pending.proposal!, "accepted")).rejects.toMatchObject({ code: "not_content" });
  }, "original");
});

test("a change form on the www spelling uses the login explicitly selected for that hostname", async () => {
  const { vault } = memoryVault();
  const alias = `www.${SITE}`;
  const p = scratch({ ...vault, logins: (host) => vault.logins(host === alias ? SITE : host) });
  const form = fakeTab(`https://${alias}/account/password`);

  await p.change(7, USER, alias);

  expect(form.current).toBe(SECRET);
});

// Apple Passwords keeps ten Google accounts for accounts.google.com
// (10-23); a fill there that names none must not pick one.
test("a fill where the vault keeps several logins fills none until a username is named, then that one", async () => {
  const other = { username: "other@example.com", password: "other password" };
  const p = scratch(memoryVault({ [SITE]: [other, { username: USER, password: SECRET }] }).vault);
  const page = fakeTab(`https://${SITE}/signin`);
  await expect(p.fill(7)).rejects.toThrow(`several saved logins for ${SITE}; pass username: ${other.username}, ${USER}`);
  expect(await p.fill(7, other.username)).toMatchObject({ username: other.username, site: SITE });
  expect(page).toEqual(other);
});

// A lookup that finds no login fails before anything is typed, so it says
// nothing happened: on 11-02 "no saved login" came back as maybe done
// (MineSessionC-6).
test("a fill naming a login nobody saved types nothing and says nothing happened", async () => {
  const p = scratch();
  const page = fakeTab(`https://${SITE}/signin`);
  const error = await p.fill(7, "nobody@example.com").catch((e: unknown) => e);
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toStartWith("no saved login nobody@example.com");
  expect(failureOf(error, { effectful: true })).toMatchObject({ effect: "none" });
  expect(page).toEqual({});
});

// 11-20: a change on a Mac whose vault did not exist typed a new password
// the vault never kept, and every fill after it failed.
test("change on a Mac whose vault cannot keep a password refuses before making or typing anything", async () => {
  const p = scratch({ ...memoryVault().vault, ready: async () => Promise.reject(new Error("mem-secret is not on this process's PATH")) });
  const page = fakeTab(`https://${SITE}/account/password`);
  const error = await p.change(7).catch((e: unknown) => e);
  expect((error as Error).message).toBe("the vault cannot keep a new password (mem-secret is not on this process's PATH), so none was made or typed");
  expect(failureOf(error, { effectful: true })).toMatchObject({ effect: "none" });
  expect(page).toEqual({});
});

test("change never types a password whose proposal write was not confirmed", async () => {
  const { vault, kept } = memoryVault();
  const p = scratch({ ...vault, stage: async () => Promise.reject(new Error("the vault refused: locked")) });
  const page = fakeTab(`https://${SITE}/account/password`);
  await expect(p.change(7)).rejects.toMatchObject({ code: "unavailable", effect: "none", message: expect.stringContaining("The saved password is unchanged") });
  expect(kept.get(SITE)?.[0].password).toBe(SECRET);
  expect(page).toEqual({});
});

test("a proposal written before a timeout leaves the working login active and the form untouched", async () => {
  const { vault, kept, proposals } = memoryVault();
  const p = scratch({ ...vault, stage: async (...args) => { await vault.stage(...args); throw new Error("the vault did not answer"); } });
  const page = fakeTab(`https://${SITE}/account/password`);
  const failure = await p.change(7).catch((e: unknown) => e) as Error;
  expect(failure.message).toContain([...proposals.keys()][0]);
  expect(kept.get(SITE)?.[0].password).toBe(SECRET);
  expect(page).toEqual({});
});

test("uncertain typing preserves both the working login and the pending proposal", async () => {
  const { kept, vault, proposals } = memoryVault();
  fakeTab(`https://${SITE}/account/password`);
  spyOn(bridge, "tab").mockRejectedValue(new Error("the tab moved"));
  const error = await scratch(vault).change(7).catch((e: unknown) => e) as Error;
  expect(error.message).toContain([...proposals.keys()][0]);
  expect(failureOf(error, { effectful: true })).toMatchObject({ effect: "possibly_effected" });
  expect(kept.get(SITE)?.[0].password).toBe(SECRET);
});

test("typing that reaches no field discards the proposal without changing the saved login", async () => {
  const { kept, vault, proposals } = memoryVault();
  fakeTab(`https://${SITE}/account/password`);
  spyOn(bridge, "tab").mockRejectedValue(new HarnessError("command_failed", "the frame is gone", { effect: "none" }));
  await expect(scratch(vault).change(7)).rejects.toMatchObject({ effect: "none", message: expect.stringContaining("the proposal was discarded") });
  expect([...proposals.keys()]).toEqual([]);
  expect(kept.get(SITE)?.[0].password).toBe(SECRET);
});

// Review of 11-29, and USC's NetID login (10-19): one account kept for
// several sites changed on one left the others with a password the site
// no longer takes.
test("change stages shared copies only when explicitly requested, leaving working logins active", async () => {
  const other = "sso.example.com";
  const { kept, vault, proposals } = memoryVault({ [SITE]: [{ username: USER, password: SECRET }], [other]: [{ username: USER, password: SECRET }] });
  const p = scratch(vault);
  const url = `https://${SITE}/reset`;
  const page = fakeTab(url, { frame: 0, url, current: "none" });
  expect(await message(p.change(7))).toContain(`is also kept with the same password for ${other}`);
  expect(page).toEqual({});
  expect(kept.get(other)?.[0].password).toBe(SECRET);
  const changed = await p.change(7, undefined, undefined, true);
  expect(changed).toMatchObject({ site: SITE, sharedWith: [other] });
  expect(proposals.get(changed.stagedChange)).toMatchObject({ hosts: [SITE, other], password: page.fresh });
  expect([kept.get(SITE)?.[0].password, kept.get(other)?.[0].password]).toEqual([SECRET, SECRET]);
});

test("an unrelated reset form cannot stage a change to a named login", async () => {
  const { kept, vault, proposals } = memoryVault();
  const p = scratch(vault);
  const url = "https://reset.example.org/new-password";
  const page = fakeTab(url, { frame: 0, url, current: "none" });
  await expect(p.change(7, undefined, SITE)).rejects.toMatchObject({ code: "blocked", effect: "none" });
  expect(page).toEqual({});
  expect([...proposals.keys()]).toEqual([]);
  expect(kept.get(SITE)?.[0].password).toBe(SECRET);
});

test("the documented separate Paradox reset host can stage a change but does not alter the working login", async () => {
  const site = "login.paradoxplaza.com";
  const { kept, vault, proposals } = memoryVault({ [site]: [{ username: USER, password: SECRET }] });
  const url = "https://beta-accounts.paradoxinteractive.com/reset";
  const page = fakeTab(url, { frame: 0, url, current: "none" });
  const changed = await scratch(vault).change(7, undefined, site);
  expect(proposals.get(changed.stagedChange)).toMatchObject({ site, password: page.fresh });
  expect(kept.get(site)?.[0].password).toBe(SECRET);
});

test("change on a form asking the current password refuses another site's login, so it is never typed there", async () => {
  const site = "login.paradoxplaza.com";
  const p = scratch(memoryVault({ [site]: [{ username: USER, password: SECRET }] }).vault);
  const page = fakeTab("https://beta-accounts.paradoxinteractive.com/reset");
  expect(await message(p.change(7, undefined, site))).toStartWith("the form asks for the current password, which is filled only on the site it is saved for");
  expect(page).toEqual({});
});

test("change refuses, keeping nothing, when the vault keeps several logins for the site, and username then picks the one", async () => {
  const other = { username: "other@example.com", password: "other password" };
  const { kept, vault, proposals } = memoryVault({ [SITE]: [other, { username: USER, password: SECRET }] });
  const p = scratch(vault);
  const url = `https://${SITE}/reset`;
  const page = fakeTab(url, { frame: 0, url, current: "none" });
  expect(await message(p.change(7))).toBe(`several saved logins for ${SITE}; pass username: ${other.username}, ${USER}`);
  expect(page).toEqual({});
  const changed = await p.change(7, USER);
  expect(proposals.get(changed.stagedChange)).toMatchObject({ username: USER, site: SITE, password: page.fresh });
  expect(kept.get(SITE)?.find((l) => l.username === USER)?.password).toBe(SECRET);
  expect(kept.get(SITE)?.find((l) => l.username === other.username)?.password).toBe(other.password);
});

// A login kept only for another site may be another account, so change
// names what is kept and keeps nothing; site and username then make a new
// login for the page's host.
test("a new login is not available to fill until its change is confirmed", async () => {
  const { kept, vault, proposals } = memoryVault();
  const p = scratch(vault);
  const url = "https://reset.example.org/password";
  const page = fakeTab(url, { frame: 0, url, current: "none" });
  expect(await message(p.change(7))).toContain("no login is kept for reset.example.org");
  expect(page).toEqual({});
  const changed = await p.change(7, USER, "reset.example.org");
  expect(changed).toMatchObject({ username: USER, site: "reset.example.org", newLogin: true });
  expect(proposals.get(changed.stagedChange)).toMatchObject({ password: page.fresh });
  expect(kept.get("reset.example.org")).toBeUndefined();
});

// One uppercase letter and one digit, the rest lowercase: Safari's shape,
// which sites that ask for mixed characters take.
test.each([
  ["no length limit", undefined, /^(?=.{8,}$)(?=.*[a-z])(?=.*[A-Z])(?=.*\d)/],
  ["a 16-character limit", 16, /^(?=.{8,16}$)(?=.*[a-z])(?=.*[A-Z])(?=.*\d)/],
])("change on a form with %s makes a strong password that fits", async (_, maxLength, shape) => {
  const p = scratch();
  const url = `https://${SITE}/account/password`;
  const page = fakeTab(url, { frame: 0, url, maxLength });
  await p.change(7);
  expect(page.fresh).toMatch(shape);
});

// Costco refused Safari's shape: it wants one of !@#$&, and 8 to 16
// characters (09-29).
test.each([
  ["a required symbol set and a 16-character limit", "minlength: 8; maxlength: 16; required: lower; required: upper; required: digit; required: [!@#$&];", undefined, /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[!@#$&])[a-zA-Z\d!@#$&]{8,16}$/],
  ["a symbol set required and letters and digits allowed, under the field's 12-character limit", "required: [!@#$&]; allowed: lower, upper, digit", 12, /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[!@#$&])[a-zA-Z\d!@#$&]{8,12}$/],
  ["digits only", "required: digit; minlength: 6; maxlength: 8", undefined, /^\d{8}$/],
])("change on a form whose passwordrules ask %s makes a password meeting them", async (_, rules, maxLength, shape) => {
  const p = scratch();
  const url = `https://${SITE}/account/password`;
  const page = fakeTab(url, { frame: 0, url, maxLength, rules });
  await p.change(7);
  expect(page.fresh).toMatch(shape);
});

const HOME = { url: `https://${SITE}/home`, title: "Home" };

test("a login form that submits itself as it is filled reports the fields filled and where the page went", async () => {
  const p = scratch();
  const page = fakeTab(`https://${SITE}/signin`, undefined, HOME);
  expect(await p.fill(7)).toEqual({ filled: ["username", "password"], navigated: HOME, username: USER, site: SITE });
  expect(page).toEqual({ username: USER, password: SECRET });
});

test("a code field that submits itself as it is filled reports the code filled and where the page went", async () => {
  setSystemTime(T59);
  const p = scratch();
  const page = fakeTab(`https://${SITE}/verify`, undefined, HOME);
  expect(await p.fillCode(7)).toEqual({ filled: ["code"], navigated: HOME, username: USER, site: SITE });
  expect(page).toEqual({ code: OTP });
});

test("fill on a page that is not https types nothing", async () => {
  const p = scratch();
  const page = fakeTab(`http://${SITE}/signin`);
  await expect(p.fill(7)).rejects.toThrow("https");
  expect(page).toEqual({});
});

test("a sign-in form with no verified document is not filled", async () => {
  const url = `https://${SITE}/signin`;
  const page = fakeTab(url, { frame: 0, url, document: "" });
  await expect(scratch().fill(7)).rejects.toMatchObject({ code: "stale_view", effect: "none" });
  expect(page).toEqual({});
});

// Apple's sign-in form on appstoreconnect.apple.com is a frame from
// idmsa.apple.com: what is saved for the frame's site goes into that frame.
test("a sign-in form in an embedded frame gets the login and code kept for the frame's own site", async () => {
  setSystemTime(T59);
  const p = scratch(memoryVault({ "idmsa.apple.com": [{ username: USER, password: SECRET, otpauth: OTPAUTH }] }).vault);
  const page = fakeTab("https://appstoreconnect.apple.com/login", { frame: 5031, url: "https://idmsa.apple.com/appleauth/auth/signin" });
  expect(await p.fill(7)).toEqual({ filled: ["username", "password"], username: USER, site: "idmsa.apple.com" });
  expect(await p.fillCode(7)).toEqual({ filled: ["code"], username: USER, site: "idmsa.apple.com" });
  expect(page).toEqual({ username: USER, password: SECRET, code: OTP });
});

// A QR code showing text, as a site's authenticator-app step does.
const QR = `ObjC.import("CoreImage"); ObjC.import("AppKit");
function run(argv) {
  const f = $.CIFilter.filterWithName("CIQRCodeGenerator");
  f.setValueForKey($(argv[0]).dataUsingEncoding($.NSUTF8StringEncoding), "inputMessage");
  const rep = $.NSBitmapImageRep.alloc.initWithCIImage(f.outputImage.imageByApplyingTransform({ a: 8, b: 0, c: 0, d: 8, tx: 0, ty: 0 }));
  return rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $({})).base64EncodedStringWithOptions(0).js;
}`;

const pdfkit = existsSync(join(import.meta.dir, "..", "scripts", "pdfkit"));
const qrOf = (text: string) => Buffer.from(Bun.spawnSync(["osascript", "-l", "JavaScript", "-e", QR, text]).stdout.toString().trim(), "base64");

// 11-13: codes come from the vault alone; 11-29: so does a setup code.
test.skipIf(!pdfkit)("a verification code set up from the page's QR code is kept with the vault's login, and code then types it", async () => {
  setSystemTime(T59);
  const p = scratch(memoryVault({ [SITE]: [{ username: USER, password: SECRET }] }).vault);
  const page = fakeTab(`https://${SITE}/security/2fa`);
  expect(await p.setUpCode(`https://${SITE}/security/2fa`, qrOf(OTPAUTH))).toEqual({ kept: true, site: SITE, issuer: "Example", account: USER });
  await p.fillCode(7);
  expect(page).toEqual({ code: OTP });
}, 10000);

// Review of 11-29: a QR anywhere on the page replaced the only copy of a
// login's key unseen, and a page that was not https was taken.
test.skipIf(!pdfkit)("setup-code keeps a login's existing key unless replace, and refuses a page that is not https", async () => {
  const { kept, vault } = memoryVault();
  const p = scratch(vault);
  const next = OTPAUTH.replace("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", "MFRGGZDFMZTWQ2LKNNWG23TPOBYXE43U");
  expect(await message(p.setUpCode(`https://${SITE}/security/2fa`, qrOf(next)))).toStartWith(`the vault already keeps a verification-code key for ${USER} on ${SITE}`);
  expect(kept.get(SITE)?.[0].otpauth).toBe(OTPAUTH);
  expect(await message(p.setUpCode(`http://${SITE}/security/2fa`, qrOf(next)))).toContain("https");
  expect(kept.get(SITE)?.[0].otpauth).toBe(OTPAUTH);
  expect(await p.setUpCode(`https://${SITE}/security/2fa`, qrOf(next), true)).toMatchObject({ kept: true });
  expect(kept.get(SITE)?.[0].otpauth).toBe(next);
}, 10000);

test.each(["different origin", "missing document", "same origin"] as const)("setup-code binds the capture and requested account: %s", async (scenario) => {
  const initial = `https://${SITE}/security/2fa`;
  const url = scenario === "different origin" ? "https://different.example.test/security/2fa" : initial;
  const captured = { ...captureFixture(url), ...(scenario === "missing document" ? {} : { document: "protected document" }) };
  connect({
    send(data) {
      const { id, op, args } = JSON.parse(String(data));
      const value = op === "shot" ? captured
        : op === "relay" && args[1] === "tabInfo" ? { url: initial }
        : [{ id: 7, url: initial, title: "Setup", windowId: 1 }];
      queueMicrotask(() => bridge.handleMessage(JSON.stringify({ id, value })));
    },
    close() {},
  });
  const kept = spyOn(passwords, "setUpCode").mockResolvedValue({ kept: true, site: SITE, issuer: "Example", account: USER });
  const call = callTool("passwords", { do: "setup-code", tab: 7, username: USER });
  if (scenario === "same origin") {
    await expect(call).resolves.toMatchObject({ kept: true, account: USER });
    expect(kept).toHaveBeenCalledWith(url, Buffer.from(captured.data, "base64"), false, USER);
  } else {
    await expect(call).rejects.toThrow("the captured page does not match the setup origin");
    expect(kept).not.toHaveBeenCalled();
  }
});

test.skipIf(!pdfkit)("setup-code will not assign a labeled QR to a different login, even if it is the only one", async () => {
  const { kept, vault } = memoryVault({ [SITE]: [{ username: USER, password: SECRET }] });
  const p = scratch(vault);
  const url = `https://${SITE}/security/2fa`;
  await expect(p.setUpCode(url, qrOf(OTPAUTH.replace(USER, "different@example.test")))).rejects.toThrow("the QR names a different account");
  expect(kept.get(SITE)?.[0].otpauth).toBeUndefined();
  const noAccount = qrOf(OTPAUTH.replace(`Example:${USER}`, "Example:"));
  await expect(p.setUpCode(url, noAccount)).rejects.toThrow("the QR has no account label");
  expect(kept.get(SITE)?.[0].otpauth).toBeUndefined();
  expect(await p.setUpCode(url, noAccount, false, USER)).toMatchObject({ site: SITE, account: USER, kept: true });
}, 10000);

test("code with a mismatched username lists TOTP-enabled usernames on the site without exposing secrets", async () => {
  const { vault } = memoryVault({
    [SITE]: [
      { username: "aktan@stanford.edu", password: SECRET, otpauth: OTPAUTH },
      { username: "no-totp@example.com", password: "other-password" },
    ],
  });
  const p = scratch(vault);
  const page = fakeTab(`https://${SITE}/verify`);
  const err = await p.fillCode(7, "aktan@example.com").catch((e: unknown) => e);
  expect(err).toBeInstanceOf(Error);
  expect(failureOf(err, { effectful: true })).toMatchObject({ effect: "none" });
  expect((err as Error).message).toBe(
    `the vault keeps no verification-code key for aktan@example.com on ${SITE}; verification-code keys kept for: aktan@stanford.edu`,
  );
  expect((err as { next?: string }).next).toBe("call code again with username: aktan@stanford.edu");
  expect((err as Error).message).not.toContain("no-totp@example.com");
  expect(JSON.stringify(err)).not.toMatch(/otpauth|GEZDGNBVGY3TQOJQ|correct horse|94287082/);
  expect(page).toEqual({});

  const none = await scratch(memoryVault({ [SITE]: [{ username: "no-totp@example.com", password: "other-password" }] }).vault)
    .fillCode(7, "wrong@example.com")
    .catch((e: unknown) => e);
  expect((none as Error).message).toBe(`the vault keeps no verification-code key for wrong@example.com on ${SITE}`);
  expect((none as { next?: string }).next).toBe("use the code the site emails or texts");
});
