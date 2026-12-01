// Logins and their verification-code keys kept on this Mac only, the one
// source of every fill, code, and login list, so none needs Touch ID: a
// mem-secret store of their own (sops and age), sealed to this Mac's age
// key alone and never synced, so no other host can open them. It was
// built from an Apple Passwords export (scripts/import-apple-passwords.ts).
// On 10-13 the user chose fewer prompts over Apple Passwords asking on
// every fill; on 10-23, that no website login sit where the VPS can read
// it; on 11-13, that Apple Passwords never be asked for a password or a
// code; on 11-29, that a changed password or a setup code be kept here
// alone, so a rebuild from an export refuses to undo one unless told to
// The first keep makes the store. A proposed password is encrypted
// separately until the user confirms it.

import { createHmac } from "node:crypto";
import { mkdir, open } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { parse } from "tldts";
import { HarnessError } from "./failures.ts";
import { tryLock } from "./flock.ts";
import { memSecretStore, secretValues } from "./mem-secret.ts";

// otpauth: the login's verification-code key, an otpauth://totp/ URI.
export type Login = { username: string; password: string; host: string; otpauth?: string };

export type ChangeOutcome = "accepted" | "rejected";
export type ChangeAccount = {
  site: string; origin: string; username: string; hosts: string[];
  agent?: { owner: number; task?: string; tab: number; frame: number; document: string; before?: ChangeOutcome };
};
type Proposal = ChangeAccount & { password: string; previous: string | null };
const CHANGE = "PASSWORD_CHANGE_";

function changeKey(id: string): string {
  if (!/^[a-f0-9]{32}$/.test(id)) throw new Error("invalid password change id");
  return `${CHANGE}${id.toUpperCase()}`;
}

const fingerprint = (secret: string | undefined) => secret === undefined ? null : new Bun.CryptoHasher("sha256").update(secret).digest("hex");

export type Vault = {
  // Searches the hostname, then parents up to its own registrable site.
  logins(host: string): Promise<Login[]>;
  // Keeps each login for its host, dropping www. only within the same site.
  // Replaces the password for the same username there; first keep makes the store.
  keep(logins: Login[]): Promise<void>;
  setAuthenticator(host: string, username: string, uri: string, replace: boolean): Promise<void>;
  // Makes the store if need be and proves a write to it lands, or throws
  // why it cannot keep a login.
  ready(): Promise<void>;
  // Where mem-secret is, the key's source, and the store's state, in plain
  // words, for status and doctor; never throws.
  health(): Promise<{ ok: boolean; detail: string }>;
  // Every host the vault keeps username for with password: the copies of
  // one login an account uses on several sites.
  copies(username: string, password: string): Promise<string[]>;
  stage(id: string, account: ChangeAccount, previous: string | undefined, password: string): Promise<void>;
  discardChange(id: string): Promise<void>;
  proposedChange(id: string): Promise<ChangeAccount>;
  confirmChange(id: string): Promise<void>;
};

// What a rebuild would undo of the logins kept: those it would drop, and
// those whose password or verification-code key it would change.
type Undone = { dropped: number; changed: number; kept: number };

const LOGINS_DIR = join(homedir(), ".config", "engram-logins");

// What ready writes to prove a write lands: the time of the last proof,
// no secret, and no login (logins are LOGIN_ names).
const PROBE = "HARNESS_VAULT_PROBE";

const HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;

// LOGIN_<HOST>___<ID>_USERNAME, _PASSWORD and _OTPAUTH: the host upper-cased with "."
// as "_" and "-" as "__", and ID from the username. No DNS label starts or
// ends with "-", so a host makes runs of one "_" or an even number, never
// three: no two hosts share a prefix (shop-goodwill.com and
// shop.goodwill.com stay apart), and "___" ends the host.
function prefix(host: string): string {
  if (!HOST.test(host)) throw new Error(`the vault keeps no logins for ${host}`);
  return `LOGIN_${host.toUpperCase().replaceAll("-", "__").replaceAll(".", "_")}___`;
}

