import { afterEach, expect, mock, setSystemTime, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { bridge } from "./bridge.ts";
import { connect } from "./fake-safari.ts";
import { failureOf, HarnessError } from "./failures.ts";
import { Passwords } from "./passwords.ts";
import { tabSecrets } from "./redact.ts";
import type { Vault } from "./vault.ts";

// The passwords tool promises: logins, fills, codes, changes, and setup
// codes read and write engram's vault alone, and a fill, code, or change
// types what the vault keeps without handing it to the caller. A changed
// password is kept before the page gets it.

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
  const vault: Vault = {
    logins: async (host) => (kept.get(host) ?? []).map((l) => ({ ...l, host })),
    keep: async (logins) => {
      for (const { host, ...login } of logins) {
        const was = kept.get(host) ?? [];
        const old = was.find((l) => l.username === login.username);
        kept.set(host, [...was.filter((l) => l !== old), { ...old, ...login }]);
      }
    },
    ready: async () => {},
    health: async () => ({ ok: true, detail: "kept in memory" }),
    copies: async (username, password) => [...kept].flatMap(([host, logins]) => (logins.some((l) => l.username === username && l.password === password) ? [host] : [])).sort(),
  };
  return { kept, vault };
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
function fakeTab(url: string, form: { frame: number; url: string; document?: string; maxLength?: number; rules?: string; current?: "none"; methods?: string[] } = { frame: 0, url }, navigated?: { url: string; title: string }) {
  const page: { username?: string; password?: string; code?: string; current?: string; fresh?: string } = {};
  connect({
    send(data: string) {
      const { id, op: outer, args } = JSON.parse(data);
      const answer = (reply: { value: unknown } | { error: string }) => queueMicrotask(() => bridge.handleMessage(JSON.stringify({ id, ...reply })));
      if (outer === "probe") {
        const holds = args[1] === "login" ? { username: true, password: true }
          : args[1] === "change" ? { fresh: 2, ...(form.current === "none" ? {} : { current: "empty" }), ...(form.maxLength ? { maxLength: form.maxLength } : {}), ...(form.rules ? { rules: form.rules } : {}) }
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

// 11-29: a changed password is kept in the vault alone, before the page
// gets it, so no password the site takes lives only in the page.
test("change keeps a new password in the vault, then types the kept current one and the new one, the tab's answers show neither, and fill types the new one", async () => {
  const { kept, vault } = memoryVault();
  const p = scratch(vault);
  const page = fakeTab(`https://${SITE}/account/password`);
  const changed = await p.change(7);
  expect(changed).toEqual({ filled: ["current password", "new password", "confirm password"], username: USER, site: SITE, saved: true, ifRefused: expect.stringContaining("the vault no longer has the old password") });
  expect(page.current).toBe(SECRET);
  expect(page.fresh).toBeString();
  expect(page.fresh).not.toBe(SECRET);
  expect(kept.get(SITE)).toEqual([{ username: USER, password: page.fresh!, otpauth: OTPAUTH }]);
  expect(await bridge.tab(7, "extract")).toEqual({ text: "... ..." });
  await scratch(vault).fill(7);
  expect(page.password).toBe(page.fresh);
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

test("a changed password the vault does not keep is never typed, and the error says the old one still holds", async () => {
  const p = scratch({ ...memoryVault().vault, keep: async () => Promise.reject(new Error("the vault refused: locked")) });
  const page = fakeTab(`https://${SITE}/account/password`);
  const error = await p.change(7).catch((e: unknown) => e);
  expect((error as Error).message).toBe(`the vault did not keep the new password for ${USER} on ${SITE} (the vault refused: locked), so nothing was typed: the site and the vault keep the old password`);
  expect(failureOf(error, { effectful: true })).toMatchObject({ effect: "none" });
  expect(page).toEqual({});
});

// mem-secret stopped at its time limit after its write landed: the vault
// holds the new password, so the page gets it.
test("a keep that fails after its write landed still types the new password", async () => {
  const memory = memoryVault().vault;
  const p = scratch({ ...memory, keep: async (logins) => { await memory.keep(logins); throw new Error("the vault did not answer within 15 s"); } });
  const page = fakeTab(`https://${SITE}/account/password`);
  expect(await p.change(7)).toMatchObject({ filled: ["current password", "new password", "confirm password"], saved: true });
  expect(page.fresh).toBe((await memory.logins(SITE))[0].password);
});

// The tab moved on between the keep and the typing, and the page may have
// taken some of it: the vault holds the new password, and the error says
// so rather than the page's.
test("typing that may have reached the page after the vault kept the new password says what the vault holds", async () => {
  const { kept, vault } = memoryVault();
  const p = scratch(vault);
  fakeTab(`https://${SITE}/account/password`);
  spyOn(bridge, "tab").mockRejectedValue(new Error("the tab moved"));
  const error = await p.change(7).catch((e: unknown) => e);
  expect((error as Error).message).toBe(`typing the new password for ${USER} on ${SITE} into the page failed (the tab moved): the vault holds a new password the site may not have taken, and not the old one`);
  expect(kept.get(SITE)?.[0].password).not.toBe(SECRET);
});

// Review of 11-29: the page refused before any field took text, so the
// site kept the old password while the vault held only the new one.
test("typing that reached no field puts the old password back in the vault and says nothing changed, or says the vault holds the new one when that fails", async () => {
  const { kept, vault } = memoryVault();
  fakeTab(`https://${SITE}/account/password`);
  spyOn(bridge, "tab").mockRejectedValue(new HarnessError("command_failed", "the frame is gone", { effect: "none" }));
  const error = await scratch(vault).change(7).catch((e: unknown) => e);
  expect((error as Error).message).toEndWith("before any field took it, and the vault was put back to the old password: nothing changed");
  expect(failureOf(error, { effectful: true })).toMatchObject({ effect: "none" });
  expect(kept.get(SITE)?.[0].password).toBe(SECRET);

  let keeps = 0;
  const stuck = scratch({ ...vault, keep: async (logins) => (++keeps === 1 ? vault.keep(logins) : Promise.reject(new Error("the vault refused: locked"))) });
  const stuckError = await stuck.change(7).catch((e: unknown) => e);
  expect((stuckError as Error).message).toEndWith("putting the old password back in the vault failed (the vault refused: locked): the vault holds a new password the site never took, and not the old one");
  expect(failureOf(stuckError, { effectful: true })).toMatchObject({ effect: "possibly_effected" });
  expect(kept.get(SITE)?.[0].password).not.toBe(SECRET);
});

// Review of 11-29: a keep that stalled and a read-back that failed were
// reported as the old password kept, though the vault had the new one.
test("a keep that fails and cannot be read back says the vault's state is unknown, and that it may have changed", async () => {
  const memory = memoryVault();
  let reads = 0;
  const p = scratch({
    ...memory.vault,
    logins: async (host) => (++reads === 1 ? memory.vault.logins(host) : Promise.reject(new Error("mem-secret did not answer"))),
    keep: async (logins) => { await memory.vault.keep(logins); throw new Error("the vault did not answer within 15 s"); },
  });
  const page = fakeTab(`https://${SITE}/account/password`);
  const error = await p.change(7).catch((e: unknown) => e);
  expect((error as Error).message).toContain("so what the vault holds is unknown");
  expect(failureOf(error, { effectful: true })).toMatchObject({ effect: "possibly_effected", retryable: false });
  expect(page).toEqual({});
});

// Review of 11-29, and USC's NetID login (10-19): one account kept for
// several sites changed on one left the others with a password the site
// no longer takes.
test("change refuses a login kept with the same password for another site unless shared, which keeps the new password for each", async () => {
  const other = "sso.example.com";
  const { kept, vault } = memoryVault({ [SITE]: [{ username: USER, password: SECRET }], [other]: [{ username: USER, password: SECRET }] });
  const p = scratch(vault);
  const url = `https://${SITE}/reset`;
  const page = fakeTab(url, { frame: 0, url, current: "none" });
  expect(await message(p.change(7))).toContain(`is also kept with the same password for ${other}`);
  expect(page).toEqual({});
  expect(kept.get(other)?.[0].password).toBe(SECRET);
  expect(await p.change(7, undefined, undefined, true)).toMatchObject({ site: SITE, sharedWith: [other] });
  expect(page.fresh).toBeString();
  expect([kept.get(SITE)?.[0].password, kept.get(other)?.[0].password]).toEqual([page.fresh, page.fresh]);
});

// Paradox's login is saved for login.paradoxplaza.com, and its reset page
// is on paradoxinteractive.com (09-29): kept for the reset page's host,
// the new password left the sign-in login holding the old one.
test("change on a reset page on another host, given the login's site, updates that site's login and types into the reset page", async () => {
  const { vault } = memoryVault();
  const p = scratch(vault);
  const reset = "https://reset.example.org/new-password";
  const page = fakeTab(reset, { frame: 0, url: reset, current: "none" });
  expect(await p.change(7, undefined, SITE)).toMatchObject({ username: USER, site: SITE });
  expect(page.fresh).toBeString();
  const signIn = fakeTab(`https://${SITE}/signin`);
  await scratch(vault).fill(7);
  expect(signIn.password).toBe(page.fresh);
});

test("change on a form asking the current password refuses another site's login, so it is never typed there", async () => {
  const p = scratch();
  const page = fakeTab("https://reset.example.org/account/password");
  expect(await message(p.change(7, undefined, SITE))).toStartWith("the form asks for the current password, which is filled only on the site it is saved for");
  expect(page).toEqual({});
});

test("change refuses, keeping nothing, when the vault keeps several logins for the site, and username then picks the one", async () => {
  const other = { username: "other@example.com", password: "other password" };
  const { kept, vault } = memoryVault({ [SITE]: [other, { username: USER, password: SECRET }] });
  const p = scratch(vault);
  const url = `https://${SITE}/reset`;
  const page = fakeTab(url, { frame: 0, url, current: "none" });
  expect(await message(p.change(7))).toBe(`several saved logins for ${SITE}; pass username: ${other.username}, ${USER}`);
  expect(page).toEqual({});
  expect(await p.change(7, USER)).toMatchObject({ username: USER, site: SITE });
  expect(kept.get(SITE)?.find((l) => l.username === USER)?.password).toBe(page.fresh!);
  expect(kept.get(SITE)?.find((l) => l.username === other.username)?.password).toBe(other.password);
});

// A login kept only for another site may be another account, so change
// names what is kept and keeps nothing; site and username then make a new
// login for the page's host.
test("change refuses, keeping nothing, when the vault keeps no login for the page's site, and site with username then keeps a new one", async () => {
  const { kept, vault } = memoryVault();
  const p = scratch(vault);
  const url = "https://reset.example.org/password";
  const page = fakeTab(url, { frame: 0, url, current: "none" });
  expect(await message(p.change(7))).toContain("no login is kept for reset.example.org");
  expect(page).toEqual({});
  expect(await p.change(7, USER, "reset.example.org")).toMatchObject({ username: USER, site: "reset.example.org", newLogin: true });
  expect(kept.get("reset.example.org")).toEqual([{ username: USER, password: page.fresh! }]);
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
