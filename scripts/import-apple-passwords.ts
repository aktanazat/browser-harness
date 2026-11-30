// Rebuilds the logins this Mac keeps (daemon/vault.ts) from the file Apple
// Passwords writes with File > Export All Passwords to File, then deletes
// that file, which holds every password in plain text. Verification-code
// keys (its OTPAuth column) are kept with their logins, so code fills need
// no Touch ID either. Prints counts and hosts, never a username or password.
// A rebuild that would drop or change any login the vault keeps refuses
// unless --replace is passed: since 11-29 changed passwords and setup
// codes live in the vault alone, so an older export would undo them.
//
//   bun scripts/import-apple-passwords.ts [--replace] /path/to/Passwords.csv

import { readFileSync, rmSync } from "node:fs";
import { parseCsv } from "../daemon/csv.ts";
import { type Login, memSecretVault, refusal } from "../daemon/vault.ts";

const replace = process.argv.includes("--replace");
const file = process.argv.slice(2).find((a) => a !== "--replace");
if (!file) {
  console.error("usage: bun scripts/import-apple-passwords.ts [--replace] /path/to/Passwords.csv");
  process.exit(2);
}
const [header = [], ...records] = parseCsv(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
const [url, username, password] = ["URL", "Username", "Password"].map((name) => header.indexOf(name));
if (url < 0 || username < 0 || password < 0 || !header.includes("Title") || !header.includes("Notes")) {
  console.error("not an Apple Passwords export; the file was left untouched");
  process.exit(1);
}
const otp = header.indexOf("OTPAuth");
try {
  const logins = new Map<string, Login>();
  const skipped = new Map<string, string[]>();
  for (const r of records) {
    const site = URL.parse(r[url] ?? "");
    const host = site && /^https?:$/.test(site.protocol) ? site.hostname.replace(/^www\./, "") : "";
    const key = r[otp] ?? "";
    const login = { host, username: r[username] ?? "", password: r[password] ?? "", ...(/^otpauth:\/\/totp\/\S+$/.test(key) ? { otpauth: key } : {}) };
    const why = host ? refusal(login) : "no website";
    if (why) skipped.set(why, [...(skipped.get(why) ?? []), host]);
    else logins.set(`${host}\n${login.username}`, login);
  }
  await memSecretVault().rebuild([...logins.values()], { replace });
  console.log(`kept ${logins.size} logins for ${new Set([...logins.values()].map((l) => l.host)).size} sites, ${[...logins.values()].filter((l) => l.otpauth).length} with a verification-code key`);
  for (const [why, hosts] of skipped) {
    const named = [...new Set(hosts.filter(Boolean))];
    console.log(`skipped ${hosts.length} (${why})${named.length ? `: ${named.join(", ")}` : ""}`);
  }
} finally {
  rmSync(file);
  console.log("removed the recognized plaintext export");
}
