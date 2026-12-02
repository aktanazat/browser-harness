#!/bin/bash
# Deploy a commit of this checkout as the Browser Harness in use.
#
#   scripts/dev-install.sh [COMMIT]    deploy COMMIT (default: HEAD)
#   scripts/dev-install.sh --same-tree [COMMIT]
#                                      deploy COMMIT though it does not
#                                      contain a release in use whose files
#                                      are the same
#   scripts/dev-install.sh --squashed [COMMIT]
#                                      deploy COMMIT though it does not
#                                      contain a release in use whose every
#                                      change it already holds (a squash merge)
#   scripts/dev-install.sh --rollback  go back to the release deployed before
#
# Normal deploys must contain both the selected and running releases.
# Merge their commits first; only --rollback deliberately goes backwards.
# A refusal lists the files that differ. On 11-06 the live release came
# from a history unrelated to the checkout's, with the same files, and was
# deployable only after an "ours" merge; --same-tree takes that case.
#
# A deploy takes a commit, never the working tree: it copies the commit into
# ~/.local/share/browser-harness/releases/<sha>, builds its helpers there,
# and points ~/.local/share/browser-harness/current at it in one step. The
# CLI (~/.bun/bin/browser), omp's browser MCP server and extension, and the
# launchd jobs (the daemon and routines) all run from current, so edits in
# a checkout reach no one until they are committed and deployed. Then only
# what changed restarts:
#   - Each browser's daemon (Harness Browser's and Safari's), when what it
#     runs (daemon/codehash.ts) differs from what it reports, or its launchd
#     job runs something else. It finishes its calls in flight first, and
#     calls that arrive meanwhile wait for the new daemon (rpc.ts). A failed
#     start can return to the previous release only without losing newer
#     checkpoint metadata.
#   - The app and extension, when extension/ or "Safari Harness/" differ
#     from the installed ones, or the installed app is missing or invalid.
#     Safari reloads the extension, which reconnects to its
#     daemon; Safari gives every tab a new id then, and the extension tells
#     the daemon each old id's new one, so agents keep their tabs.
#   - Harness Browser's bridge, and with it the app, which each release
#     carries (webkit/), when webkit/ or extension/ changed.
# Agent sessions already running keep their MCP server process; before
# each call it loads the daemon's release's daemon/mcp-tools.ts if that
# differs from the code its calls run on, runs the call with it, and asks
# its client to list the tools again (daemon/fresh.ts). deploys.log records
# each deploy; the last releases stay for --rollback. One deploy runs at a
# time.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DATA="$HOME/.local/share/browser-harness"
RELEASES="$DATA/releases"
CURRENT="$DATA/current"
APP="/Applications/Safari Harness.app"
APPEX="$APP/Contents/PlugIns/Safari Harness Extension.appex"
LOCK=/private/var/tmp/browser-harness-install.flock
if [ "${1:-}" != "--with-install-lock" ]; then
  if [ -d /private/var/tmp/browser-harness-install.lock ]; then
    echo "an older installer holds its lock; no release changed" >&2
    exit 1
  fi
  exec_lock=0
  lockf -k -t 0 "$LOCK" /bin/bash "$0" --with-install-lock "$@" || exec_lock=$?
  [ "$exec_lock" != 75 ] || echo "another installer holds $LOCK; no release changed" >&2
  exit "$exec_lock"
fi
shift
JOBS="$HOME/Library/LaunchAgents"
LOGS="$HOME/Library/Logs/browser-harness"
MCP="$HOME/.omp/agent/mcp.json"
EXTENSIONS="$HOME/.omp/agent/extensions"
TRANSITION="$DATA/deploy-transition.json"
# Xcode's build folder for the app, kept from one build to the next. Until
# 10-21 each build made a new one in /private/var/tmp and moved it to the
# Trash: six of 217 MB in 3.5 hours.
BUILD="$HOME/Library/Caches/browser-harness/DerivedData"
BUILD_MAX_KIB=$((1024 * 1024))
# Old paths may still identify a live process or an installation needing upgrade.
OLD="$HOME/.local/share/safari-harness"
OLD_LOGS="$HOME/Library/Logs/safari-harness"
# Harness Browser's bridge job (daemon/front.ts WEBKIT_BRIDGE), which
# `browser daemon install` makes with its daemon's.
WEBKIT_BRIDGE="at.aktan.browser-harness.webkit-bridge"
# Each browser's daemon, as daemon/front.ts DAEMONS has it: its mode, launchd
# label, address and log. A deploy to a scratch daemon (BROWSER_HARNESS_HTTP)
# has Safari's alone.
daemons() {
  if [ -n "${BROWSER_HARNESS_HTTP:-}" ]; then echo "safari at.aktan.browser-harness.daemon $BROWSER_HARNESS_HTTP daemon.log"; return; fi
  echo "webkit at.aktan.browser-harness.daemon.webkit http://127.0.0.1:37336 daemon-webkit.log"
  echo "safari at.aktan.browser-harness.daemon http://127.0.0.1:37334 daemon.log"
}
# releases kept besides the current and live ones
KEEP=8
PATH="$PATH:/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support"

same_tree=""
squashed=""
while :; do
  case "${1:-}" in
    --same-tree) same_tree=1; shift ;;
    --squashed) squashed=1; shift ;;
    *) break ;;
  esac
done
case "${1:-}" in
  --rollback) [ -z "$same_tree$squashed" ] || { echo "usage: $0 [--same-tree] [--squashed] [COMMIT] | --rollback" >&2; exit 2; }; what=rollback ;;
  -*) echo "usage: $0 [--same-tree] [--squashed] [COMMIT] | --rollback" >&2; exit 2 ;;
  *) what=deploy ;;
esac

