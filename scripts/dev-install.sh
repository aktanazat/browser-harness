#!/bin/bash
# Deploy a commit of this checkout as the Browser Harness in use.
#
#   scripts/dev-install.sh [COMMIT]    deploy COMMIT (default: HEAD)
#   scripts/dev-install.sh --same-tree [COMMIT]
#                                      deploy COMMIT though it does not
#                                      contain a release in use whose files
#                                      are the same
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
#   - Each browser's daemon (Safari's, and Ladybird's once Ladybird Harness
#     is installed), when what it runs (daemon/codehash.ts) differs from what
#     it reports, or its launchd job runs something else. It finishes its
#     calls in flight first, and calls that arrive meanwhile wait for the
#     new daemon (rpc.ts). A failed start can return to the previous release
#     only without losing newer checkpoint metadata.
#   - The app and extension, when extension/ or "Safari Harness/" differ
#     from the installed ones, or the installed app is missing or invalid.
#     Safari reloads the extension, which reconnects to its
#     daemon; Safari gives every tab a new id then, and the extension tells
#     the daemon each old id's new one, so agents keep their tabs. The
#     Ladybird bridge, which runs the extension too, starts again.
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
# Until 11-27 this was Safari Harness: its data, logs, CLI, skill, MCP
# server, omp hook and launchd labels went by safari. The first deploy of
# Browser Harness moves them (migrate below); the old data and log folders
# and the safari command stay as links to the new ones while a process
# started before still uses them (retire below).
OLD="$HOME/.local/share/safari-harness"
OLD_LOGS="$HOME/Library/Logs/safari-harness"
OLD_DAEMON=at.aktan.safari-harness.daemon
LADYBIRD_APP="/Applications/Ladybird Harness.app"
# Each browser's daemon, as daemon/front.ts DAEMONS has it: its mode, launchd
# label, address and log. Ladybird's runs once Ladybird Harness is installed.
# A deploy to a scratch daemon (BROWSER_HARNESS_HTTP) has that one alone.
daemons() {
  if [ -n "${BROWSER_HARNESS_HTTP:-}" ]; then echo "safari at.aktan.browser-harness.daemon $BROWSER_HARNESS_HTTP daemon.log"; return; fi
  echo "safari at.aktan.browser-harness.daemon http://127.0.0.1:37334 daemon.log"
  [ ! -d "$LADYBIRD_APP" ] || echo "ladybird at.aktan.browser-harness.daemon.ladybird http://127.0.0.1:37336 daemon-ladybird.log"
}
# The port Ladybird's bridge dials: its daemon's ws port (DAEMONS).
LADYBIRD_WS=37335
# releases kept besides the current one, however old
KEEP=5
PATH="$PATH:/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support"

