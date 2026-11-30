// Logins filled into a Safari tab without the password ever reaching the
// agent. Every login, verification-code key, and changed password lives in
// the vault engram keeps on this Mac (vault.ts), which needs no Touch ID:
// the user's orders of 10-13 and 11-13, after his Apple Passwords were
// imported there. On 11-29 he dropped the Apple Passwords pairing (a hidden
// Helium kept about 533 MB running for it): logins lists what the vault
// keeps, and a changed password or a setup code is kept there alone, never
// synced to his other devices.

import { createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { bridge } from "./bridge.ts";
import { HarnessError } from "./failures.ts";
import { filledOf, type Navigated } from "./navigated.ts";
import { currentOwner, currentTask } from "./owner.ts";
import { qrCodes } from "./pdf.ts";
import { keepSecret } from "./redact.ts";
import { credentialHost, credentialSite, memSecretVault, totp, type ChangeOutcome, type Vault } from "./vault.ts";

const CHANGE_RUNTIME = randomBytes(32);
const changeToken = (id: string) => createHmac("sha256", CHANGE_RUNTIME).update(id).digest();

// "Sep 28, 8:40 PM": a time in the Mac's own time zone.
export function localTime(at = new Date()): string {
  return at.toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

// ---------- strong passwords ----------

const LOWER = "abcdefghijklmnopqrstuvwxyz";
const UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const DIGITS = "0123456789";
// The fewest characters a made password has; a form that allows fewer is
// refused rather than given a weak one.
const MIN_MADE = 8;

// Safari's strong-password shape: 18 lowercase letters, one of them made an
// uppercase letter and another a digit, in three groups of six joined by
// hyphens (xxxxxx-xxxxxx-xxxxxx), 20 characters. A form whose new-password
// fields allow fewer gets as many as they allow, without hyphens. Each draw
// is uniform (randomInt), so no character is likelier than another. A form
// with passwordrules gets a password made to them (ruledPassword).
function strongPassword(maxLength?: number, rules?: string): string {
  if (rules) return ruledPassword(rules, maxLength);
  const grouped = maxLength === undefined || maxLength >= 20;
  const n = grouped ? 18 : maxLength;
  if (n < MIN_MADE) throw new Error(`the new-password field takes at most ${n} characters, too few for a strong password`);
  const chars = Array.from({ length: n }, () => LOWER[randomInt(LOWER.length)]);
  const upper = randomInt(n);
  const digit = (upper + 1 + randomInt(n - 1)) % n;
  chars[upper] = UPPER[randomInt(UPPER.length)];
  chars[digit] = DIGITS[randomInt(DIGITS.length)];
  return grouped ? [0, 6, 12].map((i) => chars.slice(i, i + 6).join("")).join("-") : chars.join("");
}

const SPECIAL = "-~!@#$%^&*_+=`|(){}[:;\"'<>,.?]";
const CLASSES: Record<string, string> = { lower: LOWER, upper: UPPER, digit: DIGITS, special: SPECIAL, "ascii-printable": LOWER + UPPER + DIGITS + SPECIAL, unicode: LOWER + UPPER + DIGITS + SPECIAL };

// A password made to a form's passwordrules, in Apple's syntax
// (minlength: 8; maxlength: 16; required: [!@#$&]), which Safari follows.
// Costco wants one of !@#$& and says so only in words, so an agent sets
// the attribute from them (09-29). It is 20 characters where the rules
// allow, lowercase letters where allowed, with one character from each
// required set, and an uppercase letter and a digit where allowed.
function ruledPassword(rules: string, maxLength?: number): string {
  let min = 20;
  let max = maxLength ?? Infinity;
  const required: string[] = [];
  let allowed = "";
  for (const part of rules.split(";")) {
    const at = part.indexOf(":");
    if (at < 0) continue;
    const key = part.slice(0, at).trim().toLowerCase();
    const value = part.slice(at + 1);
    const set = [...new Set((value.match(/\[[^\]]*\]|[a-z-]+/gi) ?? []).flatMap((t) => [...(t.startsWith("[") ? t.slice(1, -1) : CLASSES[t.toLowerCase()] ?? "")]))].join("");
    if (key === "minlength") min = Math.max(min, Number.parseInt(value, 10) || 0);
    else if (key === "maxlength") max = Math.min(max, Number.parseInt(value, 10) || max);
    else if (key === "required" && set) required.push(set);
    else if (key === "allowed") allowed += set;
  }
  const n = Math.min(min, max);
  const permitted = new Set(required.join("") + allowed || CLASSES["ascii-printable"]);
  const only = (chars: string) => [...chars].filter((c) => permitted.has(c)).join("");
  const base = only(LOWER) || [...permitted].join("");
  const sets = [...required];
  for (const chars of [UPPER, DIGITS]) {
    const set = only(chars);
    if (set && !sets.some((s) => [...s].every((c) => chars.includes(c)))) sets.push(set);
  }
  if (n < Math.max(MIN_MADE, sets.length)) throw new Error(`the form allows at most ${n} characters, too few for a strong password that meets its rules`);
  const chars = Array.from({ length: n }, () => base[randomInt(base.length)]);
  const spots = Array.from({ length: n }, (_, i) => i);
  for (const [i, set] of sets.entries()) {
    const j = i + randomInt(n - i);
    [spots[i], spots[j]] = [spots[j], spots[i]];
    chars[spots[i]] = set[randomInt(set.length)];
  }
  return chars.join("");
}

export class Passwords {
  private readonly vault: Vault;

  constructor({ vault = memSecretVault() }: { vault?: Vault } = {}) {
    this.vault = vault;
  }

  // Whether the vault opens, for browser doctor.
  async status(): Promise<{ vault: { ok: boolean; detail: string } }> {
    return { vault: await this.vault.health() };
  }

  // The usernames the vault keeps for the tab's sign-in form's site.
  async loginsFor(tab: number): Promise<{ site: string; usernames: string[] }> {
    return this.loginsAt((await loginForm(tab)).site);
  }

  // The usernames kept for a host the agent names, with no sign-in page
  // open yet: on 10-05 logins for accounts.google.com wanted a tab
  // (01a10ea8). Never includes passwords.
  async loginsAt(host: string): Promise<{ site: string; usernames: string[] }> {
    const site = httpsHost(`https://${host}`);
    return { site, usernames: (await this.vault.logins(site)).map((l) => l.username) };
  }

  // An explicit host selects the saved account; otherwise use the form's host.
  private async changedLogin(host: string, username: string | undefined, entry: string | undefined): Promise<{ login: string; site: string; current?: string }> {
    const site = entry === undefined ? host : httpsHost(`https://${entry}`);
    const destination = credentialHost(host);
    const selected = credentialHost(site);
    const paradoxReset = destination === "beta-accounts.paradoxinteractive.com" && selected === "login.paradoxplaza.com";
    if (!paradoxReset && credentialSite(selected).domain !== credentialSite(destination).domain) {
      throw new HarnessError("blocked", "the reset form is not on the selected login's site; no password was staged or filled", { effect: "none", retryable: false });
    }
    const kept = await this.vault.logins(site);
    const fits = kept.filter((l) => username === undefined || l.username === username);
    if (fits.length > 1) throw new HarnessError("invalid_argument", `several saved logins for ${site}; pass username: ${fits.map((l) => l.username).join(", ")}`);
    if (fits.length === 1) return { login: fits[0].username, site: fits[0].host, current: fits[0].password };
    if (entry !== undefined && username !== undefined) return { login: username, site };
    const seen = kept.map((l) => `${l.username} on ${l.host}`).join("; ");
    throw new HarnessError("not_content", `no login${username === undefined ? "" : ` ${username}`} is kept for ${site}${seen ? `; kept: ${seen}` : ""}; pass site: the host the login is kept for, with its username, or ${host} with a username to save a new login`);
  }

  // Fills the login the vault keeps for the tab's sign-in form's site (the
  // one named, else the only one), with no Touch ID. The result names the
  // fields filled, never the password, and where the page went when the
  // form submitted itself.
  async fill(tab: number, username?: string): Promise<{ filled: string[]; navigated?: Navigated; username: string; site: string }> {
    const form = await signInProbe(tab);
    if (!form.password && !form.username) throw new HarnessError("not_content", "no sign-in form on this page", { next: "open the page with the sign-in form, then call fill again" });
    const site = httpsHost(form.origin);
    const target = fillTarget(form);
    const kept = await this.vault.logins(site);
    if (username === undefined && kept.length > 1) throw new HarnessError("invalid_argument", `several saved logins for ${site}; pass username: ${kept.map((l) => l.username).join(", ")}`);
    const login = kept.find((l) => username === undefined || l.username === username);
    if (!login) throw new HarnessError("not_content", `no saved login${username === undefined ? "" : ` ${username}`} for ${site} in the vault${kept.length ? `; kept: ${kept.map((l) => l.username).join(", ")}` : ""}`, { next: "sign in another way" });
    const secret = form.password ? login.password : null;
    keepSecret(tab, secret);
    const res = await bridge.tab(tab, "fillLogin", [target, login.username, secret], 30000, form.frame);
    const sent = [...(form.username && login.username ? ["username"] : []), ...(secret ? ["password"] : [])];
    return { ...filledOf(res, sent, "login"), username: login.username, site };
  }

  // Types the current code of the verification-code key the vault keeps
  // for the site into the tab's code field, in whichever frame holds it.
  // The result never carries the code.
  async fillCode(tab: number, username?: string): Promise<{ filled: string[]; navigated?: Navigated; username: string; site: string }> {
    const frames = await probe(tab, "code");
    const field = frames.find((f) => f.found);
    if (!field) throw noCodeField(frames.flatMap((f) => f.methods ?? []));
    const site = httpsHost(field.origin);
    const target = fillTarget(field);
    const keys = (await this.vault.logins(site)).filter((l) => l.otpauth !== undefined && (username === undefined || l.username === username));
    if (keys.length > 1) throw new HarnessError("invalid_argument", `several logins on ${site} have verification-code keys; pass username: ${keys.map((l) => l.username).join(", ")}`);
    const key = keys[0];
    if (key?.otpauth === undefined) throw new HarnessError("not_content", `the vault keeps no verification-code key for ${username ?? "any login"} on ${site}`, { next: "use the code the site emails or texts" });
    const code = totp(key.otpauth);
    const login = key.username;
    keepSecret(tab, code);
    const res = await bridge.tab(tab, "fillCode", [target, code], 30000, field.frame);
    return { ...filledOf(res, ["code"], "code"), username: login, site };
  }

  // Keeps the authenticator key in the QR code png shows with the login
  // the vault keeps for the https page at url (the QR's account, else the
  // only one), so code types its codes with no Touch ID. A login that has
  // a key already keeps it unless replace: the vault is its only copy
  // since 11-29, and a QR anywhere on the page would otherwise overwrite
  // it unseen. The key never leaves the daemon; the result names only the
  // issuer and account, which the code shows as text.
  async setUpCode(url: string, png: Buffer, replace = false): Promise<{ kept: true; site: string; issuer: string; account: string }> {
    const site = httpsHost(url);
    const uri = (await qrCodes(png)).find((m) => m.toLowerCase().startsWith("otpauth://totp/"));
    if (!uri) throw new Error("no authenticator QR code in view on this page; open the site's authenticator-app step and scroll the code into view, then call again");
    const parsed = new URL(uri);
    const [labelIssuer = "", account = ""] = decodeURIComponent(parsed.pathname.slice(1)).split(/:(.*)/);
    const kept = await this.vault.logins(site);
    const only = kept.length === 1 && (!account || kept[0].otpauth === undefined) ? kept[0] : undefined;
    const login = kept.find((l) => l.username === account) ?? only;
    if (!login) throw new HarnessError("not_content", `none of the ${kept.length} logins the vault keeps for ${site} is ${account || labelIssuer}, so the key was not kept`, { next: "set the code up for a login the vault keeps, or use the code the site emails or texts" });
    if (login.otpauth !== undefined && !replace) throw new HarnessError("invalid_argument", `the vault already keeps a verification-code key for ${login.username} on ${login.host}, so the new one was not kept`, { next: "if the site has replaced its authenticator key, call setup-code again with replace: true" });
    await this.vault.keep([{ ...login, otpauth: uri }]);
    return { kept: true, site, issuer: parsed.searchParams.get("issuer") ?? labelIssuer, account: account || labelIssuer };
  }

  // The proposal is durable before typing. Fill still uses the saved password.
  async change(tab: number, username?: string, entry?: string, shared = false): Promise<{ filled: string[]; navigated?: Navigated; username: string; site: string; sharedWith?: string[]; newLogin?: true; stagedChange: string; proposal?: string; next: string }> {
    await this.vault.ready().catch((e: Error) => {
      throw new HarnessError("unavailable", `the vault cannot keep a new password (${e.message}), so none was made or typed`, { effect: "none", retryable: false, next: "fix what the login vault line of browser doctor names, then call change again" });
    });
    const form = (await probe(tab, "change")).find((f) => (f.fresh ?? 0) > 0);
    if (!form) throw new Error("no new-password field on this page; if its one unmarked password field takes the new password, set autocomplete=\"new-password\" on it with eval, then call change again");
    const own = httpsHost(form.origin);
    const target = fillTarget(form);
    const { login, site, current: old } = await this.changedLogin(own, username, entry);
    let current: string | null = null;
    if (form.current === "empty") {
      const saved = credentialHost(site);
      const destination = credentialHost(own);
      if (saved !== destination && (!destination.endsWith(`.${saved}`) || credentialSite(saved).domain !== credentialSite(destination).domain)) {
        throw new HarnessError("blocked", "the form asks for the current password, which is filled only on the site it is saved for", { effect: "none", retryable: false });
      }
      if (old === undefined) throw new Error(`the form asks for the current password, and no login ${login} is kept for ${site}; type it in first`);
      current = old;
    }
    const hosts = old === undefined ? [site] : [...new Set([site, ...(await this.vault.copies(login, old))])];
    const sharedWith = hosts.filter((h) => h !== site);
    if (sharedWith.length && !shared) throw new HarnessError("invalid_argument", `the login ${login} for ${site} is also kept with the same password for ${sharedWith.join(", ")}; changing it here would leave those with a password the site no longer takes. If they are all one account behind one sign-on, call change again with shared: true; otherwise change it on each site's own page. No password was made, kept, or typed`);
    const secret = strongPassword(form.maxLength, form.rules);
    const stagedChange = randomUUID().replaceAll("-", "");
    const owner = currentOwner();
    const agent = owner === undefined || form.changeReceipt !== true || typeof form.document !== "string" ? undefined : {
      owner, task: currentTask(), tab, frame: form.frame, document: form.document, before: form.outcome,
    };
    await this.vault.stage(stagedChange, { site, origin: form.origin, username: login, hosts, ...(agent ? { agent } : {}) }, old, secret).catch((e: Error) => {
      throw new HarnessError("unavailable", `the new password was not typed. The saved password is unchanged. The vault could not confirm pending change ${stagedChange}: ${e.message}`, { effect: "none", retryable: false });
    });
    keepSecret(tab, current, secret);
    const sent = [...(current ? ["current password"] : []), "new password", ...(form.fresh === 1 ? [] : ["confirm password"])];
    const filled = await bridge
      .tab(tab, "fillNewPassword", [target, current, secret], 30000, form.frame)
      .then((res) => filledOf(res, sent, "new password"))
      .catch(async (e: unknown) => {
        const why = e instanceof Error ? e.message : String(e);
        const unsent = e instanceof HarnessError && e.effect === "none";
        if (unsent && await this.vault.discardChange(stagedChange).then(() => true, () => false)) {
          throw new HarnessError("command_failed", `no password was typed (${why}); the proposal was discarded and the saved password is unchanged`, { effect: "none", retryable: false });
        }
        throw new HarnessError("command_failed", `typing the new password did not finish (${why}); the saved password is unchanged and the proposal ${stagedChange} remains pending`, {
          effect: unsent ? "none" : "possibly_effected", retryable: false,
          next: `verify the outcome first, then use browser password-change confirm ${stagedChange} or browser password-change discard ${stagedChange} in a local terminal`,
        });
      });
    const proposal = agent ? `${stagedChange}.${changeToken(stagedChange).toString("hex")}` : undefined;
    return {
      ...filled,
      username: login,
      site,
      ...(sharedWith.length ? { sharedWith } : {}),
      ...(old === undefined ? { newLogin: true as const } : {}),
      stagedChange,
      ...(proposal ? { proposal } : {}),
      next: proposal
        ? "Submit the form. On the same tab, call passwords confirm with proposal after the site shows it accepted the new password, or passwords discard after a refusal."
        : `Submit the form and verify acceptance. Then the user can run browser password-change confirm ${stagedChange}. Until then fill uses the previous password.`,
    };
  }

  async finishChange(tab: number, proposal: string, outcome: ChangeOutcome): Promise<{ confirmed: true } | { discarded: true }> {
    const match = /^([a-f0-9]{32})\.([a-f0-9]{64})$/.exec(proposal);
    if (!match || !timingSafeEqual(changeToken(match[1]), Buffer.from(match[2], "hex"))) {
      throw new HarnessError("blocked", "use the proposal from a completed password fill in this daemon session", {
        effect: "none", retryable: false, next: "if the daemon restarted, verify the site outcome and use browser password-change confirm or discard with the stagedChange ID",
      });
    }
    const id = match[1];
    const pending = await this.vault.proposedChange(id);
    const scope = pending.agent;
    if (!scope || scope.owner !== currentOwner() || scope.task !== currentTask() || scope.tab !== tab) {
      throw new HarnessError("blocked", "use the original task and tab to finish this password change, or review it from a local terminal", { effect: "none", retryable: false });
    }
    const current = (await probe(tab, "change")).find((f) => f.frame === scope.frame && f.origin === pending.origin);
    const reason = !current || current.changeReceipt !== true || current.document !== scope.document
      ? "the original password form's document is no longer available"
      : scope.before === outcome ? "the result was already visible before the password was filled"
      : current.outcome !== outcome ? "the page does not show a recognized result for this operation"
      : outcome === "accepted" && current.fresh !== 0 ? "the page shows success but the password fields are still present"
      : undefined;
    if (reason) {
      throw new HarnessError("not_content", `${reason}; the proposal is still pending`, {
        effect: "none", next: `verify the outcome, then use browser password-change ${outcome === "accepted" ? "confirm" : "discard"} ${id} in a local terminal if needed`,
      });
    }
    if (outcome === "accepted") {
      await this.vault.confirmChange(id);
      return { confirmed: true };
    }
    await this.vault.discardChange(id);
    return { discarded: true };
  }
}

export const passwords = new Passwords();

// ---------- a Safari tab's sign-in form ----------

// What a frame of the tab says it holds (probeFrames in background.js).
type Probe = { frame: number; origin: string; document?: unknown; username?: boolean; password?: boolean; found?: boolean; methods?: string[]; fresh?: number; maxLength?: number; rules?: string; current?: "empty" | "filled"; changeReceipt?: true; outcome?: ChangeOutcome };

function isProbe(p: unknown): p is Probe {
  return !!p && typeof p === "object" && "frame" in p && typeof p.frame === "number" && "origin" in p && typeof p.origin === "string";
}

// Each frame of the tab that answered, top page first.
async function probe(tab: number, what: "login" | "code" | "change"): Promise<Probe[]> {
  const frames = await bridge.request("probe", [tab, what]);
  return Array.isArray(frames) ? frames.filter(isProbe) : [];
}

// A page that asks how to send the code shows its choices before any field.
function noCodeField(methods: string[]): HarnessError {
  if (!methods.length) return new HarnessError("not_content", "no verification code field on this page", { next: "open the page that asks for the code, then call code again" });
  const next = "click the authentication app choice (the codes the vault keeps are those), then call code again";
  return new HarnessError("not_content", `no verification code field on this page; it asks how to send the code: ${methods.map((m) => JSON.stringify(m)).join(", ")}: ${next}`, { next });
}

// The site a login may be used on comes from the page itself, never from
// the caller, so a saved login can only reach the site it was saved for.
function httpsHost(origin: string): string {
  const url = URL.parse(origin);
  if (!url || url.protocol !== "https:") throw new Error("logins are filled only on https pages");
  return url.hostname;
}

function fillTarget({ origin, document }: Probe) {
  if (typeof document !== "string" || document.length === 0) throw new HarnessError("stale_view", "the browser did not identify the sign-in document; nothing was filled");
  return { origin, document };
}

// Where a login for this tab goes: the frame holding its sign-in form, top
// page first, and that frame's own site (Apple's sign-in form on
// appstoreconnect.apple.com is a frame from idmsa.apple.com). With no form,
// the top page.
async function signInProbe(tab: number): Promise<Probe> {
  const frames = await probe(tab, "login");
  const form = frames.find((f) => f.username || f.password) ?? frames[0];
  if (!form) throw new Error("the page did not answer; reload it with goto and try again");
  return form;
}

export async function loginForm(tab: number): Promise<{ site: string; frame: number; username: boolean; password: boolean }> {
  const form = await signInProbe(tab);
  return { site: httpsHost(form.origin), frame: form.frame, username: form.username === true, password: form.password === true };
}