# health FIELD BASE: that field of the /health of the daemon at BASE, or ""
# when it does not answer
health() { curl -s --max-time 2 "$2/health" | jq -r "$1 // empty" 2>/dev/null || true; }
# roots: the release each running daemon runs, one a line
roots() {
  local m label base log
  while read -r m label base log; do health .root "$base"; done < <(daemons)
}
# in_use: releases named by a live process, working directory or executable.
in_use() {
  local processes files up cmd r physical valid=""
  processes="$(ps -axww -o etime=,command=)" || return 1
  [ -n "$processes" ] || return 1
  files="$(lsof -nP -d cwd,txt -Fn 2>/dev/null)" || return 1
  grep -q '^n/' <<<"$files" || return 1
  while read -r up cmd; do
    [[ "$up" =~ ^([0-9]+-)?([0-9]+:)?[0-9]+:[0-9]+$ ]] && [ -n "$cmd" ] || continue
    valid+="$cmd"$'\n'
  done <<<"$processes"
  [ -n "$valid" ] || return 1
  processes="$valid"
  for r in "$RELEASES"/*/; do
    [ -d "$r" ] || continue
    r="${r%/}"
    physical="$(cd "$r" && pwd -P)" || return 1
    if grep -qF "$r" <<<"$processes" || grep -qF "$OLD/releases/$(basename "$r")" <<<"$processes" || grep -qF "$physical" <<<"$processes" || grep -qxF "n$physical" <<<"$files" || grep -qF "n$physical/" <<<"$files"; then
      basename "$r"
    fi
  done
  return 0
}

dependencies() {
  local tree="$1" key cache staged
  [ -f "$tree/bun.lock" ] || return 0
  key="$(shasum -a 256 "$tree/bun.lock" | cut -d' ' -f1)"
  cache="$DATA/deps/$key"
  if [ ! -d "$cache/node_modules" ] && [ -d "$tree/node_modules" ] && [ ! -L "$tree/node_modules" ]; then
    mkdir -p "$cache"
    mv "$tree/node_modules" "$cache/node_modules"
  fi
  if [ ! -d "$cache/node_modules" ]; then
    mkdir -p "$DATA/deps"
    staged="$(mktemp -d "$DATA/deps/.new.XXXXXX")"
    cp "$tree/package.json" "$tree/bun.lock" "$staged/"
    if ! bun install --cwd "$staged" --frozen-lockfile --production; then
      rm -rf -- "$staged"
      return 1
    fi
    mkdir -p "$staged/node_modules"
    rm -rf -- "$cache"
    mv "$staged" "$cache"
  fi
  if [ -d "$tree/node_modules" ] && [ ! -L "$tree/node_modules" ]; then rm -rf -- "$tree/node_modules"; fi
  ln -sfn "$cache/node_modules" "$tree/node_modules"
}
# trash PATH: moves it to the Trash under a name of its own
trash() { mv "$1" "$HOME/.Trash/browser-harness-$(basename "$1")-$(date +%s)"; }
# job LABEL: the program its launchd job runs
job() { plutil -extract ProgramArguments.1 raw "$JOBS/$1.plist" 2>/dev/null || true; }
# strays: each registered copy of the app, its extension, or an app inside
# it, other than the installed one
strays() {
  lsregister -dump | sed -n 's/^path: *\(.*Safari Harness[^/]*\.app\(ex\)\{0,1\}\) (0x[0-9a-f]*)$/\1/p' | while IFS= read -r copy; do
    case "$copy" in "$APP" | "$APP"/*) ;; *) echo "$copy" ;; esac
  done
}
require_current_layout() {
  local path obsolete=""
  for path in "$OLD" "$OLD_LOGS"; do
    if [ -d "$path" ] && [ ! -L "$path" ]; then obsolete="$path"; break; fi
  done
  for path in "$JOBS"/at.aktan.safari-harness.*.plist "$JOBS"/dev.aktan.safari-harness.ladybird-bridge-*.plist; do
    if [ -f "$path" ]; then obsolete="$path"; break; fi
  done
  if [ -f "$CURRENT/cli/safari.ts" ] || { [ -f "$CURRENT/daemon/front.ts" ] && ! grep -qs "DAEMONS" "$CURRENT/daemon/front.ts"; }; then
    obsolete="$CURRENT"
  fi
  if [ -n "$obsolete" ]; then
    echo "older Browser Harness installation at $obsolete; upgrade through release 9c42a38 by running its own scripts/dev-install.sh from a separate checkout; no release changed" >&2
    exit 1
  fi
  if [ -f "$JOBS/at.aktan.browser-harness.daemon.plist" ] && [ -z "$(job_mode at.aktan.browser-harness.daemon)" ]; then
    echo "the Safari daemon job names no browser; run browser daemon install safari before deploying; no release changed" >&2
    exit 1
  fi
}

# Ladybird Harness drove the agents' browser before Harness Browser: its
# jobs held the ports Harness Browser's daemon takes, and its app showed
# its windows on the user's screens. They go before any daemon starts.
retire_ladybird() {
  local plist label gone=""
  for plist in "$JOBS"/at.aktan.browser-harness.daemon.ladybird.plist "$JOBS"/dev.aktan.browser-harness.ladybird-bridge-*.plist; do
    [ -f "$plist" ] || continue
    label="$(basename "$plist" .plist)"
    launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
    rm -f "$plist"
    gone=1
  done
  if pgrep -f "^/Applications/Ladybird Harness.app/Contents/MacOS/" >/dev/null; then
    osascript -e 'tell application id "org.ladybird.Ladybird.Harness" to quit' >/dev/null 2>&1 || true
    gone=1
  fi
  [ -z "$gone" ] || echo "retired Ladybird Harness: Harness Browser is the agents' browser now"
}

# Do not retire compatibility links while a process or the app still uses them.
retire() {
  local procs link
  [ -L "$OLD" ] || [ -L "$HOME/.bun/bin/safari" ] || [ -L "$OLD_LOGS" ] || return 0
  procs="$(ps -axww -o command=)"
  if grep -qF -e "$OLD/" -e "$HOME/.bun/bin/safari" <<<"$procs"; then
    echo "note: processes started before the rename still use $OLD; keeping the links"
    return 0
  fi
  for link in "$OLD" "$OLD_LOGS" "$HOME/.bun/bin/safari"; do [ ! -L "$link" ] || rm "$link"; done
  echo "retired the links from Safari Harness's old paths"
}

release_id() {
  case "$1" in
    releases/*) printf '%s' "${1#releases/}" ;;
    "$RELEASES"/*) printf '%s' "${1#"$RELEASES/"}" ;;
    "$OLD/releases"/*) printf '%s' "${1#"$OLD/releases/"}" ;;
  esac
}

previous_release() {
  awk -v current="$1" '$2 == current && ($4 == "deploy" || $4 == "rollback") && $3 ~ /^[0-9a-fA-F]+$/ && $3 != $2 { prev=$3 } END { print prev }' "$DATA/deploys.log" 2>/dev/null || true
}

record_transition() {
  phase="$1"
  jq -n --arg from "$switch_from" --arg to "$sha" --arg phase "$phase" \
    --argjson changed "$changed" --arg snapshots "$retained" '{from:$from,to:$to,phase:$phase,changed:$changed,snapshots:$snapshots}' >"$TRANSITION.new"
  mv -f "$TRANSITION.new" "$TRANSITION"
  journaled=1
}

finish() {
  local status=$? now
  case "$tmp" in
    "$DATA"/.staged-app.*) rm -rf -- "$tmp" || true ;;
    ?*) trash "$tmp" || true ;;
  esac
  if [ "$status" != 0 ] && [ -n "$journaled" ]; then
    now="$(release_id "$(readlink "$CURRENT" 2>/dev/null || true)")"
    if [ "$what" = deploy ] && [ "$phase" = "Safari app install" ] && [ -f "$pair_tool" ] &&
       [ "$now" = "$sha" ] && [ -n "$switch_from" ] && [ "$switch_from" != "$sha" ]; then
      echo "Safari installation did not finish; restoring the previous release" >&2
      if /bin/bash "$0" --with-install-lock --rollback; then
        echo "restored previous release $switch_from, including its daemon and Safari bundle" >&2
        return
      fi
      now="$(release_id "$(readlink "$CURRENT" 2>/dev/null || true)")"
      echo "automatic rollback did not finish; check the transition before redeploying" >&2
    fi
    echo "deployment incomplete at $phase; current is ${now:-not selected}. Transition and recovery backups retained in $TRANSITION" >&2
  elif [ -n "$checkpoints" ] && [ -z "$journaled" ]; then
    echo "checkpoint rollback backups retained: $(cut -d" " -f2 <<<"$checkpoints" | tr "\n" " ")" >&2
  fi
  rm -f "$DATA/deploying" "$DATA/webkit-deploying"
}

# point RELEASE: current becomes it in one step (a rename over the link);
# when each release was last current orders them for pruning
point() {
  ln -sfn "releases/$1" "$DATA/.current.new"
  bun -e 'require("node:fs").renameSync(process.argv.at(-2), process.argv.at(-1))' "$DATA/.current.new" "$CURRENT"
  if [ -n "$before" ]; then
    local previous_id
    previous_id="$(release_id "$before")"
    [ -z "$previous_id" ] || touch "$RELEASES/$previous_id"
  fi
  [ "$phase" != "switching" ] || record_transition switched
  touch "$RELEASES/$1"
}

# Build the selected release's runtime helpers or reuse matching binaries.
helpers() {
  local src name names declared same=true
  if jq -e 'has("browserHarnessRuntimeHelpers")' "$1/package.json" >/dev/null; then
    names="$(jq -er '.browserHarnessRuntimeHelpers[]' "$1/package.json")" || { echo "release declares no runtime Swift helpers" >&2; exit 1; }
    declared=$'\n'"$names"$'\n'"$(jq -r '.browserHarnessDeveloperHelpers[]' "$1/package.json")"$'\n'
    for src in "$1"/scripts/*.swift; do
      [ -f "$src" ] || continue
      name="$(basename "$src" .swift)"
      if [[ "$declared" != *$'\n'"$name"$'\n'* ]]; then
        echo "release has unlisted Swift helper scripts/$name.swift" >&2
        exit 1
      fi
    done
  else
    # Older pinned releases built every Swift helper.
    names="$(for src in "$1"/scripts/*.swift; do if [ -f "$src" ]; then basename "$src" .swift; fi; done)"
  fi
  for name in $names; do
    cmp -s "$1/scripts/$name.swift" "$CURRENT/scripts/$name.swift" && [ -x "$CURRENT/scripts/$name" ] || same=false
  done
  if $same; then
    for name in $names; do cp -p "$CURRENT/scripts/$name" "$1/scripts/$name"; done
  elif ! (cd "$1" && bun run helpers) >"$1/.helpers.log" 2>&1; then
    tail -n 20 "$1/.helpers.log"
    echo "the helpers did not build" >&2
    exit 1
  fi
  for name in $names; do
    [ -x "$1/scripts/$name" ] || { echo "release helper scripts/$name was not built" >&2; exit 1; }
  done
  # Harness Browser, the agents' own browser, sits in the release; the same
  # sources reuse the app current has.
  if [ -d "$1/webkit/host" ]; then
    if diff -rq "$1/webkit/host" "$CURRENT/webkit/host" >/dev/null 2>&1 &&
       cmp -s "$1/webkit/build-app.sh" "$CURRENT/webkit/build-app.sh" &&
       [ -x "$CURRENT/webkit/Harness Browser.app/Contents/MacOS/Harness Browser" ]; then
      cp -Rp "$CURRENT/webkit/Harness Browser.app" "$1/webkit/"
    elif ! "$1/webkit/build-app.sh" "$1/webkit" >"$1/.webkit.log" 2>&1; then
      tail -n 20 "$1/.webkit.log"
      echo "Harness Browser did not build" >&2
      exit 1
    fi
  fi
}

# job_mode LABEL: the browser its launchd job names (BROWSER_HARNESS_MODE),
# "" for a job from before each browser had a daemon
job_mode() { plutil -extract EnvironmentVariables.BROWSER_HARNESS_MODE raw "$JOBS/$1.plist" 2>/dev/null || true; }
# browser_running MODE: whether that browser's app runs
browser_running() {
  if [ "$1" = webkit ]; then pgrep -f "/webkit/Harness Browser.app/Contents/MacOS/Harness Browser" >/dev/null; else pgrep -x Safari >/dev/null; fi
}
# app_name MODE: the app its extension lives in, as the user knows it
app_name() { [ "$1" = webkit ] && echo "Harness Browser" || echo Safari; }

webkit_release_code() {
  grep -qs 'export function bridgeHash' "$1/daemon/codehash.ts" || return 0
  bun "$1/daemon/codehash.ts" --webkit "$1"
}

webkit_ready() {
  local wanted="$1" before_start="$2" base="$3" i seen start
  for i in $(seq 1 60); do
    seen="$(curl -s --max-time 2 "$base/health" | jq -r '.extension | [.started // "", .code // ""] | join(" ")' 2>/dev/null || true)"
    start="${seen%% *}"
    if [ -n "$start" ] && [ "$start" != "$before_start" ] && { [ -z "$wanted" ] || [ "${seen#* }" = "$wanted" ]; }; then return 0; fi
    sleep 0.5
  done
  return 1
}

# restart MODE LABEL BASE LOG WHY: stops that browser's daemon once its
# calls in flight finish and starts the current release's. A daemon that
# does not start puts every daemon back on the release before (fallback).
# Meanwhile DATA/deploying holds the second it should be done by: a call
# that finds no daemon says a deploy restarts it (rpc.ts), not to install.
restart() {
  local m="$1" label="$2" base="$3" log="$4" why="$5" old pid busy i
  echo $(($(date +%s) + 120)) >"$DATA/deploying"
  old="$(health .pid "$base")"
  if [ -n "$old" ] && [ "$(job "$label")" = "$CURRENT/daemon/main.ts" ] && [ "$(job_mode "$label")" = "$m" ]; then
    busy="$(curl -s --max-time 5 -X POST -H 'content-type: application/json' -d "$(jq -cn --arg r "$what $sha: $why" '{reason: $r}')" "$base/shutdown" | jq -r '.inFlight // 0' 2>/dev/null || true)"
    [ "${busy:-0}" = 0 ] || echo "$m daemon: finishing $busy call(s) in flight first"
  elif [ "$m" = webkit ] && [ -f "$JOBS/$WEBKIT_BRIDGE.plist" ]; then
    if ! launchctl kickstart -k "gui/$(id -u)/$label"; then fallback; exit 1; fi
  else
    # Replacing the job lets the old daemon drain on SIGTERM.
    bun "$CURRENT/cli/browser.ts" daemon install "$m" >/dev/null
  fi
  # up to a minute of calls in flight, then the start
  for i in $(seq 1 180); do
    pid="$(health .pid "$base")"
    if [ -n "$pid" ] && [ "$pid" != "$old" ] && [ "$(health .code "$base")" = "$want" ]; then
      echo "$m daemon: restarted ($why)"
      if ! browser_running "$m"; then echo "$m daemon: $(app_name "$m") is not running; its extension connects when it starts"; return; fi
      for i in $(seq 1 60); do [ -n "$(health .extension.connectedAt "$base")" ] && return; sleep 0.5; done
      echo "$m daemon: its extension has not connected after 30 s, though $(app_name "$m") runs"
      return
    fi
    sleep 0.5
  done
  echo "$m daemon: no daemon of release $sha answered within 90 s; see $LOGS/$log" >&2
  fallback
  exit 1
}

# fallback: every daemon goes back to the release before, after each one's
# checkpoints are either kept (compatible) or restored from their unchanged
# pre-start snapshot, but only once every daemon has stopped: a writer still
# running keeps the release and the checkpoint bytes as they are. A release
# from before each browser had a daemon ran one for the whole Mac, which
# cannot run beside these jobs.
fallback() {
  local back m label base log c blocked="" stopped=() running="" restored=""
  back="$(release_id "$before")"
  [ -n "$back" ] && [ "$back" != "$sha" ] || return 0
  if ! grep -qs "DAEMONS" "$RELEASES/$back/daemon/front.ts"; then
    echo "no fallback: release $back ran one daemon for both browsers; release $sha stays current" >&2
    return 0
  fi
  while read -r m label base log <&3; do
    launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
    for c in $(seq 1 140); do launchctl print "gui/$(id -u)/$label" >/dev/null 2>&1 || break; sleep 0.5; done
    if launchctl print "gui/$(id -u)/$label" >/dev/null 2>&1; then running+=" $label"; else stopped+=("$label"); fi
  done 3< <(daemons)
  if [ -n "$running" ]; then
    echo "could not stop$running; no checkpoint or release restored" >&2
  else
    while read -r base c <&3; do
      [ -n "$c" ] || continue
      bun "$CHECKPOINTS" restore "$DATA" "$base" "$c" "$RELEASES/$back" "$REL" || blocked=1
    done 3<<<"$checkpoints"
    if [ -z "$blocked" ]; then
      before="releases/$sha"
      record_transition "automatic fallback"
      point "$back"
      restored=1
      echo "put back release $back with compatible checkpoints" >&2
    else
      # The new checkpoints remain the sole state. Never start a legacy
      # reader against them or discard changes made during failed startup.
      echo "fallback blocked; current release and checkpoint bytes retained" >&2
    fi
  fi
  if [ -n "$restored" ] && [ -n "${bridge_restart:-}" ]; then
    if [ -f "$CURRENT/webkit/bridge.ts" ]; then
      if ! launchctl kickstart -k "gui/$(id -u)/$WEBKIT_BRIDGE"; then
        echo "restored release $back, but its Harness Browser bridge could not start" >&2
      fi
    elif [ -n "$bridge_first" ]; then
      launchctl bootout "gui/$(id -u)/$WEBKIT_BRIDGE" 2>/dev/null || true
      rm -f "$JOBS/$WEBKIT_BRIDGE.plist"
    fi
  fi
  for label in "${stopped[@]:-}"; do [ -z "$label" ] || [ ! -f "$JOBS/$label.plist" ] || launchctl bootstrap "gui/$(id -u)" "$JOBS/$label.plist"; done
  if [ -n "$restored" ] && [ -n "${bridge_restart:-}" ] && [ -f "$CURRENT/webkit/bridge.ts" ] &&
     ! webkit_ready "$(webkit_release_code "$CURRENT")" "$webkit_was" "$WEBKIT_BASE"; then
    echo "restored release $back, but its Harness Browser bridge has not reconnected" >&2
  fi
}

trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP
tmp=""
checkpoints=""
retained=""
journaled=""
phase=""
require_current_layout
trap finish EXIT
mkdir -p "$RELEASES"
before="$(readlink "$CURRENT" 2>/dev/null || true)"
before_id="$(release_id "$before")"
pending_from=""
pending_to=""
pending_phase=""
pending_changed=false
if [ -e "$TRANSITION" ]; then
  if ! jq -e '
    type == "object" and (.from | type == "string" and test("^(|[0-9a-fA-F]{4,64})$")) and
    (.to | type == "string" and test("^[0-9a-fA-F]{4,64}$")) and
    (.phase | type == "string") and (.changed | type == "boolean") and (.snapshots | type == "string")
  ' "$TRANSITION" >/dev/null; then
    echo "cannot read the deployment transition in $TRANSITION; no release changed" >&2
    exit 1
  fi
  pending_from="$(jq -r .from "$TRANSITION")"
  pending_to="$(jq -r .to "$TRANSITION")"
  pending_phase="$(jq -r .phase "$TRANSITION")"
  pending_changed="$(jq -r .changed "$TRANSITION")"
  retained="$(jq -r .snapshots "$TRANSITION")"
  [ -z "$retained" ] || retained+=$'\n'
  if [ "$before_id" != "$pending_to" ] && [ "$before_id" != "$pending_from" ]; then
    echo "current does not match the unfinished transition in $TRANSITION; no release changed" >&2
    exit 1
  fi
fi
SAFARI_BASE="$(daemons | awk '$1 == "safari" { print $3 }')"

# A commit from before deploys by release has no daemon/codehash.ts: its
# daemon cannot say what it runs, so none is deployed or rolled back to.
if [ "$what" = rollback ]; then
  if [ -n "$pending_to" ] && [ "$before_id" = "$pending_to" ] && [ "$before_id" != "$pending_from" ]; then
    sha="$pending_from"
  else
    sha="$(previous_release "$before_id")"
  fi
  [[ "$sha" =~ ^[0-9a-fA-F]{4,64}$ ]] && [ -f "$RELEASES/$sha/daemon/codehash.ts" ] || { echo "no earlier release deployed by this script is recorded for ${before_id:-current}" >&2; exit 1; }
  # Releases before 11-27 are Safari Harness: other paths, labels, command
  # and MCP name, none of which this deploy can put back.
  [ -f "$RELEASES/$sha/cli/browser.ts" ] || { echo "$sha is from before Safari Harness became Browser Harness; rolling back across the rename is not supported" >&2; exit 1; }
  # Releases before 11-29 ran one daemon for the Mac, on the ports Safari's
  # daemon holds now.
  grep -qs "DAEMONS" "$RELEASES/$sha/daemon/front.ts" || { echo "$sha is from before each browser had a daemon; rolling back across that change is not supported" >&2; exit 1; }
else
  full="$(git -C "$ROOT" rev-parse --verify --quiet "${1:-HEAD}^{commit}")" || { echo "not a commit: ${1:-HEAD}" >&2; exit 2; }
  sha="$(git -C "$ROOT" rev-parse --short=7 "$full")"
  git -C "$ROOT" cat-file -e "$full:daemon/codehash.ts" 2>/dev/null || { echo "$sha predates deploys by release; deploy a later commit" >&2; exit 1; }
  # Check both sources: current may have switched while the old daemon
  # still runs. Resolve abbreviated ids before comparing, and fail closed
  # when this checkout cannot establish the installed release's ancestry.
  running="$(roots)"
  if [ -z "$before$running" ] && { [ -e "$CURRENT" ] || [ -L "$CURRENT" ] || [ -s "$DATA/deploys.log" ]; }; then
    echo "cannot identify the release in use; no release changed" >&2
    exit 1
  fi
  while IFS= read -r release; do
    [ -n "$release" ] || continue
    case "$release" in
      releases/*) live="${release#releases/}" ;;
      "$RELEASES"/*) live="${release#"$RELEASES/"}" ;;
      "$OLD/releases"/*) live="${release#"$OLD/releases/"}" ;;
      *) echo "cannot identify the release in use: $release; no release changed" >&2; exit 1 ;;
    esac
    if ! [[ "$live" =~ ^[0-9a-fA-F]{4,64}$ ]] || ! live_full="$(git -C "$ROOT" rev-parse --verify --quiet "$live^{commit}")"; then
      echo "cannot resolve release $live in this checkout; fetch or merge its history first; no release changed" >&2
      exit 1
    fi
    if ! git -C "$ROOT" merge-base --is-ancestor "$live_full" "$full" 2>/dev/null; then
      if [ "$(git -C "$ROOT" rev-parse "$live_full^{tree}")" = "$(git -C "$ROOT" rev-parse "$full^{tree}")" ]; then
        if [ -n "$same_tree" ]; then
          echo "note: $sha does not contain $live, a release in use, but their files are the same; deploying with --same-tree"
          continue
        fi
        echo "$sha does not contain $live, a release in use, but their files are the same: deploy with --same-tree, or merge it first; no release changed" >&2
        exit 1
      fi
      # A release deployed before its pull request merged, then squash-
      # merged (926a735 into 0acbd5d on 11-30): the target is not its
      # descendant, but merging it into the target changes nothing.
      if [ "$(git -C "$ROOT" merge-tree --write-tree "$full" "$live_full" 2>/dev/null | head -1)" = "$(git -C "$ROOT" rev-parse "$full^{tree}")" ]; then
        if [ -n "$squashed" ]; then
          echo "note: $sha does not contain $live, a release in use, but already holds every change it made; deploying with --squashed"
          continue
        fi
        echo "$sha does not contain $live, a release in use, but already holds every change it made (a squash merge): deploy with --squashed; no release changed" >&2
        exit 1
      fi
      {
        echo "$sha does not contain $live, a release in use; merge it first, or use --rollback for an intentional rollback; no release changed"
        echo "files that differ from $live to $sha:"
        git -C "$ROOT" diff --stat "$live_full" "$full"
      } >&2
      exit 1
    fi
  done <<<"$before"$'\n'"$running"
  left="$(git -C "$ROOT" status --porcelain -- daemon cli extension "Safari Harness" scripts docs omp webkit package.json | wc -l | tr -d ' ')"
  [ "$left" = 0 ] || echo "note: $left uncommitted change(s) in the checkout are not deployed"
  if [ ! -d "$RELEASES/$sha" ]; then
    tmp="$(mktemp -d "$RELEASES/.new.XXXXXX")"
    git -C "$ROOT" archive "$full" | tar --exclude=bench --exclude='*.test.ts' --exclude='*.fixture.ts' -x -C "$tmp"
    dependencies "$tmp"
    for f in "$tmp"/extension/*.js; do node --check "$f"; done
    # what the app and extension are built from, as git names it
    git -C "$ROOT" rev-parse "$full:extension" "$full:Safari Harness" | shasum -a 256 | cut -c1-16 >"$tmp/.extension"
    helpers "$tmp"
    mv "$tmp" "$RELEASES/$sha"
    tmp=""
  fi
fi
REL="$RELEASES/$sha"
changed=true
switch_from="$before_id"
if [ "$before_id" = "$sha" ]; then
  changed=false
  if [ "$pending_to" = "$sha" ] && [ "$pending_from" != "$sha" ]; then
    switch_from="$pending_from"
    changed="$pending_changed"
  else
    switch_from="$(previous_release "$before_id")"
  fi
fi
helper_sha="$sha"
if [ ! -f "$REL/scripts/deploy-checkpoints.ts" ]; then helper_sha="$before_id"; fi
CHECKPOINTS="$RELEASES/$helper_sha/scripts/deploy-checkpoints.ts"
if [ -z "$helper_sha" ] || [ ! -f "$CHECKPOINTS" ]; then
  echo "no versioned recovery helper in the selected or installed release; no release changed" >&2
  exit 1
fi

entrypoints=(./cli/browser.ts ./daemon/main.ts ./daemon/mcp.ts)
[ ! -f "$REL/webkit/bridge.ts" ] || entrypoints+=(./webkit/bridge.ts)
if ! (cd "$REL" && bun -e '
  const { success, logs } = await Bun.build({ entrypoints: Bun.argv.slice(1), target: "bun", throw: false });
  if (!success) {
    for (const log of logs) console.error(log);
    process.exit(1);
  }
' "${entrypoints[@]}"); then
  echo "release $sha has entry points that cannot build; no release changed" >&2
  exit 1
fi

# Refuse a manual downgrade before changing the app, links or daemon.
# Checking the current writer as well as the files prevents a race with
# its first version-2 write while the installer builds the app.
previous="$CURRENT"
[ -f "$previous/package.json" ] || previous="$REL"
while read -r m label base log <&3; do bun "$CHECKPOINTS" check "$DATA" "$base" "$previous" "$REL"; done 3< <(daemons)

# The app is built before anything changes, so a failed build changes nothing.
key="$(cat "$REL/.extension")"
app_key="$key"
pair_tool="$REL/daemon/bridge-pairing.ts"
pair_file="$DATA/bridge-pairing"
pair_args=()
pair_resource="Contents/PlugIns/Safari Harness Extension.appex/Contents/Resources/bridge-pairing"
pair_needs_install=false
if [ -f "$pair_tool" ]; then
  bun "$pair_tool" provision "$pair_file"
  app_key="$key-$(bun "$pair_tool" fingerprint "$pair_file")"
  bun "$pair_tool" verify "$pair_file" "$APP/$pair_resource" 2>/dev/null || pair_needs_install=true
  pair_args=("BROWSER_HARNESS_PAIR_INPUT=$pair_file")
fi
app=""
# The extension is installed again when it changed, or when the installed
# app is missing or invalid.
if { [ "$pending_to" = "$sha" ] && [ "$pending_phase" = "Safari app install" ]; } ||
   [ "$pair_needs_install" = true ] || [ "$key" != "$(cat "$DATA/installed-extension" 2>/dev/null || true)" ] || ! codesign --verify --deep "$APP" 2>/dev/null; then
  app="$DATA/apps/$app_key.zip"
  if [ ! -f "$app" ]; then
    mkdir -p -m 700 "$BUILD"
    chmod 700 "$BUILD"
    # Products is made anew, so the app holds only this release's files,
    # none an earlier build left; Xcode reuses the rest.
    rm -rf "$BUILD/Build/Products"
    if [ -z "${DEVELOPER_DIR:-}" ] && [[ "$(xcode-select -p)" != *.app/* ]] && [ -d /Applications/Xcode.app ]; then
      export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
    fi
    xcodebuild -checkFirstLaunchStatus || xcodebuild -runFirstLaunch
    # An App Store Connect key signs without an account in Xcode's settings
    # when ~/.appstoreconnect/safari-harness-signing names it: its key id,
    # then its team's issuer id; the key is private_keys/AuthKey_<id>.p8.
    signing=()
    if [ -s "$HOME/.appstoreconnect/safari-harness-signing" ]; then
      read -r ascId ascIssuer < "$HOME/.appstoreconnect/safari-harness-signing"
      signing=(-authenticationKeyPath "$HOME/.appstoreconnect/private_keys/AuthKey_$ascId.p8" -authenticationKeyID "$ascId" -authenticationKeyIssuerID "$ascIssuer")
    fi
    if ! (cd "$REL/Safari Harness" && xcodebuild -scheme "Safari Harness" -configuration Debug -derivedDataPath "$BUILD" -allowProvisioningUpdates ${signing[@]+"${signing[@]}"} ${pair_args[@]+"${pair_args[@]}"} build) >"$BUILD/build.log" 2>&1; then
      grep -E "error:|errSec|failed with" "$BUILD/build.log" | head -20 || true
      echo "the app did not build" >&2
      exit 1
    fi
    built="$BUILD/Build/Products/Debug/Safari Harness.app"
    if [ -f "$pair_tool" ]; then bun "$pair_tool" verify "$pair_file" "$built/$pair_resource"; fi
    # kept as a zip (which Safari never finds) for a rollback to install
    mkdir -p "$DATA/apps"
    (umask 077; ditto -c -k --keepParent "$built" "$app.part")
    mv "$app.part" "$app"
    rm -rf "$BUILD/Build/Products"
    if [ "$(du -sk "$BUILD" | cut -f1)" -gt "$BUILD_MAX_KIB" ]; then rm -rf -- "$BUILD"; fi
  fi
fi

staged_app=""
if [ -n "$app" ]; then
  tmp="$(mktemp -d "$DATA/.staged-app.XXXXXX")"
  ditto -x -k "$app" "$tmp"
  staged_app="$tmp/Safari Harness.app"
fi
if [ -f "$pair_tool" ]; then
  pair_app="${staged_app:-$APP}"
  bun "$pair_tool" verify "$pair_file" "$pair_app/$pair_resource"
  codesign --verify --deep "$pair_app" || { echo "the paired Safari bundle did not verify; no release changed" >&2; exit 1; }
  if [ -n "$staged_app" ] && [ "$what" = deploy ] && [ -n "$before_id" ] && [ "$before_id" != "$sha" ]; then
    while read -r m label base log <&3; do
      bun "$CHECKPOINTS" check "$DATA" "$base" "$REL" "$previous"
    done 3< <(daemons)
  fi
fi

# Xcode registers each copy of the app it builds, and a copy deleted later
# stays registered. At launch Safari looks for the app of every copy of the
# extension, and one it cannot find gets the extension turned off by name,
# the installed one's too (09-30). So every deploy unregisters each copy
# but the installed one, whoever built it, before installing.
found="$(strays)"
if [ -n "$found" ]; then
  while IFS= read -r copy; do
    case "$copy" in *.appex) pluginkit -r "$copy" 2>/dev/null || true ;; esac
    lsregister -u "$copy" 2>/dev/null || true
  done <<<"$found"
  echo "unregistered stray copies of the app:"
  sed 's/^/  /' <<<"$found"
  left="$(strays)"
  [ -z "$left" ] || { echo "still registered, so Safari turns the extension off when it next starts:" >&2; sed 's/^/  /' <<<"$left" >&2; }
fi

safari_was="$(health .extension.started "$SAFARI_BASE")"
WEBKIT_BASE="$(daemons | awk '$1 == "webkit" { print $3 }')"
webkit_was="$([ -z "$WEBKIT_BASE" ] || health .extension.started "$WEBKIT_BASE")"
bridge_code_was=""
bridge_want=""
bridge_change=""
bridge_restart=""
bridge_first=""
if [ -n "$WEBKIT_BASE" ] && [ -f "$REL/webkit/bridge.ts" ]; then
  bridge_code_was="$(health .extension.code "$WEBKIT_BASE")"
  bridge_want="$(webkit_release_code "$REL")"
  if [ -z "$bridge_want" ] || [ "$bridge_want" != "$bridge_code_was" ] || [ "$pair_needs_install" = true ]; then bridge_change=1; fi
  if [ ! -f "$JOBS/$WEBKIT_BRIDGE.plist" ]; then
    if browser_running webkit; then
      echo "Harness Browser is running without an installed bridge job; no release changed" >&2
      exit 1
    fi
    bridge_first=1
  else
    label="$(daemons | awk '$1 == "webkit" { print $2 }')"
    if [ "$(job "$label")" != "$CURRENT/daemon/main.ts" ] || [ "$(job_mode "$label")" != webkit ]; then
      echo "Harness Browser's daemon job could not be verified; no release changed" >&2
      exit 1
    fi
  fi
fi
while read -r m label base log <&3; do
  c="$(bun "$CHECKPOINTS" snapshot "$DATA" "$base" "$previous")"
  checkpoints+="$base $c"$'\n'
  retained+="$helper_sha $base $c"$'\n'
done 3< <(daemons)
record_transition switching
if [ "$before_id" != "$sha" ]; then
  printf '%s %s %s switching %s\n' "$(date -u +%FT%TZ)" "$sha" "${switch_from:--}" "$what" >>"$DATA/deploys.log"
fi
point "$sha"
echo "current: release $sha"
[ "$(readlink "$HOME/.bun/bin/browser" || true)" = "$CURRENT/cli/browser.ts" ] || ln -sfn "$CURRENT/cli/browser.ts" "$HOME/.bun/bin/browser"
# The browser skill, which agents read before their first call, is
# docs/skill-head.md and then the card (docs/GUIDE.md) word for word: the
# two never drift, and agents need no `browser guide` call after reading it,
# which 215 calls made in the two weeks before 10-19.
skill="$HOME/.agents/skills/browser/SKILL.md"
if [ -f "$CURRENT/docs/skill-head.md" ]; then
  mkdir -p "${skill%/*}"
  cat "$CURRENT/docs/skill-head.md" "$CURRENT/docs/GUIDE.md" >"$skill.new"
  mv "$skill.new" "$skill"
fi
# Safari Harness's skill would list beside it in new sessions.
[ ! -d "$HOME/.agents/skills/safari" ] || { trash "$HOME/.agents/skills/safari"; echo "the safari skill is now the browser skill"; }
# Give a remaining omp MCP entry its current name.
if [ -f "$MCP" ] && jq -e '.mcpServers.safari' "$MCP" >/dev/null 2>&1; then
  cfg="$(realpath "$MCP")"
  new="$(mktemp "$cfg.XXXXXX")"
  chmod "$(stat -f %Lp "$cfg")" "$new"
  jq --arg mcp "$CURRENT/daemon/mcp.ts" '.mcpServers.browser = (.mcpServers.safari + {args: [$mcp]}) | del(.mcpServers.safari)' "$cfg" >"$new"
  mv "$new" "$cfg"
  echo "omp's MCP server: safari is browser now in $MCP (new omp sessions)"
fi
[ "$(jq -r '.mcpServers.browser.args[0] // empty' "$MCP" 2>/dev/null || true)" = "$CURRENT/daemon/mcp.ts" ] ||
  echo "note: omp's browser MCP server does not run the deployed release; in $MCP set mcpServers.browser.args to [\"$CURRENT/daemon/mcp.ts\"]"
# omp waits 30 s for an MCP call unless the server's entry says longer,
# and the harness's calls run up to 120 s: until 11-06 about 60 calls in five
# sessions came back "outcome unknown" while they still ran, and agents
# retried them (I-3). So the entry's timeout is raised to 130000 ms.
if jq -e '.mcpServers.browser' "$MCP" >/dev/null 2>&1 && ! jq -e '(.mcpServers.browser.timeout | numbers) >= 130000' "$MCP" >/dev/null 2>&1; then
  cfg="$(realpath "$MCP")"
  new="$(mktemp "$cfg.XXXXXX")"
  chmod "$(stat -f %Lp "$cfg")" "$new"
  jq '.mcpServers.browser.timeout = 130000' "$cfg" >"$new"
  mv "$new" "$cfg"
  jq -e '.mcpServers.browser.timeout == 130000' "$MCP" >/dev/null || { echo "could not set mcpServers.browser.timeout to 130000 in $MCP" >&2; exit 1; }
  echo "omp's browser MCP server: timeout set to 130000 ms in $MCP (new omp sessions)"
fi
# New omp sessions load the runtime-authorized release hook. Existing
# sessions keep their loaded hook; agent_end alone is not task authority.
if [ -d "$EXTENSIONS" ]; then
  [ "$(readlink "$EXTENSIONS/browser-harness" || true)" = "$CURRENT/omp" ] || ln -sfn "$CURRENT/omp" "$EXTENSIONS/browser-harness"
  # Both hooks would load in new sessions; sessions that loaded it keep it.
  [ ! -L "$EXTENSIONS/safari-harness" ] || rm "$EXTENSIONS/safari-harness"
fi
for plist in "$JOBS"/at.aktan.browser-harness.routine.*.plist; do
  [ -f "$plist" ] || continue
  label="$(basename "$plist" .plist)"
  launched="$(plutil -extract EnvironmentVariables.BROWSER_HARNESS_LAUNCHD raw "$plist" 2>/dev/null || true)"
  [ "$(job "$label")" = "$CURRENT/cli/browser.ts" ] && [ "$launched" = "$label" ] && continue
  locks="$DATA/routines/.locks"
  mkdir -p "$locks"
  status=0
  lockf -k -t 0 "$locks/${label##*.}.run" /bin/bash -e -c '
    plutil -replace ProgramArguments.1 -string "$1/cli/browser.ts" "$2"
    plutil -extract EnvironmentVariables xml1 "$2" >/dev/null 2>&1 || plutil -insert EnvironmentVariables -xml "<dict/>" "$2"
    plutil -replace EnvironmentVariables.BROWSER_HARNESS_LAUNCHD -string "$3" "$2"
    launchctl bootout "gui/$(id -u)/$3" 2>/dev/null || true
    launchctl bootstrap "gui/$(id -u)" "$2"
  ' routine-upgrade "$CURRENT" "$plist" "$label" || status=$?
  if [ "$status" = 75 ]; then
    echo "routine ${label##*.}: still running; its job upgrade is deferred"
  elif [ "$status" != 0 ]; then
    exit "$status"
  else
    echo "routine ${label##*.}: now runs the deployed release"
  fi
done

want="$(bun "$REL/daemon/codehash.ts")"
# The first WebKit installation changes the default only after its bridge answers.
if [ -n "$bridge_change" ]; then printf '%s\n' "$$" >"$DATA/webkit-deploying"; fi
[ -z "$WEBKIT_BASE" ] || retire_ladybird
record_transition "daemon startup"
while read -r m label base log <&3; do
  ran="$(job "$label")"
  if [ "$ran" != "$CURRENT/daemon/main.ts" ]; then
    restart "$m" "$label" "$base" "$log" "its launchd job ran ${ran:-nothing}"
  elif [ "$(job_mode "$label")" != "$m" ]; then
    restart "$m" "$label" "$base" "$log" "its launchd job named no browser"
  elif [ "$(health .ok "$base")" != true ]; then
    restart "$m" "$label" "$base" "$log" "it was not running"
  elif [ "$(health .code "$base")" != "$want" ]; then
    restart "$m" "$label" "$base" "$log" "its code changed"
  elif [ "$m" = webkit ] && [ -n "$bridge_change" ]; then
    restart "$m" "$label" "$base" "$log" "Harness Browser's bridge changed"
  else
    echo "$m daemon: unchanged"
  fi
done 3< <(daemons)

if [ -n "$bridge_change" ]; then
  record_transition "webkit bridge startup"
  if [ -z "$bridge_first" ] && [ -n "$bridge_want" ] && [ "$(health .extension.code "$WEBKIT_BASE")" = "$bridge_want" ] &&
     [ "$(health .extension.started "$WEBKIT_BASE")" != "$webkit_was" ]; then
    echo "webkit: Harness Browser's bridge is already ready ($bridge_want)"
  else
    tabs=0
    if [ -z "$bridge_first" ] && { browser_running webkit || [ -n "$webkit_was" ]; }; then
      tabs="$(curl -fsS --max-time 5 "$WEBKIT_BASE/health?bridge-tabs" 2>/dev/null |
        jq -r 'select(.ok == true) | .browserTabs // empty' 2>/dev/null || true)"
    fi
    if [ "$tabs" != 0 ]; then
      echo "webkit: bridge restart deferred; Harness Browser was left running${bridge_code_was:+ at $bridge_code_was} (${tabs:-unknown number of} open tabs)"
    else
      bridge_restart=1
      if { [ -z "$bridge_first" ] && ! launchctl kickstart -k "gui/$(id -u)/$WEBKIT_BRIDGE"; } ||
         ! webkit_ready "$bridge_want" "$webkit_was" "$WEBKIT_BASE"; then
        echo "Harness Browser's bridge did not start the selected release; see $LOGS/webkit-bridge.log" >&2
        fallback
        exit 1
      fi
      echo "webkit: Harness Browser's bridge is ready${bridge_want:+ ($bridge_want)}"
    fi
  fi
fi
if [ -n "$bridge_first" ]; then
  { jq -c '.mode = "webkit"' "$DATA/browser.json" 2>/dev/null || echo '{"mode":"webkit"}'; } >"$DATA/browser.json.new"
  mv "$DATA/browser.json.new" "$DATA/browser.json"
  echo "browser: agents use Harness Browser from now on"
fi

if [ -n "$app" ]; then
  record_transition "Safari app install"
  rm -f "$DATA/installed-extension"
  rsync -a --delete "$staged_app/" "$APP/"
  rm -rf -- "$tmp"
  tmp=""
  codesign --verify --deep "$APP" || { echo "extension: the installed Safari app could not be verified" >&2; exit 1; }
  lsregister -f "$APP"
  pluginkit -a "$APPEX"
  echo "$key" >"$DATA/installed-extension"
  # Safari reloads the installed extension.
  if browser_running safari; then
    now=""
    for i in $(seq 1 60); do
      now="$(health .extension.started "$SAFARI_BASE")"
      if [ -n "$now" ] && [ "$now" != "$safari_was" ]; then echo "extension: installed; Safari's reconnected after $((i / 2)) s"; break; fi
      sleep 0.5
    done
    [ -n "$now" ] && [ "$now" != "$safari_was" ] || { echo "extension: installed, but Safari did not send a new hello after 30 s" >&2; exit 1; }
  else
    echo "extension: installed; Safari is not running, so it loads it when it starts"
  fi
else
  echo "extension: unchanged"
fi

rm -f "$DATA/deploying" "$DATA/webkit-deploying"

# The live release sat off master for a day on 10-23, and work started from
# master lacked its fixes (HD-1). Its .upstream says how far ahead of
# origin/master it is, as this checkout knows origin, for browser status.
unmerged=""
master="$(git -C "$ROOT" rev-parse --verify --quiet "origin/master^{commit}" || true)"
ahead="$([ -z "$master" ] || git -C "$ROOT" rev-list --count "$master..$sha" 2>/dev/null || true)"
if [ -n "$ahead" ]; then
  branch="$(git -C "$ROOT" name-rev --name-only --no-undefined --refs='refs/heads/*' "$sha" 2>/dev/null || echo "$sha")"
  jq -n --arg branch "$branch" --argjson ahead "$ahead" --arg master "${master:0:7}" --arg at "$(date -u +%FT%TZ)" '{branch: $branch, ahead: $ahead, master: $master, at: $at}' >"$REL/.upstream"
  if [ "$ahead" != 0 ]; then
    unmerged=" unmerged $branch"
    echo "warning: release $sha is $ahead commit(s) ahead of origin/master, from branch $branch; merge it, or work started from master lacks it" >&2
  fi
else
  rm -f "$REL/.upstream"
fi
record_transition verified
if [ "$changed" = true ]; then
  last="$(tail -n 1 "$DATA/deploys.log" 2>/dev/null | cut -d' ' -f2- || true)"
  action="$sha ${switch_from:--} $what$unmerged"
  [ "$last" = "$action" ] || printf '%s %s\n' "$(date -u +%FT%TZ)" "$action" >>"$DATA/deploys.log"
fi
while read -r owner base c <&3; do
  [ -n "$c" ] && [ -e "$c" ] || continue
  if ! [[ "$owner" =~ ^[0-9a-fA-F]{4,64}$ ]] || [ ! -f "$RELEASES/$owner/scripts/deploy-checkpoints.ts" ]; then
    echo "cannot discard recovery backup with missing versioned helper: $c" >&2
    exit 1
  fi
  bun "$RELEASES/$owner/scripts/deploy-checkpoints.ts" discard "$DATA" "$base" "$c"
done 3<<<"$retained"
for orphan in "$DATA"/.checkpoint-rollback-*; do
  [ -d "$orphan" ] || continue
  port="$(jq -er '.port | numbers | select(. >= 1 and . <= 65535 and . == floor)' "$orphan/snapshot.json" 2>/dev/null)" || port=""
  if [ -z "$port" ] || ! bun "$CHECKPOINTS" discard "$DATA" "http://127.0.0.1:$port" "$orphan"; then
    echo "unrecognized recovery backup retained at $orphan" >&2
  fi
done
rm -f "$TRANSITION"
journaled=""
checkpoints=""
retire

# Keep current, live releases and the newest KEEP others.
if ! live="$(in_use)"; then
  echo "cleanup skipped: process identity unavailable"
  exit 0
fi
running="$(roots)"
n=0
while IFS= read -r r; do
  [ -d "$r" ] && [ ! -L "$r" ] || continue
  id="${r##*/}"
  if [ "$id" = "$sha" ] || grep -qxF "$r" <<<"$running" || grep -qxF "$id" <<<"$live"; then continue; fi
  n=$((n + 1))
  if [ "$n" -gt "$KEEP" ]; then rm -rf -- "$r"; fi
