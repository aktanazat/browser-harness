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
// replace. 11-20: a change made on a Mac whose store did not exist yet
// failed every fill after it; the first keep now makes the store, and
// change proves it can keep one before it makes any
// (passwords.ts).

import { createHmac } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { parse } from "tldts";
import { memSecretStore } from "./mem-secret.ts";

// otpauth: the login's verification-code key, an otpauth://totp/ URI.
export type Login = { username: string; password: string; host: string; otpauth?: string };

export type Vault = {
  // Searches the hostname, then parents up to its own registrable site.
  logins(host: string): Promise<Login[]>;
  // Keeps each login for its host, dropping www. only within the same site.
  // Replaces the password for the same username there; first keep makes the store.
  keep(logins: Login[]): Promise<void>;
  // Makes the store if need be and proves a write to it lands, or throws
  // why it cannot keep a login.
  ready(): Promise<void>;
  // Where mem-secret is, the key's source, and the store's state, in plain
  // words, for status and doctor; never throws.
  health(): Promise<{ ok: boolean; detail: string }>;
  // Every host the vault keeps username for with password: the copies of
  // one login an account uses on several sites.
  copies(username: string, password: string): Promise<string[]>;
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
const PUBLISHED_CONTENT = /(?:^|\.)(?<host>(?:docs|sites|script)\.google\.com|forms\.(?:office|microsoft)\.com)$/;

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
  const q = new URL(uri).searchParams;
  const digits = Number(q.get("digits") ?? 6);
  const period = Number(q.get("period") ?? 30);
  const bits = [...(q.get("secret") ?? "").toUpperCase().replace(/[=\s-]/g, "")].map((c) => {
    const v = BASE32.indexOf(c);
    if (v < 0) throw new Error("the vault's verification-code key is not base32");
    return v.toString(2).padStart(5, "0");
  }).join("");
  const secret = Buffer.from((bits.match(/.{8}/g) ?? []).map((b) => Number.parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(now / 1000 / period)));
  const mac = createHmac((q.get("algorithm") ?? "SHA1").toLowerCase(), secret).update(counter).digest();
  const n = mac.readUInt32BE(mac[mac.length - 1] & 0xf) & 0x7fffffff;
  return String(n % 10 ** digits).padStart(digits, "0");
}

export function memSecretVault(dir = LOGINS_DIR): Vault & { rebuild(logins: Login[], options?: { replace?: boolean }): Promise<void> } {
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

  // The values the store keeps under vars.
  async function values(vars: string[]): Promise<Map<string, string>> {
    const env = new Map<string, string>();
    if (!vars.length) return env;
    const out = await store.call(["run", ...vars, "--", "/usr/bin/env"]);
    const wanted = new Set(vars);
    for (const line of out.split("\n")) {
      const name = line.slice(0, line.indexOf("="));
      if (wanted.has(name)) env.set(name, line.slice(name.length + 1));
    }
    return env;
  }

  // Removes the names stale picks from those the store keeps.
  async function write(set: Record<string, string>, stale: (kept: string[]) => string[]): Promise<void> {
    const { names: kept = [] } = await store.open(true);
    await store.call(["batch"], JSON.stringify({ version: 1, set, remove: stale(kept).filter((n) => !(n in set)) }));
  }

  // What replacing every login kept with set would undo, by name alone.
  async function undone(set: Record<string, string>): Promise<Undone> {
    const { names: all = [] } = await store.open(true);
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

  return {
    async logins(requested) {
      let host = credentialHost(requested);
      let p = prefix(host);
      const { domain } = credentialSite(host);
      const all = (await store.call(["list"])).split("\n");
      for (;;) {
        const vars = all.filter(n => n.startsWith(p));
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
        p = prefix(host);
      }
    },

    async copies(username, password) {
      const all = (await store.call(["list"])).split("\n").filter((n) => n.startsWith("LOGIN_") && (n.endsWith("_USERNAME") || n.endsWith("_PASSWORD")));
      const env = await values(all);
      return all.flatMap((n) => {
        if (!n.endsWith("_USERNAME") || env.get(n) !== username) return [];
        return env.get(`${n.slice(0, -"_USERNAME".length)}_PASSWORD`) === password ? [hostOf(n)] : [];
      }).sort();
    },

    keep: (logins) => write(entries(logins), () => []),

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
    rebuild: async (logins, { replace = false } = {}) => {
      const set = entries(logins);
      if (!replace) {
        const { dropped, changed, kept } = await undone(set);
        if (dropped || changed) throw new Error(`the rebuild would drop ${dropped} and change ${changed} of the ${kept} logins the vault keeps, which may include passwords changed or codes set up since the export; nothing was replaced. Pass --replace to replace them anyway`);
      }
      await write(set, (kept) => kept.filter((n) => n.startsWith("LOGIN_")));
    },
  };
}