function names(host: string, username: string): { username: string; password: string; otpauth: string } {
  const key = `${prefix(host)}${new Bun.CryptoHasher("sha256").update(username).digest("hex").slice(0, 12).toUpperCase()}`;
  return { username: `${key}_USERNAME`, password: `${key}_PASSWORD`, otpauth: `${key}_OTPAUTH` };
}

// The host a LOGIN_ name is kept for: prefix read back, its first run of
// three "_" ending the host.
function hostOf(name: string): string {
  let host = "";
  for (const [part] of name.slice("LOGIN_".length).matchAll(/_+|[^_]+/g)) {
    if (part.length === 3 && part[0] === "_") return host;
    host += part[0] !== "_" ? part.toLowerCase() : part.length === 1 ? "." : "-".repeat(part.length / 2);
  }
  return host;
}

// Why the vault cannot keep login, or undefined when it can.
export function refusal(login: Login): string | undefined {
  if (!HOST.test(credentialHost(login.host))) return `the vault keeps no logins for ${login.host}`;
  if (!login.username || !login.password) return "the vault keeps no empty username or password";
  if (/[\n\\]/.test(login.username + login.password)) return "the vault keeps no value with a line break or backslash";
  return undefined;
}

// These hosts let unrelated users publish forms or scripts under the provider's domain.
export const PUBLISHED_CONTENT = /(?:^|\.)(?<host>(?:docs|sites|script)\.google\.com|forms\.(?:office|microsoft)\.com)$/;

export function credentialSite(host: string): { domain: string; brand?: string } {
  const publisher = PUBLISHED_CONTENT.exec(host)?.groups?.host;
  if (publisher) return { domain: publisher };
  const site = parse(host, { allowPrivateDomains: true, extractHostname: false });
  const label = site.domainWithoutSuffix;
  const brand = site.isIcann && !site.isPrivate && label && label.length >= 3 && /[a-z]/.test(label) ? label.replaceAll("-", "") : undefined;
  return { domain: site.domain ?? host, brand };
}

export function credentialHost(host: string): string {
  const lower = host.toLowerCase();
  if (!lower.startsWith("www.")) return lower;
  const without = lower.slice(4);
  return credentialSite(lower).domain === credentialSite(without).domain ? without : lower;
}

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

// The current code of an otpauth://totp/ key (RFC 6238), as an
// authenticator app shows it.
export function totp(uri: string, now = Date.now()): string {
  const url = URL.parse(uri);
  if (/[\p{Cc}\\]/u.test(uri) || url?.protocol !== "otpauth:" || url.hostname !== "totp" || url.username || url.password) {
    throw new Error("the verification-code key must be a TOTP URI without control characters or backslashes");
  }
  const q = url.searchParams;
  const digits = Number(q.get("digits") ?? 6);
  const period = Number(q.get("period") ?? 30);
  const algorithm = (q.get("algorithm") ?? "SHA1").toUpperCase();
  if (!Number.isInteger(digits) || digits < 6 || digits > 8 || !Number.isInteger(period) || period < 15 || period > 120) throw new Error("the verification-code key has invalid digits or period");
  if (algorithm !== "SHA1" && algorithm !== "SHA256" && algorithm !== "SHA512") throw new Error("the verification-code key needs SHA1, SHA256, or SHA512");
  const bits = [...(q.get("secret") ?? "").toUpperCase().replace(/[=\s-]/g, "")].map((c) => {
    const v = BASE32.indexOf(c);
    if (v < 0) throw new Error("the vault's verification-code key is not base32");
    return v.toString(2).padStart(5, "0");
  }).join("");
  const secret = Buffer.from((bits.match(/.{8}/g) ?? []).map((b) => Number.parseInt(b, 2)));
  if (!secret.length) throw new Error("the verification-code key is empty");
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(now / 1000 / period)));
  const mac = createHmac(algorithm.toLowerCase(), secret).update(counter).digest();
  const n = mac.readUInt32BE(mac[mac.length - 1] & 0xf) & 0x7fffffff;
  return String(n % 10 ** digits).padStart(digits, "0");
}