done < <(find "$RELEASES" -mindepth 1 -maxdepth 1 -type d -exec stat -f '%m %N' {} + | sort -rn | cut -d' ' -f2-)
for zip in "$DATA"/apps/*.zip; do
  [ -f "$zip" ] || continue
  app_source="$(basename "$zip" .zip)"
  if [[ "$app_source" =~ ^(.+)-[a-f0-9]{16}$ ]]; then app_source="${BASH_REMATCH[1]}"; fi
  grep -qxs "$app_source" "$RELEASES"/*/.extension || rm -f -- "$zip"
done
processes="$(ps -axww -o command=)" || exit 0
files="$(lsof -nP -d cwd,txt -Fn 2>/dev/null || true)"
grep -q '^n/' <<<"$files" || exit 0
for r in "$RELEASES"/*; do
  [ -d "$r/node_modules" ] && [ ! -L "$r/node_modules" ] && [ -f "$r/bun.lock" ] || continue
  id="${r##*/}"
  if [ "$id" = "$sha" ] || grep -qxF "$r" <<<"$running" || grep -qxF "$id" <<<"$live"; then continue; fi
  dependencies "$r"
done
for cache in "$DATA"/deps/*; do
  [ -d "$cache" ] || continue
  if grep -qF "$cache" <<<"$processes" || grep -qF "n$cache" <<<"$files"; then continue; fi
  used=""
  for modules in "$RELEASES"/*/node_modules; do
    [ "$(readlink "$modules" 2>/dev/null || true)" != "$cache/node_modules" ] || used=1
  done
  [ -n "$used" ] || rm -rf -- "$cache"
done
for stale in "$DATA/ladybird" "$DATA/retired-rollbacks-2026-11-30" "$DATA"/*-48336.* "$LOGS/daemon-ladybird.log" "$LOGS"/*-48336.*; do
  [ -e "$stale" ] || continue
  if grep -qF "$stale" <<<"$processes" || grep -qxF "n$stale" <<<"$files" || grep -qF "n$stale/" <<<"$files"; then continue; fi
  if [[ "$stale" = *-48336.* ]] && lsof -nP -iTCP:48336 -sTCP:LISTEN >/dev/null 2>&1; then continue; fi
  rm -rf -- "$stale"
done
if [ -d "$BUILD" ] && ! grep -qF "$BUILD" <<<"$processes" && ! grep -qF "n$BUILD" <<<"$files" &&
   [ "$(du -sk "$BUILD" | cut -f1)" -gt "$BUILD_MAX_KIB" ]; then
  rm -rf -- "$BUILD"
fi