same_tree=""
if [ "${1:-}" = --same-tree ]; then same_tree=1; shift; fi
case "${1:-}" in
  --rollback) [ -z "$same_tree" ] || { echo "usage: $0 [--same-tree] [COMMIT] | --rollback" >&2; exit 2; }; what=rollback ;;
  -*) echo "usage: $0 [--same-tree] [COMMIT] | --rollback" >&2; exit 2 ;;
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
# in_use: pinned paths and every release current since the oldest live
# client started. point touches each release as it stops being current.
in_use() {
  local processes files up cmd d h m s now oldest="" r physical
  processes="$(ps -axww -o etime=,command=)" || return 1
  [ -n "$processes" ] || return 1
  files="$(lsof -nP -d cwd,txt -Fn 2>/dev/null)" || return 1
  grep -q '^n/' <<<"$files" || return 1
  now="$(date +%s)"
  while read -r up cmd; do
    [[ "$up" =~ ^([0-9]+-)?([0-9]+:)?[0-9]+:[0-9]+$ ]] && [ -n "$cmd" ] || return 1
    case "$cmd" in
      *"$CURRENT/"* | *"$OLD/current/"* | *"$HOME/.bun/bin/browser"* | *"$HOME/.bun/bin/safari"*)
        d=0 h=0
        [[ "$up" != *-* ]] || { d="${up%%-*}"; up="${up#*-}"; }
        [[ "$up" != *:*:* ]] || { h="${up%%:*}"; up="${up#*:}"; }
        m="${up%:*}" s="${up#*:}"
        up=$((now - ((10#$d * 24 + 10#$h) * 60 + 10#$m) * 60 - 10#$s))
        [ -n "$oldest" ] && [ "$oldest" -le "$up" ] || oldest="$up" ;;
    esac
  done <<<"$processes"
  for r in "$RELEASES"/*/; do
    r="${r%/}"
    physical="$(cd "$r" && pwd -P)" || return 1
    if grep -qF "$r" <<<"$processes" || grep -qF "$OLD/releases/$(basename "$r")" <<<"$processes" || grep -qF "$physical" <<<"$processes" || grep -qxF "n$physical" <<<"$files" || grep -qF "n$physical/" <<<"$files"; then
      basename "$r"
    elif [ -n "$oldest" ]; then
      [ "$(stat -f %m "$r")" -lt "$oldest" ] || basename "$r"
    fi
  done
  return 0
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
# mode: the browser the harness drives (daemon/front.ts), safari when unset
mode() { jq -r '.mode // "safari"' "$DATA/browser.json" 2>/dev/null || echo safari; }

# migrate: once, from Safari Harness, before anything is checked or built.
# The data and logs move (a rename on one disk, so files the old daemon
# holds open stay its own), the old paths become links to the new, and the
# browser choice gains its mode beside the bundle old code reads. A folder
# under the new name with no install in it (a test's task file, 11-27) goes
# to the Trash; an install under both names stops the deploy.
migrate() {
  local from to
  for from in "$OLD" "$OLD_LOGS"; do
    to="${from%/*}/browser-harness"
    [ -d "$from" ] && [ ! -L "$from" ] || continue
    if [ -e "$to" ]; then
      [ ! -e "$to/current" ] && [ ! -e "$to/releases" ] && [ ! -e "$to/daemon.log" ] || { echo "both $from and $to hold an install; move one aside, then deploy again" >&2; exit 1; }
      trash "$to"
    fi
    mv "$from" "$to"
    ln -s browser-harness "$from"
    echo "migrate: $from moved to $to"
  done
  if [ -f "$DATA/browser.json" ] && ! jq -e 'has("mode")' "$DATA/browser.json" >/dev/null 2>&1; then
    jq '. + {mode: (if (.bundle // "") | startswith("org.ladybird.") then "ladybird" else "safari" end)}' "$DATA/browser.json" >"$DATA/browser.json.new"
    mv "$DATA/browser.json.new" "$DATA/browser.json"
    echo "migrate: browser mode $(mode)"
  fi
}

# relabel: once current is the new release, Safari Harness's routine and
# Ladybird bridge jobs run it under new labels, and saved routine prompts
# name the browser tools and skill.
relabel() {
  local plist label port helper
  for plist in "$JOBS"/at.aktan.safari-harness.routine.*.plist; do
    [ -f "$plist" ] || continue
    label="$(basename "$plist" .plist)"
    label="${label/safari-harness/browser-harness}"
    sed -e "s#safari-harness#browser-harness#g" -e "s#cli/safari\.ts#cli/browser.ts#g" "$plist" >"$JOBS/$label.plist"
    launchctl bootout "gui/$(id -u)/$(basename "$plist" .plist)" 2>/dev/null || true
    rm -f "$plist"
    launchctl bootstrap "gui/$(id -u)" "$JOBS/$label.plist"
    echo "migrate: routine ${label##*.} is $label now"
  done
  for plist in "$DATA"/routines/*.md; do
    [ -f "$plist" ] && grep -qF -e "safari tools" -e "skill://safari" -e "safari guide" "$plist" || continue
    sed -i '' -e "s#a scheduled Safari routine#a scheduled browser routine#" -e "s#the safari tools (read skill://safari first)#the browser tools (read skill://browser first)#" -e "s#safari guide#browser guide#g" "$plist"
  done
  for plist in "$JOBS"/dev.aktan.safari-harness.ladybird-bridge-*.plist; do
    [ -f "$plist" ] || continue
    label="$(basename "$plist" .plist)"
    port="${label##*-}"
    label="${label/safari-harness/browser-harness}"
    sed "s#safari-harness#browser-harness#g" "$plist" >"$JOBS/$label.plist"
    helper="$DATA/ladybird-attach-$port.sh"
    [ ! -f "$helper" ] || sed -i '' "s#safari-harness#browser-harness#g" "$helper"
    launchctl bootout "gui/$(id -u)/$(basename "$plist" .plist)" 2>/dev/null || true
    rm -f "$plist"
    launchctl bootstrap "gui/$(id -u)" "$JOBS/$label.plist"
    # The bridge attaches to the Ladybird that runs, as when its app starts.
    if pgrep -f "^$LADYBIRD_APP/Contents/MacOS/" >/dev/null; then launchctl kickstart "gui/$(id -u)/$label"; fi
    echo "migrate: the Ladybird bridge for port $port is $label now"
  done
}

# retire: the old paths go once no process started under them is left (an
# agent session's MCP server runs from the data folder it started with,
# and every agent session has one), and once Ladybird Harness no longer
# names its bridge's helper there (ladybird/install-app.sh writes the new
# path; the app is not changed while it runs).
retire() {
  local procs link
  [ -L "$OLD" ] || [ -L "$HOME/.bun/bin/safari" ] || [ -L "$OLD_LOGS" ] || return 0
  # Read whole before matching, so the match is not of grep's own command.
  procs="$(ps -axww -o command=)"
  if grep -qF -e "$OLD/" -e "$HOME/.bun/bin/safari" <<<"$procs"; then
    echo "note: processes started before the rename still run from $OLD; it stays a link until they end"
    return 0
  fi
  if plutil -extract LSEnvironment.LADYBIRD_ATTACH_HELPER raw "$LADYBIRD_APP/Contents/Info.plist" 2>/dev/null | grep -qF "$OLD/"; then
    echo "note: Ladybird Harness still starts its bridge through $OLD; it stays a link until ladybird/install-app.sh --bridge runs again"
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
  rm -f "$DATA/deploying"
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

# helpers DIR: the release's helpers (each scripts/X.swift built to
# scripts/X), copied from the current release when all their sources are
# the same, else built by the release's own `bun run helpers`
helpers() {
  local src same=true
  for src in "$1"/scripts/*.swift; do
    cmp -s "$src" "$CURRENT/scripts/${src##*/}" && [ -x "$CURRENT/scripts/$(basename "$src" .swift)" ] || same=false
  done
  if $same; then
    for src in "$1"/scripts/*.swift; do cp -p "$CURRENT/scripts/$(basename "$src" .swift)" "${src%.swift}"; done
  elif ! (cd "$1" && bun run helpers) >"$1/.helpers.log" 2>&1; then
    tail -n 20 "$1/.helpers.log"
    echo "the helpers did not build" >&2
    exit 1
  fi
  for src in "$1"/scripts/*.swift; do
    [ -x "${src%.swift}" ] || echo "warning: scripts/$(basename "$src" .swift) was not built; add it to package.json's helpers" >&2
  done
}

# job_mode LABEL: the browser its launchd job names (BROWSER_HARNESS_MODE),
# "" for a job from before each browser had a daemon
job_mode() { plutil -extract EnvironmentVariables.BROWSER_HARNESS_MODE raw "$JOBS/$1.plist" 2>/dev/null || true; }
# browser_running MODE: whether that browser's app runs
browser_running() {
  if [ "$1" = ladybird ]; then pgrep -f "^$LADYBIRD_APP/Contents/MacOS/" >/dev/null; else pgrep -x Safari >/dev/null; fi
}
# app_name MODE: the app its extension lives in, as the user knows it
app_name() { [ "$1" = ladybird ] && echo "Ladybird Harness" || echo Safari; }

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
  else
    # a new launchd job: launchd stops the old daemon with SIGTERM, which
    # also lets its calls in flight finish (main.ts). Safari Harness's
    # daemon ran under another label, and goes first: two daemons cannot
    # both take the ports.
    if [ -f "$JOBS/$OLD_DAEMON.plist" ]; then
      launchctl bootout "gui/$(id -u)/$OLD_DAEMON" 2>/dev/null || true
      rm -f "$JOBS/$OLD_DAEMON.plist"
    fi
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
  local back m label base log c blocked="" stopped=() running=""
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
      echo "put back release $back with compatible checkpoints" >&2
    else
      # The new checkpoints remain the sole state. Never start a legacy
      # reader against them or discard changes made during failed startup.
      echo "fallback blocked; current release and checkpoint bytes retained" >&2
    fi
  fi
  for label in "${stopped[@]:-}"; do [ -z "$label" ] || [ ! -f "$JOBS/$label.plist" ] || launchctl bootstrap "gui/$(id -u)" "$JOBS/$label.plist"; done
}

# split: once, the Mac's one daemon becomes one for each browser. When it
# drove Ladybird, its tabs, windows, history, loads, journal and calls are
# Ladybird's and move to Ladybird's daemon's port, so Safari's daemon never
# takes a Ladybird tab id for a Safari tab of the user's. splitting says
# whether this deploy splits; split_files lists each move as "from to".
SPLIT_FILES=("$DATA/tabs-%s.json" "$DATA/spaces-%s.json" "$DATA/history-%s.json" "$DATA/history-%s.json.pictures" "$DATA/loads-%s.jsonl" "$LOGS/journal-%s.jsonl" "$LOGS/calls-%s.jsonl")
splitting() {
  [ -z "${BROWSER_HARNESS_HTTP:-}" ] && [ -f "$JOBS/at.aktan.browser-harness.daemon.plist" ] && [ -z "$(job_mode at.aktan.browser-harness.daemon)" ] && [ "$(mode)" = ladybird ]
}
split_files() {
  local f
  # shellcheck disable=SC2059
  for f in "${SPLIT_FILES[@]}"; do printf '%s %s\n' "$(printf "$f" 37334)" "$(printf "$f" 37336)"; done
}
# split_check: before anything changes, a split whose destination is taken
# stops the deploy; Safari's daemon must never start on Ladybird's state.
split_check() {
  local from to taken=""
  splitting || return 0
  while read -r from to; do
    if [ -e "$from" ] && [ -e "$to" ]; then taken+=" $to"; fi
  done < <(split_files)
  [ -z "$taken" ] || { echo "the Ladybird daemon's state cannot move to port 37336, which already has:$taken; move those aside, then deploy again; nothing changed" >&2; exit 1; }
}
split() {
  local safari=at.aktan.browser-harness.daemon from to i
  splitting || return 0
  launchctl bootout "gui/$(id -u)/$safari" 2>/dev/null || true
  for i in $(seq 1 140); do launchctl print "gui/$(id -u)/$safari" >/dev/null 2>&1 || break; sleep 0.5; done
  if launchctl print "gui/$(id -u)/$safari" >/dev/null 2>&1; then echo "split: the old daemon did not stop within 70 s; its state stays on port 37334 and no daemon was started" >&2; exit 1; fi
  while read -r from to; do
    if [ -e "$from" ]; then mv "$from" "$to"; fi
  done < <(split_files)
  echo "split: the Ladybird daemon's state moved to port 37336; Safari's daemon starts on 37334"
}

# rebridge LABEL: a Ladybird bridge job dials Ladybird's daemon. One that
# dialed another port (the one daemon before 11-29) gets the label of that
# port, and the helper Ladybird Harness runs as it starts, whose path its
# Info.plist names, starts the new label. Sets BRIDGE to the job's label,
# and BRIDGE_MOVED when the job was loaded again, which stops its bridge.
rebridge() {
  local old="$1" new helper
  BRIDGE="$old" BRIDGE_MOVED=""
  [ "$(/usr/libexec/PlistBuddy -c 'Print :ProgramArguments:5' "$JOBS/$old.plist")" != "$LADYBIRD_WS" ] || return 0
  new="dev.aktan.browser-harness.ladybird-bridge-$LADYBIRD_WS"
  /usr/libexec/PlistBuddy -c "Set :ProgramArguments:5 $LADYBIRD_WS" -c "Set :Label $new" "$JOBS/$old.plist"
  launchctl bootout "gui/$(id -u)/$old" 2>/dev/null || true
  if [ "$old" != "$new" ]; then mv "$JOBS/$old.plist" "$JOBS/$new.plist"; fi
  for helper in "$DATA"/ladybird-attach-*.sh; do
    [ ! -f "$helper" ] || sed -i '' "s#/$old\$#/$new#" "$helper"
  done
  launchctl bootstrap "gui/$(id -u)" "$JOBS/$new.plist"
  BRIDGE="$new" BRIDGE_MOVED=1
  echo "ladybird: the bridge ($new) dials the Ladybird daemon on $LADYBIRD_WS now"
}

trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP
tmp=""
checkpoints=""
retained=""
journaled=""
phase=""
trap finish EXIT
# Before anything makes the new data folder, which would stop the move.
migrate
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
  for release in "$before" $running; do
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
      {
        echo "$sha does not contain $live, a release in use; merge it first, or use --rollback for an intentional rollback; no release changed"
        echo "files that differ from $live to $sha:"
        git -C "$ROOT" diff --stat "$live_full" "$full"
      } >&2
      exit 1
    fi
  done
  left="$(git -C "$ROOT" status --porcelain -- daemon cli extension "Safari Harness" scripts docs omp package.json | wc -l | tr -d ' ')"
  [ "$left" = 0 ] || echo "note: $left uncommitted change(s) in the checkout are not deployed"
  if [ ! -d "$RELEASES/$sha" ]; then
    tmp="$(mktemp -d "$RELEASES/.new.XXXXXX")"
    git -C "$ROOT" archive "$full" | tar -x -C "$tmp"
    if [ -f "$tmp/bun.lock" ]; then bun install --cwd "$tmp" --frozen-lockfile --production; fi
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

if ! (cd "$REL" && bun -e '
  const { success, logs } = await Bun.build({ entrypoints: Bun.argv.slice(1), target: "bun", throw: false });
  if (!success) {
    for (const log of logs) console.error(log);
    process.exit(1);
  }
' ./cli/browser.ts ./daemon/main.ts ./daemon/mcp.ts); then
  echo "release $sha has entry points that cannot build; no release changed" >&2
  exit 1
fi

split_check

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

# The one daemon's state splits before the switch (split), so the release
# that starts goes live on its own ports, and its snapshot is the moved state.
safari_was="$(health .extension.started "$SAFARI_BASE")"
LADYBIRD_BASE="$(daemons | awk '$1 == "ladybird" { print $3 }')"
ladybird_was="$([ -z "$LADYBIRD_BASE" ] || health .extension.started "$LADYBIRD_BASE")"
split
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
relabel
[ "$(readlink "$HOME/.bun/bin/browser" || true)" = "$CURRENT/cli/browser.ts" ] || ln -sfn "$CURRENT/cli/browser.ts" "$HOME/.bun/bin/browser"
# Agents started before the rename call safari until they end (retire).
[ ! -L "$HOME/.bun/bin/safari" ] || [ "$(readlink "$HOME/.bun/bin/safari")" = "$CURRENT/cli/browser.ts" ] || ln -sfn "$CURRENT/cli/browser.ts" "$HOME/.bun/bin/safari"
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
# omp's MCP server for the harness is named browser, so agents see its tools
# as mcp__browser_*. Sessions started before keep the safari server they
# started, which runs from the old data folder until they end.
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
  [ "$(job "$label")" = "$CURRENT/cli/browser.ts" ] && continue
  plutil -replace ProgramArguments.1 -string "$CURRENT/cli/browser.ts" "$plist"
  launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
  launchctl bootstrap "gui/$(id -u)" "$plist"
  echo "routine ${label##*.}: now runs the deployed release"
done

want="$(bun "$REL/daemon/codehash.ts")"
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
  else
    echo "$m daemon: unchanged"
  fi
done 3< <(daemons)
rm -f "$DATA/deploying"

# Each Ladybird bridge job dials Ladybird's daemon (rebridge) and runs
# current's ladybird/bridge.ts, never the release ladybird/install-app.sh ran
# from: a job naming a release kept running that release after every deploy
# (11-28: b9564d6 still ran after 106e311 went live). Every job is rewritten
# first; a job loaded again has its bridge stopped (it has no RunAtLoad), so
# each bridge that needs this release starts before waiting on Safari.
record_transition "browser bridges"
bridges=()
for plist in "$JOBS"/dev.aktan.browser-harness.ladybird-bridge-*.plist; do
  [ -f "$plist" ] || continue
  rebridge "$(basename "$plist" .plist)"
  label="$BRIDGE" plist="$JOBS/$BRIDGE.plist" moved="$BRIDGE_MOVED"
  if [ "$(/usr/libexec/PlistBuddy -c 'Print :ProgramArguments:1' "$plist")" != "$CURRENT/ladybird/bridge.ts" ]; then
    /usr/libexec/PlistBuddy -c "Set :ProgramArguments:1 $CURRENT/ladybird/bridge.ts" "$plist"
    launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
    launchctl bootstrap "gui/$(id -u)" "$plist"
    moved=1
  fi
  bridge_changed="$([ -z "$before" ] || { diff -rq "$DATA/$before/ladybird" "$REL/ladybird" && diff -rq "$DATA/$before/extension" "$REL/extension"; } >/dev/null 2>&1 || echo 1)"
  # A bridge whose daemon has no extension connected starts again too, which
  # until 11-29 only an extension reinstall did on the side.
  disconnected="$([ -z "$LADYBIRD_BASE" ] || [ -n "$(health .extension.started "$LADYBIRD_BASE")" ] || echo 1)"
  if [ "$pair_needs_install" = true ] || [ -n "$moved" ] || [ -n "$bridge_changed" ] || [ -n "$disconnected" ]; then bridges+=("$label"); fi
done

ladybird_start_failed=false
if browser_running ladybird; then
  for label in ${bridges[@]+"${bridges[@]}"}; do
    if launchctl kickstart -k "gui/$(id -u)/$label"; then
      echo "ladybird: the bridge ($label) runs this release now"
    else
      ladybird_start_failed=true
    fi
  done
else
  bridges=()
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

if [ "$ladybird_start_failed" = true ]; then
  record_transition "Ladybird bridge startup"
  echo "the Ladybird bridge could not start; see ~/.local/share/browser-harness/ladybird/bridge.log" >&2
  exit 1
fi
if [ ${#bridges[@]} -gt 0 ] && [ -n "$LADYBIRD_BASE" ]; then
  record_transition "Ladybird bridge startup"
  now=""
  for i in $(seq 1 60); do
    now="$(health .extension.started "$LADYBIRD_BASE")"
    if [ -n "$now" ] && [ "$now" != "$ladybird_was" ]; then echo "ladybird: its bridge reconnected after $((i / 2)) s"; break; fi
    sleep 0.5
  done
  [ -n "$now" ] && [ "$now" != "$ladybird_was" ] || { echo "ladybird: its bridge has not reconnected after 30 s; see ~/.local/share/browser-harness/ladybird/bridge.log" >&2; exit 1; }
fi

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

# Kept: the current release, the newest KEEP others, any current in the
# last week (an agent session's MCP server may still run it), and the one
# the daemon runs, plus releases used by live clients. App zips no kept
# release is built from go too.
if ! live="$(in_use)"; then
  echo "cleanup skipped: process identity unavailable"
  exit 0
fi
running="$(roots)"
n=0
for r in $(ls -t "$RELEASES"); do
  n=$((n + 1))
  if [ "$n" -gt $((KEEP + 1)) ] && ! grep -qxF "$RELEASES/$r" <<<"$running" && ! grep -qxF "$r" <<<"$live" && [ -z "$(find "$RELEASES/$r" -maxdepth 0 -mtime -7)" ]; then trash "$RELEASES/$r"; fi
done
for zip in "$DATA"/apps/*.zip; do
  [ -f "$zip" ] || continue
  app_source="$(basename "$zip" .zip)"
  if [[ "$app_source" =~ ^(.+)-[a-f0-9]{16}$ ]]; then app_source="${BASH_REMATCH[1]}"; fi
  grep -qxs "$app_source" "$RELEASES"/*/.extension || trash "$zip"
done
