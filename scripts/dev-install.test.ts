// Deploys must preserve the installed history before touching a release or native app.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bridgeHash } from "../daemon/codehash.ts";

let root: string;
let checkout: string;
let home: string;
let data: string;
let releases: string;
let current: string;
let base: string;
let installed: string;
let descendant: string;
let sibling: string;
let env: NodeJS.ProcessEnv;
const checkpointAccepted = 73;

function git(...args: string[]): string {
  const result = Bun.spawnSync(["git", "-c", "core.hooksPath=/dev/null", "-C", checkout, ...args], { env, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}
function short(commit: string): string { return git("rev-parse", "--short=7", commit); }
// renamed: a Browser Harness release, which has cli/browser.ts; Safari
// Harness's releases, from before 11-27, do not. split: one that runs a
// daemon for each browser (daemon/front.ts DAEMONS), as since 11-29.
function release(id: string, format = 2, renamed = true, split = renamed): string {
  const path = join(releases, id);
  mkdirSync(join(path, "daemon"), { recursive: true });
  writeFileSync(join(path, "daemon/codehash.ts"), "");
  writeFileSync(join(path, "daemon/main.ts"), 'import "./replay.ts";\n');
  writeFileSync(join(path, "daemon/mcp.ts"), 'import "./replay.ts";\n');
  writeFileSync(join(path, "daemon/replay.ts"), "export const result = true;\n");
  writeFileSync(join(path, "package.json"), JSON.stringify({ safariHarnessCheckpointFormat: format }));
  mkdirSync(join(path, "scripts"), { recursive: true });
  copyFileSync(join(import.meta.dir, "deploy-checkpoints.ts"), join(path, "scripts/deploy-checkpoints.ts"));
  if (renamed) {
    mkdirSync(join(path, "cli"), { recursive: true });
    writeFileSync(join(path, "cli/browser.ts"), 'import "../daemon/replay.ts";\n');
  }
  if (split) writeFileSync(join(path, "daemon/front.ts"), "export const DAEMONS = {};\n");
  return path;
}
function select(id: string, absolute = false): void {
  rmSync(current, { force: true });
  release(id);
  symlinkSync(absolute ? join(releases, id) : `releases/${id}`, current);
}
function running(path = ""): void {
  writeFileSync(join(home, "health.json"), JSON.stringify({ root: path, extension: { connectedAt: 1 } }));
}
function invoke(...targets: string[]) {
  return Bun.spawnSync(["/bin/bash", join(checkout, "scripts/dev-install.sh"), ...targets], { env, stdout: "pipe", stderr: "pipe" });
}
function expectRefused(target: string, message: string): void {
  const before = readlinkSync(current);
  const result = invoke(target);
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain(message);
  expect(readlinkSync(current)).toBe(before);
  expect(existsSync(join(data, ".current.new"))).toBe(false);
  expect(existsSync(join(home, "checkpoint-accepted"))).toBe(false);
}
function expectAccepted(...targets: string[]): void {
  const result = invoke(...targets);
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(checkpointAccepted);
  expect(readFileSync(join(home, "checkpoint-accepted"), "utf8")).toBe("check\n");
  expect(existsSync(join(data, ".current.new"))).toBe(false);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "safari-deploy-ancestry-"));
  checkout = join(root, "checkout");
  home = join(root, "home");
  data = join(home, ".local/share/browser-harness");
  releases = join(data, "releases");
  current = join(data, "current");
  mkdirSync(join(checkout, "scripts"), { recursive: true });
  mkdirSync(join(checkout, "daemon"));
  mkdirSync(releases, { recursive: true });
  copyFileSync(join(import.meta.dir, "dev-install.sh"), join(checkout, "scripts/dev-install.sh"));
  copyFileSync(join(import.meta.dir, "deploy-checkpoints.ts"), join(checkout, "scripts/deploy-checkpoints.ts"));
  writeFileSync(join(checkout, "daemon/codehash.ts"), "");
  const boundaries = join(root, "boundaries.sh");
  // Run the real installer and checkpoint reader, but never acquire the real
  // install lock, contact its daemon, or continue into native app installation.
  writeFileSync(boundaries, `
lockf() {
  case "$4" in "$HOME/.local/share/browser-harness/routines/.locks/"*.run) command lockf "$@"; return ;; esac
  [ "$4" = /private/var/tmp/browser-harness-install.flock ] || return 99
  shift 4
  command lockf -k -t 0 "$HOME/install.lock" "$@"
}
pgrep() {
  if [ -n "\${WEBKIT_FIXTURE:-}" ] && [[ "$*" = *"/webkit/Harness Browser.app/"* ]]; then
    [ "\${WEBKIT_FIXTURE:-}" != first ] || [ -e "$HOME/first-webkit-installed" ]; return
  fi
  [ "\${PAIR_FIXTURE:-}" = socket-only ] && [ "$*" = '-x Safari' ]
}
sleep() { return 0; }
curl() {
  case "$*" in
    *":37336/health?bridge-tabs")
      [ -e "$HOME/.local/share/browser-harness/webkit-deploying" ] && [ -e "$HOME/webkit-daemon-drained" ] || return 98
      command cat "$HOME/webkit-inventory"; return ;;
    *":37336/shutdown")
      printf 'drained\\n' >"$HOME/webkit-daemon-drained"
      jq '.pid += 1 | .code = "new"' "$HOME/webkit-health.json" >"$HOME/health.next"
      command mv "$HOME/health.next" "$HOME/webkit-health.json"
      printf '{"ok":true,"inFlight":0}'; return ;;
    *":37336/health")
      command cat "$HOME/webkit-health.json"; return ;;
  esac
  case "$*" in */shutdown*) if [ -n "\${DEPLOY_THROUGH:-}" ]; then
    command cp "$HOME/.local/share/browser-harness/deploying" "$HOME/deploying-seen" 2>/dev/null
    if [ -n "\${PAIR_FIXTURE:-}" ]; then
      local selected code
      selected="$(readlink "$HOME/.local/share/browser-harness/current")"
      code="$(command cat "$HOME/.local/share/browser-harness/$selected/daemon/codehash.ts")"
      jq --arg root "$HOME/.local/share/browser-harness/$selected" --arg code "$code" '.pid += 1 | .root = $root | .code = $code | .extension = {}' "$HOME/health.json" >"$HOME/health.next"
    else
      jq '.pid = 2 | .code = "new"' "$HOME/health.json" >"$HOME/health.next"
    fi
    command mv "$HOME/health.next" "$HOME/health.json"
  fi ;; esac
  command cat "$HOME/health.json"
}
bun() {
  if [ "$1" = install ] && [ "\${DEPENDENCY_FIXTURE:-}" = 1 ]; then
    [ "$2" = --cwd ] && [ "$4" = --frozen-lockfile ] && [ "$5" = --production ] || return 99
    command mkdir -p "$3/node_modules"
    printf 'installed\\n' >>"$HOME/dependency-installs"
    return
  fi
  if [ "$1" = -e ]; then "$REAL_BUN" "$@"; return; fi
  if [ "$1" = "$CHECKPOINTS" ] && [ "$2" = check ]; then
    "$REAL_BUN" "$@" || return $?
    printf '%s\\n' check > "$HOME/checkpoint-accepted"
    [ -z "\${DEPLOY_THROUGH:-}" ] || return 0
    return ${checkpointAccepted}
  fi
  [ -n "\${DEPLOY_THROUGH:-}" ] || return 99
  case "$1" in
    */scripts/deploy-checkpoints.ts) "$REAL_BUN" "$@" ;;
    */daemon/codehash.ts)
      if [ "\${2:-}" = "--webkit" ]; then command cat "$3/.fixture-bridge-code"; return; fi
      if [ -n "\${PAIR_FIXTURE:-}" ]; then command cat "$1"; else echo new; fi ;;
    */daemon/bridge-pairing.ts) "$REAL_BUN" "$@" ;;
    */cli/browser.ts)
      [ "\${WEBKIT_FIXTURE:-}" = first ] && [ "$*" = "$1 daemon install webkit" ] || return 99
      [ -e "$HOME/.local/share/browser-harness/webkit-deploying" ] || return 98
      touch "$HOME/first-webkit-installed" "$HOME/Library/LaunchAgents/at.aktan.browser-harness.webkit-bridge.plist"
      jq --arg code "$WEBKIT_TARGET_CODE" --arg fault "\${WEBKIT_FAULT:-}" '
        .ok = true | .pid = 4 | .code = "new" |
        .extension = (if $fault == "no-hello" then {} else {connectedAt:2,started:12,code:$code} end)
      ' "$HOME/webkit-health.json" >"$HOME/health.next"
      command mv "$HOME/health.next" "$HOME/webkit-health.json" ;;
    *) return 99 ;;
  esac
}
xcodebuild() {
  [ -n "\${PAIR_FIXTURE:-}" ] || return 99
  [ "$1" != -checkFirstLaunchStatus ] || return 0
  local build input
  while [ "$#" -gt 0 ]; do
    case "$1" in
      -derivedDataPath) shift; build="$1" ;;
      BROWSER_HARNESS_PAIR_INPUT=*) input="\${1#*=}" ;;
    esac
    shift
  done
  [ -n "$build" ] && [ -n "$input" ] || return 99
  local resource="$build/Build/Products/Debug/Safari Harness.app/Contents/PlugIns/Safari Harness Extension.appex/Contents/Resources"
  command mkdir -p "$resource"
  if [ "$PAIR_FIXTURE" = mismatch ]; then
    (umask 077; /bin/dd if=/dev/zero of="$resource/bridge-pairing" bs=32 count=1 2>/dev/null)
  elif [ "$PAIR_FIXTURE" = public ]; then
    /usr/bin/install -m 644 "$input" "$resource/bridge-pairing"
  else
    /usr/bin/install -m 600 "$input" "$resource/bridge-pairing"
  fi
}
lsregister() { [ -n "\${DEPLOY_THROUGH:-}" ] || return 99; }
pluginkit() {
  [ "\${DEPLOY_THROUGH:-}" = 1 ] && [ "\${DEPLOY_FAULT:-}" != registration ] || return 1
  if [ "\${PAIR_FIXTURE:-}" = socket-only ]; then
    local build
    build="$(command cat "$HOME/copied-bundle")"
    jq --arg bundle "$build" '.extension = (if $bundle == "previous" then {connectedAt: 2, started: 21} else {connectedAt: 2} end)' "$HOME/health.json" >"$HOME/health.next"
    command mv "$HOME/health.next" "$HOME/health.json"
  fi
}
launchctl() {
  [ -n "\${WEBKIT_FIXTURE:-}" ] || return 99
  case "$1" in
    kickstart)
      if [[ "$3" = */at.aktan.browser-harness.daemon.webkit ]]; then
        printf 'restarted\\n' >"$HOME/webkit-daemon-drained"
        jq '.pid = 4 | .code = "new"' "$HOME/webkit-health.json" >"$HOME/health.next"
        command mv "$HOME/health.next" "$HOME/webkit-health.json"
        return
      fi
      [[ "$3" = */at.aktan.browser-harness.webkit-bridge ]] || return 98
      [ -e "$HOME/.local/share/browser-harness/webkit-deploying" ] || return 98
      local selected digest
      selected="$(readlink "$HOME/.local/share/browser-harness/current")"
      digest="$(command cat "$HOME/.local/share/browser-harness/$selected/.fixture-bridge-code")"
      if [ "$digest" = "$WEBKIT_TARGET_CODE" ]; then
        [ "\${WEBKIT_FAULT:-}" != kickstart ] || return 1
        [ "\${WEBKIT_FAULT:-}" != stale-code ] || digest="$WEBKIT_OLD_CODE"
      fi
      jq --arg code "$digest" '.extension |= (.started += 1 | .code = $code) | .tabs = 0' "$HOME/webkit-health.json" >"$HOME/health.next"
      command mv "$HOME/health.next" "$HOME/webkit-health.json"
      ;;
    bootout|bootstrap) return 0 ;;
    print) return 1 ;;
    *) return 98 ;;
  esac
}
rsync() {
  [ "\${DEPLOY_THROUGH:-}" = 1 ] || return 1
  printf '%s\\n' copied >>"$HOME/app-copies"
  if [ -n "\${PAIR_FIXTURE:-}" ]; then
    if [ -f "$3/Contents/PlugIns/Safari Harness Extension.appex/Contents/Resources/bridge-pairing" ]; then
      echo paired >"$HOME/copied-bundle"
      [ "$PAIR_FIXTURE" != rejected ]
    else
      echo previous >"$HOME/copied-bundle"
    fi
  fi
}
codesign() {
  [ "\${DEPLOY_THROUGH:-}" = 1 ] && [ "\${DEPLOY_FAULT:-}" != sign ] || return 1
  [ "$*" = '--verify --deep /Applications/Safari Harness.app' ] || { [ -n "\${PAIR_FIXTURE:-}" ] && [ -d "$3" ]; }
}
ditto() {
  [ "\${DEPLOY_THROUGH:-}" = 1 ] || return 1
  if [ -n "\${PAIR_FIXTURE:-}" ] && [ "$1" = -x ] && [ ! -s "$3" ]; then
    command mkdir -p "$4/Safari Harness.app"
  elif [ -n "\${PAIR_FIXTURE:-}" ]; then
    /usr/bin/ditto "$@"
  fi
}
`);
  env = {
    ...process.env,
    HOME: home,
    BASH_ENV: boundaries,
    REAL_BUN: process.execPath,
    BROWSER_HARNESS_HTTP: "http://127.0.0.1:47334",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Installer test",
    GIT_AUTHOR_EMAIL: "installer@example.test",
    GIT_COMMITTER_NAME: "Installer test",
    GIT_COMMITTER_EMAIL: "installer@example.test",
    GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z",
    GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z",
  };
  git("init", "--quiet", "--initial-branch=work");
  git("add", "daemon/codehash.ts");
  git("commit", "--quiet", "-m", "base");
  base = git("rev-parse", "HEAD");
  git("commit", "--quiet", "--allow-empty", "-m", "installed");
  installed = git("rev-parse", "HEAD");
  git("commit", "--quiet", "--allow-empty", "-m", "descendant");
  descendant = git("rev-parse", "HEAD");
  git("checkout", "--quiet", "--detach", base);
  git("commit", "--quiet", "--allow-empty", "-m", "sibling");
  sibling = git("rev-parse", "HEAD");
  select(short(installed));
  running(join(releases, installed));
  for (const commit of [installed, descendant, sibling]) release(short(commit));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

test("a descendant containing the selected and running releases reaches checkpoint admission", () => {
  expectAccepted(descendant);
  expect(readlinkSync(current)).toBe(`releases/${short(installed)}`);
});

test("an installation from before the rename is refused without moving either data folder", () => {
  const old = join(home, ".local/share/safari-harness");
  renameSync(data, old);
  const settings = '{"bundle":"org.ladybird.Ladybird.Harness"}';
  writeFileSync(join(old, "browser.json"), settings);
  mkdirSync(join(data, "tasks"), { recursive: true });
  writeFileSync(join(data, "tasks", "session-a"), "[]");
  mkdirSync(join(home, ".Trash"));
  running(join(old, "releases", installed));
  const result = invoke(descendant);
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain("upgrade through release 9c42a38");
  expect(readlinkSync(join(old, "current"))).toBe(`releases/${short(installed)}`);
  expect(readFileSync(join(old, "browser.json"), "utf8")).toBe(settings);
  expect(readFileSync(join(data, "tasks", "session-a"), "utf8")).toBe("[]");
  expect(existsSync(current)).toBe(false);
});

test("a one-daemon installation is refused before touching its stored tab ownership", () => {
  writeFileSync(join(current, "daemon/front.ts"), "export const MODE = 'ladybird';\n");
  writeFileSync(join(data, "browser.json"), '{"mode":"ladybird"}');
  writeFileSync(join(data, "tabs-37334.json"), '{"4":{"kept":true}}');
  expectRefused(descendant, "upgrade through release 9c42a38");
  expect(readFileSync(join(data, "tabs-37334.json"), "utf8")).toBe('{"4":{"kept":true}}');
  expect(existsSync(join(data, "tabs-37336.json"))).toBe(false);
});

test("a per-browser installation with an old Safari job gets the current job repair", () => {
  const jobs = join(home, "Library/LaunchAgents");
  mkdirSync(jobs, { recursive: true });
  const old = '<?xml version="1.0"?><plist version="1.0"><dict></dict></plist>';
  const job = join(jobs, "at.aktan.browser-harness.daemon.plist");
  writeFileSync(job, old);
  expectRefused(descendant, "run browser daemon install safari before deploying");
  expect(readFileSync(job, "utf8")).toBe(old);
});

test.each([
  [["input"], "release has unlisted Swift helper scripts/forgotten.swift"],
  [[], "release declares no runtime Swift helpers"],
] as const)("a new release with an incomplete runtime helper inventory is refused (%s)", (helpers, error) => {
  git("checkout", "--quiet", "--detach", descendant);
  mkdirSync(join(home, ".Trash"));
  for (const folder of ["extension", "Safari Harness"]) {
    mkdirSync(join(checkout, folder));
    writeFileSync(join(checkout, folder, "test.js"), "// fixture\n");
  }
  writeFileSync(join(checkout, "scripts", "forgotten.swift"), "print(1)");
  writeFileSync(join(checkout, "package.json"), JSON.stringify({ browserHarnessRuntimeHelpers: helpers, browserHarnessDeveloperHelpers: [] }));
  git("add", "extension", "Safari Harness", "scripts/forgotten.swift", "package.json");
  git("commit", "--quiet", "-m", "helper inventory fixture");
  expectRefused(git("rev-parse", "HEAD"), error);
});

test.each([7, 12, 40])("redeploying the same commit resolves a %i-character release id", length => {
  select(installed.slice(0, length), true);
  expectAccepted(installed);
});

// Each of two extension versions of the descendant deploys past checkpoint
// admission, builds the app, and stops at the step after (lsregister). The
// fake xcodebuild notes, per build, whether an earlier build's products
// were still in its folder, and the folder.
function buildTwice(): string[][] {
  const layer = join(root, "app-build.sh");
  writeFileSync(layer, `
. "${env.BASH_ENV}"
bun() {
  if [ "$1" = -e ]; then "$REAL_BUN" "$@"; return; fi
  if [ "$1" = "$CHECKPOINTS" ] && [ "$2" = check ]; then "$REAL_BUN" "$@"; return; fi
  return 99
}
xcodebuild() {
  case "$1" in -checkFirstLaunchStatus) return 0 ;; esac
  local folder=""
  while [ "$#" -gt 0 ]; do
    if [ "$1" = -derivedDataPath ]; then folder="$2"; fi
    shift
  done
  if [ -e "$folder/Build/Products" ]; then printf 'stale\\t%s\\n' "$folder"; else printf 'clean\\t%s\\n' "$folder"; fi >>"$HOME/app-builds"
  command mkdir -p "$folder/Build/Products/Debug/Safari Harness.app"
}
ditto() { [ "$1" = -c ] || return 99; : >"\${@: -1}"; }
lsregister() { return 99; }
`);
  env.BASH_ENV = layer;
  mkdirSync(join(home, ".Trash"));
  const target = short(descendant);
  mkdirSync(join(releases, target, "Safari Harness"));
  for (const key of ["0123456789abcdef", "fedcba9876543210"]) {
    writeFileSync(join(releases, target, ".extension"), `${key}\n`);
    invoke(target);
  }
  return readFileSync(join(home, "app-builds"), "utf8").trim().split("\n").map((line) => line.split("\t"));
}

// Each app build made an Xcode build folder of its own and moved it to the
// Trash: six of 217 MB in 3.5 hours on 10-21.
test("two app builds use one build folder and leave nothing in the Trash", () => {
  const folders = buildTwice().map(([, folder]) => folder);
  expect(new Set(folders).size).toBe(1);
  expect(readdirSync(join(home, ".Trash"))).toEqual([]);
});

test("an app build in the reused folder starts without the products an earlier build left", () => {
  expect(buildTwice().map(([products]) => products)).toEqual(["clean", "clean"]);
});

test("oversized Xcode caches are discarded after their app archive is ready", () => {
  const layer = join(root, "large-derived-data.sh");
  writeFileSync(layer, `. "${env.BASH_ENV}"\ndu() { printf '1048577\\t%s\\n' "$2"; }\n`);
  env.BASH_ENV = layer;
  const folders = buildTwice().map(([, folder]) => folder);
  expect(folders.map(path => existsSync(path))).toEqual([false, false]);
  expect(readdirSync(join(data, "apps")).filter(name => name.endsWith(".zip"))).toHaveLength(2);
});

test("a sibling deployment is refused before it can create or switch a release", () => {
  rmSync(join(releases, short(sibling)), { recursive: true });
  expectRefused(sibling, "does not contain");
  expect(existsSync(join(releases, short(sibling)))).toBe(false);
});

// SH-5 (11-06): the live release came from a history the checkout did not
// contain; a refusal now says which files differ, so a merge can be judged.
test("a sibling with other files is refused with the files that differ", () => {
  // the live release made a change the sibling lacks
  git("checkout", "--quiet", "--detach", installed);
  writeFileSync(join(checkout, "daemon/live-only.ts"), "export const live = \"a change only the live release made\";\n");
  git("add", "daemon/live-only.ts");
  git("commit", "--quiet", "-m", "live change");
  installed = git("rev-parse", "HEAD");
  select(short(installed));
  running(join(releases, installed));
  git("checkout", "--quiet", "--detach", base);
  writeFileSync(join(checkout, "daemon/slack-guard.ts"), "export {};\n");
  git("add", "daemon/slack-guard.ts");
  git("commit", "--quiet", "-m", "changed sibling");
  const changed = git("rev-parse", "HEAD");
  release(short(changed));
  expectRefused(changed, "does not contain");
  expect(invoke(changed).stderr.toString()).toContain(`files that differ from ${short(installed)} to ${short(changed)}:\n daemon/live-only.ts   | 1 -\n daemon/slack-guard.ts | 1 +`);
  expectRefused("--same-tree", "does not contain");
});

// On 11-06 the live release 25d2832 and the release to deploy had the same
// files but unrelated histories, and only an "ours" merge let it deploy.
test("a sibling with the same files is refused with --same-tree as the way, which deploys it", () => {
  expect(git("rev-parse", `${sibling}^{tree}`)).toBe(git("rev-parse", `${installed}^{tree}`));
  expectRefused(sibling, "their files are the same: deploy with --same-tree");
  expectAccepted("--same-tree", sibling);
});

// On 11-30 release 926a735 was deployed before its pull request merged and
// was then squash-merged: master held every change it made, but not the
// commit, so no master release could deploy over it.
test("a release that already holds every change of the live one is refused with --squashed as the way, which deploys it; one missing a change is refused even with --squashed", () => {
  git("checkout", "--quiet", "--detach", installed);
  writeFileSync(join(checkout, "daemon/squash-a.ts"), "export const a = 1;\n");
  git("add", "daemon/squash-a.ts");
  git("commit", "--quiet", "-m", "deployed before it merged");
  const unmerged = git("rev-parse", "HEAD");
  select(short(unmerged));
  running(join(releases, short(unmerged)));
  git("checkout", "--quiet", "--detach", installed);
  writeFileSync(join(checkout, "daemon/squash-a.ts"), "export const a = 1;\n");
  writeFileSync(join(checkout, "daemon/squash-b.ts"), "export const b = 2;\n");
  git("add", "daemon/squash-a.ts", "daemon/squash-b.ts");
  git("commit", "--quiet", "-m", "squash merge and the next change");
  const holds = git("rev-parse", "HEAD");
  release(short(holds));
  expectRefused(holds, "already holds every change it made (a squash merge): deploy with --squashed");
  git("checkout", "--quiet", "--detach", installed);
  writeFileSync(join(checkout, "daemon/squash-b.ts"), "export const b = 2;\n");
  git("add", "daemon/squash-b.ts");
  git("commit", "--quiet", "-m", "without the deployed change");
  const lacks = git("rev-parse", "HEAD");
  release(short(lacks));
  const refused = invoke("--squashed", lacks);
  expect({ code: refused.exitCode, said: refused.stderr.toString().includes(`files that differ from ${short(unmerged)} to ${short(lacks)}:`) }).toEqual({ code: 1, said: true });
  expect(readlinkSync(current)).toBe(`releases/${short(unmerged)}`);
  expectAccepted("--squashed", holds);
});

test.each([7, 40])("a missing %i-character current commit is refused rather than treated as a first install", length => {
  const unknown = "f".repeat(length);
  select(unknown);
  running();
  expectRefused(descendant, "cannot resolve release");
});

test("the running release blocks a sibling even when the selected release is an older ancestor", () => {
  select(short(base));
  expectRefused(sibling, "does not contain");
});

test("the selected release blocks a sibling even when the running daemon is older", () => {
  running(join(releases, short(base)));
  expectRefused(sibling, "does not contain");
});

test("an unrecognized running path is refused rather than trusting the selected release alone", () => {
  running(checkout);
  expectRefused(descendant, "cannot identify the release in use");
});

test("a first install with no selected or running release reaches checkpoint admission", () => {
  rmSync(current);
  running();
  expectAccepted(descendant);
  expect(existsSync(current)).toBe(false);
});

test("a missing selected link still permits a descendant of the running release", () => {
  rmSync(current);
  expectAccepted(descendant);
  expect(existsSync(current)).toBe(false);
});

test("a missing selected link does not bypass the running release's ancestry", () => {
  rmSync(current);
  const result = invoke(sibling);
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain("does not contain");
  expect(existsSync(current)).toBe(false);
  expect(existsSync(join(home, "checkpoint-accepted"))).toBe(false);
});

test("an existing current directory with no release identity is refused", () => {
  rmSync(current);
  mkdirSync(current);
  running();
  const result = invoke(descendant);
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain("cannot identify the release in use");
  expect(existsSync(current)).toBe(true);
  expect(existsSync(join(data, ".current.new"))).toBe(false);
  expect(existsSync(join(home, "checkpoint-accepted"))).toBe(false);
});

test("existing deployment history without selected or running metadata is not a first install", () => {
  rmSync(current);
  running();
  writeFileSync(join(data, "deploys.log"), `2000-01-01T00:00:00Z ${short(installed)} ${short(base)} deploy\n`);
  const result = invoke(descendant);
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain("cannot identify the release in use");
  expect(existsSync(current)).toBe(false);
  expect(existsSync(join(home, "checkpoint-accepted"))).toBe(false);
});

test("an explicit rollback still reaches checkpoint admission for a non-descendant release", () => {
  writeFileSync(join(data, "deploys.log"), `2000-01-01T00:00:00Z ${short(installed)} ${short(sibling)} deploy\n`);
  expectAccepted("--rollback");
  expect(readlinkSync(current)).toBe(`releases/${short(installed)}`);
});

test("an explicit rollback cannot bypass checkpoint compatibility", () => {
  release(short(sibling), 1);
  writeFileSync(join(data, "deploys.log"), `2000-01-01T00:00:00Z ${short(installed)} ${short(sibling)} deploy\n`);
  expectRefused("--rollback", "manual rollback across checkpoint formats is blocked");
});

// A Safari Harness release runs from paths, labels, a command and an MCP
// name the rename moved, so a rollback to one would leave nothing working.
test("a rollback to a release from before the rename is refused before anything changes", () => {
  rmSync(join(releases, short(sibling)), { recursive: true });
  release(short(sibling), 2, false);
  writeFileSync(join(data, "deploys.log"), `2000-01-01T00:00:00Z ${short(installed)} ${short(sibling)} deploy\n`);
  expectRefused("--rollback", "rolling back across the rename is not supported");
});

// A release from before 11-29 runs one daemon for the Mac on the ports
// Safari's daemon holds now, beside a Ladybird daemon it does not know.
test("a rollback to a release from before each browser had a daemon is refused before anything changes", () => {
  rmSync(join(releases, short(sibling)), { recursive: true });
  release(short(sibling), 2, true, false);
  writeFileSync(join(data, "deploys.log"), `2000-01-01T00:00:00Z ${short(installed)} ${short(sibling)} deploy\n`);
  expectRefused("--rollback", "rolling back across that change is not supported");
});

// The whole deploy, past checkpoint admission: the daemon's code changed,
// so it restarts; the app and extension stay as they are.
function deployThrough(target: string, connected = true, failure?: "sign" | "registration", command = target, pairing?: "matching" | "mismatch" | "public" | "rejected" | "socket-only") {
  writeFileSync(join(home, "health.json"), JSON.stringify({ ok: true, pid: 1, code: connected ? "old" : "new", root: join(releases, short(installed)), extension: connected ? { connectedAt: 1, started: 11 } : {} }));
  writeFileSync(join(releases, short(target), ".extension"), "app-key\n");
  if (command !== "--rollback") writeFileSync(join(data, "installed-extension"), "app-key\n");
  if (pairing) {
    mkdirSync(join(home, ".Trash"), { recursive: true });
    mkdirSync(join(releases, short(target), "Safari Harness"));
    copyFileSync(join(import.meta.dir, "../daemon/bridge-pairing.ts"), join(releases, short(target), "daemon/bridge-pairing.ts"));
    if (pairing === "rejected" || pairing === "socket-only") {
      writeFileSync(join(releases, short(target), ".extension"), "paired-key\n");
      for (const [revision, code] of [[installed, "old"], [target, "new"]]) writeFileSync(join(releases, short(revision), "daemon/codehash.ts"), code + "\n");
      writeFileSync(join(releases, short(installed), ".extension"), "app-key\n");
      mkdirSync(join(data, "apps"), { recursive: true });
      writeFileSync(join(data, "apps/app-key.zip"), "");
    } else writeFileSync(join(releases, short(target), "daemon/codehash.ts"), "new\n");
  }
  if (failure || command === "--rollback") {
    mkdirSync(join(data, "apps"), { recursive: true });
    mkdirSync(join(home, ".Trash"), { recursive: true });
    if (failure) writeFileSync(join(releases, short(target), ".extension"), "new-app-key\n");
    writeFileSync(join(data, failure ? "apps/new-app-key.zip" : "apps/app-key.zip"), "");
  }
  mkdirSync(join(home, ".bun/bin"), { recursive: true });
  mkdirSync(join(home, "Library/LaunchAgents"), { recursive: true });
  writeFileSync(join(home, "Library/LaunchAgents/at.aktan.browser-harness.daemon.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>ProgramArguments</key><array><string>bun</string><string>${current}/daemon/main.ts</string></array><key>EnvironmentVariables</key><dict><key>BROWSER_HARNESS_MODE</key><string>safari</string></dict></dict></plist>
`);
  const result = Bun.spawnSync(["/bin/bash", join(checkout, "scripts/dev-install.sh"), command], { env: { ...env, DEPLOY_THROUGH: "1", ...(failure ? { DEPLOY_FAULT: failure } : {}), ...(pairing ? { PAIR_FIXTURE: pairing } : {}) }, stdout: "pipe", stderr: "pipe" });
  const log = existsSync(join(data, "deploys.log")) ? readFileSync(join(data, "deploys.log"), "utf8").trim().split("\n").at(-1) : undefined;
  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString(), log };
}

test.each(["cli/browser.ts", "daemon/main.ts", "daemon/mcp.ts", "daemon/replay.ts", "webkit/bridge.ts"])("a syntax error in %s leaves the selected release and deployment history unchanged", entry => {
  git("update-ref", "refs/remotes/origin/master", descendant);
  if (entry.startsWith("webkit/")) mkdirSync(join(releases, short(descendant), "webkit"));
  writeFileSync(join(releases, short(descendant), entry), "export const broken = (;\n");
  const before = readlinkSync(current);
  const deployed = deployThrough(descendant);
  expect(deployed.code).toBe(1);
  expect(deployed.err).toContain(entry);
  expect(deployed.err).toContain("no release changed");
  expect(readlinkSync(current)).toBe(before);
  expect(deployed.log).toBeUndefined();
  expect(existsSync(join(home, "checkpoint-accepted"))).toBe(false);
});

function webkitThrough(tabs: number | null, { fault, unchanged = false }: { fault?: string; unchanged?: boolean } = {}) {
  git("update-ref", "refs/remotes/origin/master", descendant);
  const jobs = join(home, "Library/LaunchAgents");
  mkdirSync(jobs, { recursive: true });
  writeFileSync(join(jobs, "at.aktan.browser-harness.webkit-bridge.plist"), "");
  writeFileSync(join(jobs, "at.aktan.browser-harness.daemon.webkit.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>ProgramArguments</key><array><string>bun</string><string>${current}/daemon/main.ts</string></array><key>EnvironmentVariables</key><dict><key>BROWSER_HARNESS_MODE</key><string>webkit</string></dict></dict></plist>
`);
  const [oldCode, targetCode] = [installed, descendant].map((revision) => {
    const dir = join(releases, short(revision));
    mkdirSync(join(dir, "webkit"));
    writeFileSync(join(dir, "daemon/codehash.ts"), "export function bridgeHash() {}\n");
    writeFileSync(join(dir, "webkit/bridge.ts"), 'import "../daemon/front.ts";\n');
    writeFileSync(join(dir, "webkit/bridge.test.ts"), `// ${revision}\n`);
    if (revision === descendant && !unchanged) writeFileSync(join(dir, "daemon/front.ts"), 'export const DAEMONS = {}; export const dependency = "other";\n');
    const code = bridgeHash(dir);
    writeFileSync(join(dir, ".fixture-bridge-code"), code);
    return code;
  });
  const healthPath = join(home, "webkit-health.json");
  writeFileSync(healthPath, JSON.stringify({ ok: true, ...(fault !== "daemon-down" && { pid: 3 }), code: "old", root: join(releases, short(installed)), extension: { connectedAt: 1, started: 11, code: oldCode }, tabs }));
  writeFileSync(join(home, "webkit-inventory"), JSON.stringify(tabs === null ? { ok: false } : { ok: true, browserTabs: tabs }));
  delete env.BROWSER_HARNESS_HTTP;
  Object.assign(env, { WEBKIT_FIXTURE: "1", WEBKIT_OLD_CODE: oldCode, WEBKIT_TARGET_CODE: targetCode, ...(fault ? { WEBKIT_FAULT: fault } : {}) });
  const deployed = deployThrough(descendant);
  const browser = JSON.parse(readFileSync(healthPath, "utf8"));
  return { deployed, browser, oldCode, targetCode };
}

test.each([1, null])("deploy leaves the running WebKit browser intact when tab inventory is %s", tabs => {
  const { deployed, browser, oldCode } = webkitThrough(tabs);
  expect(deployed).toMatchObject({ code: 0, out: expect.stringContaining("bridge restart deferred") });
  expect(readlinkSync(current)).toBe(`releases/${short(descendant)}`);
  expect(browser).toMatchObject({ extension: { code: oldCode, started: 11 }, tabs });
});

test("deploy repairs a dropped WebKit daemon without reinstalling its running browser", () => {
  const { deployed, browser, oldCode } = webkitThrough(1, { fault: "daemon-down" });
  expect(deployed).toMatchObject({ code: 0, out: expect.stringContaining("bridge restart deferred") });
  expect(browser).toMatchObject({ pid: 4, extension: { code: oldCode, started: 11 }, tabs: 1 });
});

test("a shipped WebKit dependency change starts the matching bridge once no tabs need it", () => {
  const { deployed, browser, oldCode, targetCode } = webkitThrough(0);
  expect(targetCode).not.toBe(oldCode);
  expect(deployed).toMatchObject({ code: 0, out: expect.stringContaining(targetCode) });
  expect(browser).toMatchObject({ extension: { code: targetCode, started: 12 } });
  expect(readlinkSync(current)).toBe(`releases/${short(descendant)}`);
});

test("a WebKit test-only change does not replace a running browser", () => {
  const { deployed, browser, oldCode, targetCode } = webkitThrough(0, { unchanged: true });
  expect(targetCode).toBe(oldCode);
  expect(deployed.code).toBe(0);
  expect(browser).toMatchObject({ extension: { code: oldCode, started: 11 } });
});

test.each(["kickstart", "stale-code"])("an unsuccessful WebKit replacement (%s) rolls back the selection and bridge", fault => {
  const { deployed, browser, oldCode } = webkitThrough(0, { fault });
  expect(deployed.code).toBe(1);
  expect(deployed.err).toContain("put back release");
  expect(readlinkSync(current)).toBe(`releases/${short(installed)}`);
  expect(browser.extension.code).toBe(oldCode);
  expect(browser.extension.started).toBeGreaterThan(11);
  expect(existsSync(join(data, "deploying"))).toBe(false);
});

test.each([true, false])("the first WebKit install changes the default only after readiness (%s)", ready => {
  git("update-ref", "refs/remotes/origin/master", descendant);
  const target = join(releases, short(descendant));
  mkdirSync(join(target, "webkit"));
  writeFileSync(join(target, "webkit/bridge.ts"), 'import "../daemon/front.ts";\n');
  writeFileSync(join(target, "daemon/codehash.ts"), "export function bridgeHash() {}\n");
  const code = bridgeHash(target);
  writeFileSync(join(target, ".fixture-bridge-code"), code);
  writeFileSync(join(data, "browser.json"), '{"mode":"safari"}\n');
  writeFileSync(join(home, "webkit-health.json"), "{}");
  delete env.BROWSER_HARNESS_HTTP;
  Object.assign(env, { WEBKIT_FIXTURE: "first", WEBKIT_TARGET_CODE: code, ...(ready ? {} : { WEBKIT_FAULT: "no-hello" }) });
  const deployed = deployThrough(descendant);
  expect(deployed.code).toBe(ready ? 0 : 1);
  expect(readlinkSync(current)).toBe(`releases/${short(ready ? descendant : installed)}`);
  expect(JSON.parse(readFileSync(join(data, "browser.json"), "utf8"))).toEqual({ mode: ready ? "webkit" : "safari" });
  expect(existsSync(join(home, "Library/LaunchAgents/at.aktan.browser-harness.webkit-bridge.plist"))).toBe(ready);
});

test("a release with loadable entry points replaces current and records the switch", () => {
  git("update-ref", "refs/remotes/origin/master", descendant);
  const deployed = deployThrough(descendant);
  expect(deployed).toMatchObject({ code: 0, err: "" });
  expect(readlinkSync(current)).toBe(`releases/${short(descendant)}`);
  expect(deployed.log).toEndWith(`${short(descendant)} ${short(installed)} deploy`);
});

test("a fresh pairing stages a private bundle and can roll back to the unpaired release", () => {
  git("update-ref", "refs/remotes/origin/master", descendant);
  expect(deployThrough(descendant, true, undefined, descendant, "matching")).toMatchObject({ code: 0, err: "" });
  const path = join(data, "bridge-pairing");
  expect(lstatSync(path).mode & 0o777).toBe(0o600);
  const archives = readdirSync(join(data, "apps"));
  expect(archives).toHaveLength(1);
  expect(lstatSync(join(data, "apps", archives[0])).mode & 0o777).toBe(0o600);
  expect(readlinkSync(current)).toBe(`releases/${short(descendant)}`);
  expect(deployThrough(installed, true, undefined, "--rollback")).toMatchObject({ code: 0, err: "" });
  expect(readlinkSync(current)).toBe(`releases/${short(installed)}`);
  expect(lstatSync(path).mode & 0o777).toBe(0o600);
});

test.each(["mismatch", "public"] as const)("a bundled proof in state %s is not cached or installed", (pairing) => {
  git("update-ref", "refs/remotes/origin/master", descendant);
  const failure = deployThrough(descendant, true, undefined, descendant, pairing);
  expect(failure).toMatchObject({
    code: 1, err: expect.stringContaining("do not share the private bridge pairing file"),
  });
  expect(readlinkSync(current)).toBe(`releases/${short(installed)}`);
  expect(existsSync(join(data, "apps")) ? readdirSync(join(data, "apps")) : []).toEqual([]);
  expect(existsSync(join(home, "app-copies"))).toBe(false);
  expect(failure.log).toBeUndefined();
});

test.each(["rejected", "socket-only"] as const)("a paired Safari install that is %s restores the previous whole release", (pairing) => {
  git("update-ref", "refs/remotes/origin/master", descendant);
  const result = deployThrough(descendant, true, undefined, descendant, pairing);
  expect(result.code).toBe(1);
  expect(result.err).toContain("restored previous release");
  if (pairing === "socket-only") expect(result.err).toContain("did not send a new hello");
  expect(readlinkSync(current)).toBe(`releases/${short(installed)}`);
  expect(JSON.parse(readFileSync(join(home, "health.json"), "utf8"))).toMatchObject({ root: join(releases, short(installed)), code: "old" });
  expect(readFileSync(join(home, "copied-bundle"), "utf8").trim()).toBe("previous");
  expect(readFileSync(join(data, "installed-extension"), "utf8").trim()).toBe("app-key");
});

test("an extension signing failure keeps an accurate rollback target after the release switch", () => {
  git("update-ref", "refs/remotes/origin/master", descendant);
  writeFileSync(join(data, "deploys.log"), `2000-01-01T00:00:00Z ${short(installed)} ${short(sibling)} deploy\n`);
  const failure = deployThrough(descendant, true, "sign");
  expect(failure.code).toBe(1);
  expect(readlinkSync(current)).toBe(`releases/${short(descendant)}`);
  expect(failure.err).toContain("deployment incomplete at Safari app install");
  expect(failure.log).toEndWith(`${short(descendant)} ${short(installed)} switching deploy`);
  const transition = join(data, "deploy-transition.json");
  expect(JSON.parse(readFileSync(transition, "utf8"))).toMatchObject({ from: short(installed), to: short(descendant), phase: "Safari app install" });
  expect(readdirSync(data).filter(name => name.startsWith(".checkpoint-rollback-"))).toHaveLength(1);
  release(short(sibling), 1);
  writeFileSync(join(home, "install.lock"), "2147483647\n");
  const rollback = deployThrough(installed, true, undefined, "--rollback");
  expect(rollback).toMatchObject({ code: 0, err: "" });
  expect(readlinkSync(current)).toBe(`releases/${short(installed)}`);
  expect(rollback.log).toEndWith(`${short(installed)} ${short(descendant)} rollback`);
  expect(existsSync(transition)).toBe(false);
  expect(readdirSync(data).filter(name => name.startsWith(".checkpoint-rollback-"))).toEqual([]);
});

test("a failed reinstall of current keeps the earlier release as the rollback target", () => {
  writeFileSync(join(data, "deploys.log"), `2000-01-01T00:00:00Z ${short(installed)} ${short(sibling)} deploy\n`);
  expect(deployThrough(installed, true, "registration").code).toBe(1);
  expect(readlinkSync(current)).toBe(`releases/${short(installed)}`);
  expect(existsSync(join(data, "installed-extension"))).toBe(false);
  const rollback = deployThrough(sibling, true, undefined, "--rollback");
  expect(rollback).toMatchObject({ code: 0, err: "" });
  expect(readlinkSync(current)).toBe(`releases/${short(sibling)}`);
  expect(readFileSync(join(home, "app-copies"), "utf8")).toBe("copied\ncopied\n");
});

test("a pinned deploy never uses the checkout's recovery helper", () => {
  writeFileSync(join(checkout, "scripts/deploy-checkpoints.ts"), 'throw new Error("dirty recovery helper ran");\n');
  expectAccepted(descendant);
});

test("a disconnected extension does not cause an unchanged signed app to be replaced", () => {
  git("update-ref", "refs/remotes/origin/master", descendant);
  expect(deployThrough(descendant, false)).toMatchObject({ code: 0, err: "", out: expect.stringContaining("extension: unchanged") });
});

// On 10-23 the live release was a branch's tip, 6 commits off master, and
// nothing said so (HD-1).
test("a deploy of a commit that is not on origin/master warns, and logs and records how far ahead it is", () => {
  git("update-ref", "refs/remotes/origin/master", installed);
  const deployed = deployThrough(descendant);
  expect(deployed).toMatchObject({ code: 0, err: `warning: release ${short(descendant)} is 1 commit(s) ahead of origin/master, from branch work; merge it, or work started from master lacks it\n` });
  expect(deployed.log).toEndWith(`${short(descendant)} ${short(installed)} deploy unmerged work`);
  expect(JSON.parse(readFileSync(join(releases, short(descendant), ".upstream"), "utf8"))).toMatchObject({ branch: "work", ahead: 1, master: short(installed) });
});

test("a deploy of a commit on origin/master logs no warning and records that it is not ahead", () => {
  git("update-ref", "refs/remotes/origin/master", descendant);
  const deployed = deployThrough(descendant);
  expect(deployed).toMatchObject({ code: 0, err: "" });
  expect(deployed.log).toEndWith(`${short(descendant)} ${short(installed)} deploy`);
  expect(JSON.parse(readFileSync(join(releases, short(descendant), ".upstream"), "utf8"))).toMatchObject({ ahead: 0 });
});

test("a deploy removes unused aliases left by the old installer", () => {
  git("update-ref", "refs/remotes/origin/master", descendant);
  const old = join(home, ".local/share/safari-harness");
  const command = join(home, ".bun/bin/safari");
  mkdirSync(join(home, ".bun/bin"), { recursive: true });
  symlinkSync("browser-harness", old);
  symlinkSync(join(current, "cli/browser.ts"), command);
  expect(deployThrough(descendant)).toMatchObject({ code: 0, err: "" });
  expect(() => lstatSync(old)).toThrow("ENOENT");
  expect(() => lstatSync(command)).toThrow("ENOENT");
});

// I-3 (11-06): omp's entry for the harness had no timeout, so omp gave up on
// calls at 30 s while they ran up to 120 s. Since 11-27 the entry is named
// browser, and a deploy renames Safari Harness's safari entry to it.
test.each([
  ["without a timeout", {}, 130000],
  ["with a shorter timeout", { timeout: 30000 }, 130000],
  ["with a longer timeout", { timeout: 200000 }, 200000],
])("a deploy names omp's safari MCP entry %s browser, waiting at least 130000 ms", (_, extra, want) => {
  git("update-ref", "refs/remotes/origin/master", descendant);
  const mcp = join(home, ".omp/agent/mcp.json");
  mkdirSync(join(home, ".omp/agent"), { recursive: true });
  const other = { command: "other", args: [] };
  writeFileSync(mcp, JSON.stringify({ mcpServers: { safari: { command: "bun", args: [`${current}/daemon/mcp.ts`], ...extra }, other } }));
  const deployed = deployThrough(descendant);
  expect(deployed).toMatchObject({ code: 0, err: "" });
  expect(JSON.parse(readFileSync(mcp, "utf8"))).toEqual({ mcpServers: { browser: { command: "bun", args: [`${current}/daemon/mcp.ts`], timeout: want }, other } });
});

// On 10-23 a call made while a deploy restarted the daemon said to install
// it (HD-13): the marker that says a deploy restarts it lasts exactly as
// long as the restart.
test("a deploy marks the daemon's restart for callers until it is done", () => {
  git("update-ref", "refs/remotes/origin/master", descendant);
  const started = Math.floor(Date.now() / 1000);
  const deployed = deployThrough(descendant);
  expect(deployed).toMatchObject({ code: 0, out: expect.stringContaining("daemon: restarted (its code changed)") });
  expect(Number(readFileSync(join(home, "deploying-seen"), "utf8"))).toBeGreaterThan(started + 60);
  expect(existsSync(join(data, "deploying"))).toBe(false);
});

function pruneSandbox(identity = "") {
  git("update-ref", "refs/remotes/origin/master", descendant);
  for (let i = 0; i < 12; i++) release(`recent-${i}`);
  const old = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000 - 60000);
  for (const id of ["seven-days-old", "unused-old"]) utimesSync(release(id), old, old);
  const layer = join(root, "prune.sh");
  writeFileSync(layer, `
. "${env.BASH_ENV}"
rm() {
  for path in "$@"; do
    case "$path" in "$RELEASES"/*) echo "removed \${path##*/}" ;; esac
  done
  command rm "$@"
}
${identity}
`);
  env.BASH_ENV = layer;
  return deployThrough(descendant);
}

test.each(["command", "cwd", "exe"])("pruning keeps a seven-day-old release used by a live pinned client (%s)", async kind => {
  const pinned = release("seven-days-old");
  if (kind === "exe") {
    copyFileSync("/bin/cat", join(pinned, "client"));
    const signed = Bun.spawnSync(["codesign", "--force", "--sign", "-", join(pinned, "client")]);
    expect(signed.exitCode).toBe(0);
  }
  const client = Bun.spawn(kind === "exe" ? [join(pinned, "client")] : ["/bin/bash", "-c", "read -r line", kind === "command" ? join(pinned, "daemon/mcp.ts") : "client"], {
    cwd: kind === "cwd" ? pinned : root, stdin: "pipe", stdout: "ignore", stderr: "ignore",
  });
  try {
    const result = pruneSandbox(`lsof() { command lsof -a -p ${client.pid} "$@"; }`);
    expect(client.exitCode).toBeNull();
    expect(result.code).toBe(0);
    expect(existsSync(pinned)).toBe(true);
    expect(existsSync(join(releases, "unused-old"))).toBe(false);
  } finally {
    client.kill();
    await client.exited;
  }
});

test.each(["ps() { return 1; }", "ps() { :; }", "ps() { echo unusable; }", "lsof() { return 1; }", "lsof() { :; }"])("pruning skips all cleanup with untrusted process identity: %s", identity => {
  const result = pruneSandbox(identity);
  expect(result.code).toBe(0);
  expect(result.out).toContain("cleanup skipped: process identity unavailable");
  expect(existsSync(join(releases, "unused-old"))).toBe(true);
});

test("malformed process rows do not stop cleanup or pin all recently modified releases", () => {
  const result = pruneSandbox('ps() { printf "?? <defunct>\\n"; command ps "$@"; }');
  expect(result.code).toBe(0);
  expect(existsSync(join(releases, "unused-old"))).toBe(false);
  expect(readdirSync(releases).length).toBeLessThanOrEqual(10);
  expect(existsSync(current)).toBe(true);
  expect(existsSync(join(home, ".Trash"))).toBe(false);
});

test("release dependencies with the same lock share one installation and omit development fixtures", () => {
  git("checkout", "--quiet", "--detach", descendant);
  for (const path of ["daemon/main.ts", "daemon/mcp.ts", "cli/browser.ts", "extension/content.js", "Safari Harness/source.txt", "bench/run.ts", "daemon/example.test.ts", "daemon/example.fixture.ts"]) {
    mkdirSync(join(checkout, path, ".."), { recursive: true });
    writeFileSync(join(checkout, path), "");
  }
  writeFileSync(join(checkout, "package.json"), JSON.stringify({ safariHarnessCheckpointFormat: 2 }));
  writeFileSync(join(checkout, "bun.lock"), "synthetic lock");
  git("add", ".");
  git("commit", "--quiet", "-m", "release with fixtures");
  const first = git("rev-parse", "HEAD");
  env.DEPENDENCY_FIXTURE = "1";
  expectAccepted(first);
  writeFileSync(join(checkout, "daemon/main.ts"), "export const updated = true;");
  git("add", "daemon/main.ts");
  git("commit", "--quiet", "-m", "same dependencies");
  const second = git("rev-parse", "HEAD");
  expectAccepted(second);
  expect(readlinkSync(join(releases, short(first), "node_modules"))).toBe(readlinkSync(join(releases, short(second), "node_modules")));
  expect(readFileSync(join(home, "dependency-installs"), "utf8")).toBe("installed\n");
  for (const sha of [first, second]) {
    expect(["bench", "daemon/example.test.ts", "daemon/example.fixture.ts"].map(path => existsSync(join(releases, short(sha), path)))).toEqual([false, false, false]);
  }
});

test("a routine job upgrade waits for the running routine's lease", async () => {
  const locks = join(data, "routines/.locks");
  mkdirSync(locks, { recursive: true });
  const label = "at.aktan.browser-harness.routine.busy";
  const plist = join(home, "Library/LaunchAgents", `${label}.plist`);
  mkdirSync(join(home, "Library/LaunchAgents"), { recursive: true });
  const old = `<?xml version="1.0"?><plist version="1.0"><dict><key>ProgramArguments</key><array><string>bun</string><string>/old/browser.ts</string></array></dict></plist>`;
  writeFileSync(plist, old);
  const layer = join(root, "routine-boundaries.sh");
  writeFileSync(layer, `. "${env.BASH_ENV}"\nlaunchctl() { printf '%s\\n' "$*" >> "$HOME/routine-actions"; }\n`);
  env.BASH_ENV = layer;
  const client = Bun.spawn(["lockf", "-k", "-t", "0", join(locks, "busy.run"), process.execPath, "-e", 'console.log("locked"); await new Response(Bun.stdin.stream()).text();'], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  try {
    expect(await client.stdout.pipeThrough(new TextDecoderStream()).getReader().read()).toEqual({ value: "locked\n", done: false });
    expect(deployThrough(descendant).code).toBe(0);
    expect(readFileSync(plist, "utf8")).toBe(old);
    expect(existsSync(join(home, "routine-actions"))).toBe(false);
    client.stdin.end();
    expect(await client.exited).toBe(0);
    expect(deployThrough(descendant).code).toBe(0);
    expect(readFileSync(plist, "utf8")).toContain(`${current}/cli/browser.ts`);
    expect(readFileSync(join(home, "routine-actions"), "utf8")).toContain("bootout");
  } finally {
    if (client.exitCode === null) client.kill();
    await client.exited;
  }
});

test("cleanup removes unused archives and legacy stores but preserves held paths and the current load journal", () => {
  const apps = join(data, "apps");
  mkdirSync(apps);
  writeFileSync(join(apps, "orphan.zip"), "old app");
  writeFileSync(join(apps, "app-key.zip"), "current app");
  const legacy = join(data, "ladybird");
  mkdirSync(legacy);
  writeFileSync(join(legacy, "stale"), "old browser");
  const held = join(data, "retired-rollbacks-2026-11-30");
  mkdirSync(held);
  writeFileSync(join(data, "tabs-48336.json"), "old scratch daemon");
  writeFileSync(join(data, "loads-37336.jsonl"), "current journal");
  const result = pruneSandbox(`lsof() { case "$*" in *-iTCP:48336*) return 1 ;; esac; printf 'p1\\nn%s\\n' ${JSON.stringify(held)}; }`);
  expect(result.code).toBe(0);
  expect(readdirSync(apps)).toEqual(["app-key.zip"]);
  expect(existsSync(legacy)).toBe(false);
  expect(existsSync(join(data, "tabs-48336.json"))).toBe(false);
  expect(existsSync(held)).toBe(true);
  expect(readFileSync(join(data, "loads-37336.jsonl"), "utf8")).toBe("current journal");
});

test("an unchanged app deployment also bounds an unused Xcode cache", () => {
  const build = join(home, "Library/Caches/browser-harness/DerivedData");
  mkdirSync(build, { recursive: true });
  writeFileSync(join(build, "stale-index"), "cached build data");
  const result = pruneSandbox("du() { printf '1048577\\t%s\\n' \"$2\"; }");
  expect(result.code).toBe(0);
  expect(existsSync(build)).toBe(false);
});

test("kept inactive releases share existing dependencies without reinstalling them", () => {
  const copies = ["recent-a", "recent-b"].map(id => release(id));
  const recent = new Date(Date.now() + 1000);
  for (const path of copies) {
    mkdirSync(join(path, "node_modules"));
    writeFileSync(join(path, "node_modules/inert.txt"), "production dependency fixture");
    writeFileSync(join(path, "bun.lock"), "identical fixture lock");
    utimesSync(path, recent, recent);
  }
  const result = pruneSandbox();
  expect(result.code).toBe(0);
  const links = copies.map(path => readlinkSync(join(path, "node_modules")));
  expect(links[0]).toBe(links[1]);
  expect(readFileSync(join(links[0]!, "inert.txt"), "utf8")).toBe("production dependency fixture");
  expect(readdirSync(join(data, "deps"))).toHaveLength(1);
});