export function memSecretVault(dir = LOGINS_DIR): Vault & {
  rebuild(logins: Login[], options?: { replace?: boolean }): Promise<void>;
} {
  const store = memSecretStore(dir, "vault");

  // The names and values logins are kept under.
  function entries(logins: Login[]): Record<string, string> {
    const set: Record<string, string> = {};
    for (const login of logins) {
      const why = refusal(login);
      if (why) throw new Error(why);
      const v = names(credentialHost(login.host), login.username);
      set[v.username] = login.username;
      set[v.password] = login.password;
      if (login.otpauth !== undefined) set[v.otpauth] = login.otpauth;
    }
    return set;
  }

  const values = (vars: string[]) => secretValues(store, vars);

  async function batch(set: Record<string, string>, remove: string[] = []): Promise<void> {
    await store.call(["batch"], JSON.stringify({ version: 1, set, remove }));
  }

  async function write(work: (kept: string[]) => Promise<void>): Promise<void> {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const lock = await open(join(dir, ".harness-write.lock"), "a", 0o600);
    try {
      if (!(await tryLock(lock.fd))) throw new Error("another operation is writing the login vault; nothing changed");
      const { names: kept = [] } = await store.open(true);
      await work(kept);
    } finally {
      await lock.close();
    }
  }

  const decode = (entry: string): Proposal => JSON.parse(Buffer.from(entry, "base64").toString("utf8"));
  const loginKeys = ({ hosts, username }: ChangeAccount) => hosts.map((host) => names(credentialHost(host), username).password);

  async function readChange(id: string, kept: string[]): Promise<Proposal> {
    const key = changeKey(id);
    if (!kept.includes(key)) throw new Error("no pending password change with that id");
    const entry = (await values([key])).get(key);
    if (entry === undefined) throw new Error("no pending password change with that id");
    return decode(entry);
  }

  async function unchanged(keys: string[], before: string | null, kept: string[]): Promise<void> {
    const current = await values(keys.filter((key) => kept.includes(key)));
    if (keys.some((key) => fingerprint(current.get(key)) !== before)) {
      throw new Error("the saved login changed after the password proposal was prepared; no password was replaced");
    }
  }

  // What replacing every login kept with set would undo, by name alone.
  async function undone(set: Record<string, string>, all: string[]): Promise<Undone> {
    const kept = all.filter((n) => n.startsWith("LOGIN_"));
    const users = kept.filter((n) => n.endsWith("_USERNAME"));
    const env = await values(kept);
    let dropped = 0;
    let changed = 0;
    for (const n of users) {
      const key = n.slice(0, -"_USERNAME".length);
      if (!(n in set)) dropped++;
      else if (env.get(`${key}_PASSWORD`) !== set[`${key}_PASSWORD`] || (env.has(`${key}_OTPAUTH`) && env.get(`${key}_OTPAUTH`) !== set[`${key}_OTPAUTH`])) changed++;
    }
    return { dropped, changed, kept: users.length };
  }

  async function readLogins(requested: string, all: string[]): Promise<Login[]> {
    let host = credentialHost(requested);
    const { domain } = credentialSite(host);
    for (;;) {
      const p = prefix(host);
      const vars = all.filter((n) => n.startsWith(p));
      if (vars.length > 0) {
        const env = await values(vars);
        const logins = vars.flatMap((n) => {
          if (!n.endsWith("_USERNAME")) return [];
          const key = n.slice(0, -"_USERNAME".length);
          const username = env.get(n);
          const password = env.get(`${key}_PASSWORD`);
          const otpauth = env.get(`${key}_OTPAUTH`);
          return username && password ? [{ username, password, host, ...(otpauth ? { otpauth } : {}) }] : [];
        });
        if (logins.length) return logins.sort((a, b) => a.username.localeCompare(b.username));
      }
      if (host === domain || !host.endsWith(`.${domain}`)) return [];
      host = host.slice(host.indexOf(".") + 1);
    }
  }

  return {
    async logins(requested) {
      return readLogins(requested, (await store.call(["list"])).split("\n"));
    },

    async copies(username, password) {
      const all = new Set((await store.call(["list"])).split("\n"));
      const usernames = [...all].filter((n) => n.startsWith("LOGIN_") && n.endsWith("_USERNAME"));
      const userValues = await values(usernames);
      const matching = usernames.filter(n => userValues.get(n) === username).map(n => `${n.slice(0, -"_USERNAME".length)}_PASSWORD`).filter(n => all.has(n));
      const passwords = await values(matching);
      return matching.filter(n => passwords.get(n) === password).map(hostOf).sort();
    },

    keep: (logins) => write(() => batch(entries(logins))),

    setAuthenticator: (host, username, uri, replace) => write(async (kept) => {
      const login = (await readLogins(host, kept)).find((item) => item.username === username);
      if (!login) throw new HarnessError("not_content", "the QR names a different account than the logins kept for this site; no key was kept", { next: "open authenticator setup for the login you intend to use" });
      if (login.otpauth !== undefined && !replace) throw new HarnessError("invalid_argument", `the vault already keeps a verification-code key for ${username} on ${login.host}, so the new one was not kept`, { next: "if the site has replaced its authenticator key, call setup-code again with replace: true" });
      totp(uri);
      await batch({ [names(login.host, username).otpauth]: uri });
    }),

    stage: (id, account, previous, password) => write(async (kept) => {
      const why = refusal({ host: account.site, username: account.username, password });
      if (why) throw new Error(why);
      const key = changeKey(id);
      const keys = new Set(loginKeys(account));
      const existing = await values(kept.filter((name) => name.startsWith(CHANGE)));
      for (const [name, value] of existing) {
        if (name === key || loginKeys(decode(value)).some((k) => keys.has(k))) {
          throw new Error(`this login already has password change ${name.slice(CHANGE.length).toLowerCase()} pending`);
        }
      }
      const before = fingerprint(previous);
      await unchanged([...keys], before, kept);
      const proposal = Buffer.from(JSON.stringify({ ...account, password, previous: before })).toString("base64");
      await batch({ [key]: proposal });
    }),

    async proposedChange(id) {
      const { site, origin, username, hosts, agent } = await readChange(id, (await store.call(["list"])).split("\n"));
      return { site, origin, username, hosts, ...(agent ? { agent } : {}) };
    },

    confirmChange: (id) => write(async (kept) => {
      const proposal = await readChange(id, kept);
      await unchanged(loginKeys(proposal), proposal.previous, kept);
      const logins = proposal.hosts.map((host) => ({ host, username: proposal.username, password: proposal.password }));
      await batch(entries(logins), [changeKey(id)]);
    }),

    discardChange: (id) => write(async (kept) => {
      await readChange(id, kept);
      await batch({}, [changeKey(id)]);
    }),

    // A store that only reads (its folder not writable, say) fails here,
    // through the same mem-secret batch a keep runs.
    ready: async () => {
      await store.open(true);
      await store.call(["batch"], JSON.stringify({ version: 1, set: { [PROBE]: new Date().toISOString() }, remove: [] }));
    },

    health: () =>
      store.open(false).then(
        ({ memSecret, key, names }) => ({
          ok: true,
          detail: `mem-secret ${memSecret}, key from ${key}; ${names === undefined ? `${dir} is not made yet: the first changed password makes it` : `${dir} opens and keeps ${names.filter((n) => n.endsWith("_USERNAME")).length} logins`}`,
        }),
        (e: Error) => ({ ok: false, detail: e.message }),
      ),

    // Replaces every login kept with logins. Since 11-29 a changed password
    // or a setup code lives in the vault alone, so a rebuild from an older
    // export would undo it: without replace, one that would drop or change
    // any login kept refuses, naming only how many.
    rebuild: (logins, { replace = false } = {}) => write(async (kept) => {
      const set = entries(logins);
      if (!replace) {
        const { dropped, changed, kept: before } = await undone(set, kept);
        if (dropped || changed) throw new Error(`the rebuild would drop ${dropped} and change ${changed} of the ${before} logins the vault keeps, which may include passwords changed or codes set up since the export; nothing was replaced. Pass --replace to replace them anyway`);
      }
      await batch(set, kept.filter((n) => n.startsWith("LOGIN_") && !(n in set)));
    }),
  };
}
