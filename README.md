# browser-harness

Drive Harness Browser, the agents' own, or Safari from the terminal, an agent,
or any Chrome-DevTools-Protocol client — without WebKit's remote-inspection toggle.

Safari web extensions cannot use `chrome.debugger` (it does not exist there),
so this harness is built the way Safari allows: a signed Safari Web Extension
whose background page keeps a WebSocket to a local daemon. The daemon exposes
the same tool surface Aside's daemon does, plus a CDP shim and an MCP server.

Browser Harness is one harness with two browsers, Harness Browser and
Safari, each driven by a daemon of its own; both run at once. Harness
Browser is the default: the agents' own browser, which nothing an agent
does shows on the user's screen (see Harness Browser). Safari needs the
Safari Harness extension app (see Setup). Any command takes `--browser
webkit|safari` for that call alone, and `BROWSER_HARNESS_MODE=webkit|safari`
does the same for a shell or a process; without either, a call drives the
default, which `browser mode` prints and sets.

## Pieces

| Directory | What it contains |
| --- | --- |
| `extension/` | Safari extension. It connects to the daemon and reads or acts on pages. |
| `daemon/` | Browser tools, local HTTP and CDP endpoints, the MCP server, and task state. |
| `cli/`, `omp/` | The `browser` command and the agent integration. |
| `webkit/`, `Safari Harness/` | Harness Browser (its app and bridge) and the Safari extension app. |
| `scripts/`, `bench/`, `qa/` | Install and release scripts, native helpers, and checks. |

Start with [`browser guide`](docs/GUIDE.md). The
[reference](docs/REFERENCE.md) documents the tools, including
[tab ownership](docs/REFERENCE.md#tab-lifecycle-work-in-your-own-tab),
[handoff](docs/REFERENCE.md#handoff), and
[native input](docs/REFERENCE.md#real_input). The [site guides](docs/sites/)
describe individual sites.

Handoff alerts can include a private screen-sharing link. Put the viewer's
HTTPS URL, as a JSON string, in
`~/.local/share/browser-harness/screen-viewer.json`. The caller reads it for
each alert; no daemon restart is needed to change the URL. Use a tailnet-only
viewer with its own authentication. The link does not approve a prompt or
carry a password.

## Harness Browser

Harness Browser (`webkit/host`) is a small app of Safari's engine: each tab
is a WKWebView in a window placed where no display reaches, which WebKit
is told is shown and in front, so pages draw, run their timers and have
keyboard focus off screen. It never comes in front, has no Dock icon and
opens no port: `webkit/bridge.ts` starts it as its child and talks to it
over its stdin and stdout, and runs `background.js` and the content
scripts unchanged against it, the content scripts in a world of their own
as Safari runs them. Real clicks and keys go into the tab itself, as
AppKit events WebKit takes as a person's, with nothing coming in front.
A handoff alone shows a tab on the user's main display, in front, and
puts it away when he is done; his close button puts it away too.

It keeps its own cookies and site data, and starts with the user's: a
call from a terminal or agent, which may read Safari's files, first hands
it the Safari cookies that changed since the last call
(`daemon/safari-cookies.ts`). Each release carries its build of the app;
`browser daemon install` starts its bridge with its daemon, and
`scripts/dev-install.sh` builds both. It replaces Ladybird Harness, whose
windows showed on the user's screens: a deploy removes Ladybird Harness's
jobs and quits it.

`browser mode` prints the default browser. `browser mode safari` or
`browser mode webkit` saves it in
`~/.local/share/browser-harness/browser.json` (`{"mode": "safari"}`) for
every agent on the Mac; no daemon restarts and no agent's tabs move. A
deploy keeps the saved choice, except the one that first installs Harness
Browser, which makes it the default before any daemon restarts; running
MCP servers take it with the release's tools they load then. An agent that
needs the other browser for one step passes `--browser` and never changes
the default.

## Ports

| Port  | What |
|-------|------|
| 37333 | Safari's daemon, WebSocket: `/` extension socket, `/devtools/browser`, `/devtools/page/<tabId>` CDP shim |
| 37334 | Safari's daemon, HTTP: `POST /rpc {tool,args,task?}`, `GET /health`, `GET /calls`, `POST /turn-end/prepare {owner,task?}`, `POST /turn-end {owner,task?,prepared}`, `POST /shutdown` |
| 37335 | Harness Browser's daemon, WebSocket, as 37333; its bridge dials it |
| 37336 | Harness Browser's daemon, HTTP, as 37334 |

Local clients use `127.0.0.1` or `localhost`, without a page's `Origin` or
cross-site fetch metadata. Task pages use their own origin under the same
loopback check. Safari and Harness Browser prove their installation identity before
the daemon sends browser work. Deploy the app and daemon together with
`scripts/dev-install.sh`. If their versions do not match, `browser doctor`
reports that the bridge needs to be redeployed. The bridge's extension
origin remains required for `/passwords`.

`GET /calls` sums the last 24 hours of the call log,
`~/Library/Logs/browser-harness/calls-37334.jsonl`, and `browser status`
prints that sum. The log has a line for each call the daemon answered:
when, the tool, how long it took, `ok` or the failure's code, the reply's
bytes, whether a read was cut, its page's host, and the agent, its lead's
session, and its process. It has a line for each drop of the extension's
link: why, its close code, and how many requests it failed. It keeps 7
days and holds no arguments, page text, or full addresses.
Map calls also log counts of read, non-content, failed, and unfinished pages.

`turn-end/prepare` drains the requested task's active calls and returns exact
owned tab IDs with a call-generation token; it never closes a page.
`turn-end` releases that preparation. New work in the same task invalidates
it; unrelated helpers do not. A request without a preparation is rejected.
A release the browser does not answer fails with 503 and `{ok: false, error}`;
its pages close at the first sweep the browser answers: the minute's sweep, or
the one as the extension connects again. A stopping daemon answers both
routes 503 with `{ok: false, restarting: true}`, and the omp extension
asks again once the next daemon answers.
omp tags browser calls with the session and agent identity (a helper's
with its lead's session too), including calls through the CLI and shared
REPLs. The main task and its direct helpers use tabs in one project window.
Each helper's final `agent_end` releases only its pages. The main session's
final `agent_end` releases its own pages and those no task names, 15 s
later, unless the session starts again first (the user's message
interrupting a reply ends it and starts the next run a second later); it
never reaches a helper's pages, which may still be in use. A release that
names no task reaches only the pages no task names. Process exit releases
all of them. The shared window stays while another helper still has pages;
an empty window closes.
Different projects get different windows, even when they use the same group
name. Clicked pages, filled fields, site-global tabs and an agent page in
front are included. Pages explicitly kept for the user, pending handoffs
and personal tabs stay protected. Cleanup waits for a task's in-flight calls
and shared reads using its pages, not for unrelated sibling work. Existing
omp processes retain their loaded extension; new sessions load this
task-aware completion hook. Background handoff polling does not keep a
finished call alive. After the browser restarts, a restored tab is reattached
only when its helper can be identified; identical addresses from different
helpers stay open and unclaimed rather than crossing ownership.

Idle cleanup is strict: unused pages close after 2 minutes, and each agent
session keeps at most 4 tabs open, a fifth closing its least recently used,
with the existing form, front-page, kept-page and handoff protections.
Those form and front-page protections do not keep disposable agent tabs
open after completion or owner exit.

Safari opens a link from another app (a terminal, Slack) in the window it
had in front last, which can be an agent window on the Agents display. A
tab at a web or file address that appears in an agent window with no
agent call or agent page behind it is the user's. A second after it opens,
or as soon as it shows its address if that comes later (up to 15 seconds),
it moves to the window he used last, and if it was showing, it shows
there. Safari's blank tab and Start Page are no one's and stay.
An agent's tab never leaves its window. When an agent's window is done and
holds only his tabs, the window moves to the display of his front browser
window, and goes back to the Agents display when the agent uses it again.
A window of no agent's on the Agents display moves the same way, at the
first check after it has been there 10 seconds; the checks run once a
minute while agent windows are open.

For five minutes after a recoverable tab closes, its safe address is
available through Recently closed on `/agents` or the original agent tab
id. Then the recovery metadata expires, even with no harness window open.
Recovery loads a fresh page with the browser's normal site session. It does
not save form contents or exact in-page state, or promise to restore a
draft. Website cookies, logins and session credentials are untouched.

`/agents#windows` lists every durably registered window that remains,
including windows holding pages left for the user after a task ends.
Close window confirms before closing that window's tabs, including kept
pages. A copied or unknown window page grants no close authority.
Restarts restore proven ownership and already-admitted completion, so finished
pages still close if the browser was disconnected when the task ended. New work
clears that owner's pending completion before using its pages.
background window housekeeping does not restart a finished task or reset its cleanup timer.

When a task has positively ended, its disposable tabs and status page close
automatically. A living process without a restored task record remains unknown;
its forms and front pages keep idle-cleanup protection. Its empty task window
closes without waiting for idle cleanup. Kept pages, handoffs and personal tabs
remain protected. After a restart, status pages whose window record is
missing close without claiming ownership of any other tabs in that window.
Copied or reopened status pages also close when they cannot be tracked.
Their addresses never grant permission to close other tabs in the window.
These are task-owned tabs, including unkept `browser open` tabs; use
`--keep` for a page that should outlive its task. Status-page closes use
the same bounded retry limits as other agent-window cleanup.

Override with `BROWSER_HARNESS_WS` / `BROWSER_HARNESS_HTTP_PORT` (daemon),
`BROWSER_HARNESS_HTTP` (CLI/MCP). The extension reads `daemonPort` from
`chrome.storage.local` if you need to move it.

## Setup

Safari mode needs these steps; Ladybird mode is set up under Ladybird.

1. In the checked-in Xcode project (`Safari Harness/`, generated by
   `xcrun safari-web-extension-converter`), set the development team to
   your own, and keep the bundle ids as they are, since the converter's
   default casing breaks embedding. The app is signed by the account in
   Xcode's settings, or by an App Store Connect API key (App Manager) when
   `~/.appstoreconnect/safari-harness-signing` holds its key id and the
   team's issuer id on one line, with the key at
   `~/.appstoreconnect/private_keys/AuthKey_<id>.p8`. A Mac whose
   `xcode-select` still points at the Command Line Tools builds with
   `/Applications/Xcode.app`, and the installer runs Xcode's first launch
   itself (`xcodebuild -runFirstLaunch` needs no admin password).
2. Run `scripts/dev-install.sh`. It deploys HEAD (see Deploys): it builds
   the Swift helpers and the app, installs the app over `/Applications`,
   and starts the daemon as a launchd agent that stays on (`browser serve`
   runs one in the foreground instead). Safari loads every registered copy
   of the app, and each opens the extension socket; the daemon keeps the
   one that connected first, which may be a stale build. The script leaves
   only the one in `/Applications` registered. Xcode builds the app in
   `~/Library/Caches/browser-harness/DerivedData`, one folder every build
   reuses.
3. Launch "Safari Harness.app" once, then in Safari:
   Settings ▸ Extensions ▸ enable **Safari Harness**.
   That GUI toggle is the only manual step; no Develop-menu or
   "Allow remote automation" toggle is needed for this path (that one is
   for Apple's own `safaridriver --mcp`; see "Two lanes" in
   docs/REFERENCE.md).
4. Run `browser doctor`. It checks every part, the extension connection
   and Accessibility and Full Disk Access for your terminal included, and
   prints the fix for each that fails.

## Deploys

The harness in use runs from a release, never from this checkout.
`scripts/dev-install.sh [COMMIT]` (default HEAD) copies the commit, not the
working tree, into `~/.local/share/browser-harness/releases/<sha>` with its
built helpers, and switches `~/.local/share/browser-harness/current` to it
in one step. The daemon's launchd job, `~/.bun/bin/browser`, omp's browser
MCP server (`mcpServers.browser.args` in `~/.omp/agent/mcp.json`), and its
extension (`~/.omp/agent/extensions/browser-harness`, linked by the deploy)
all run from `current`, so an edit in the checkout reaches no one until it
is committed and deployed.

An installation from before Browser Harness had a daemon for each browser
must upgrade through release `9c42a38` first. Run `scripts/dev-install.sh`
from a separate checkout of `9c42a38`, not from this checkout. That release
moves old data and launch jobs. Newer installs and first-time installs do
not need this step. The installer refuses the old layout without moving data.

A deploy restarts only what changed. When the daemon's code differs from
the running daemon's (`code` in `browser status --json`), the daemon stops
taking calls, finishes the ones in flight, and exits; launchd starts the
new one, and calls made meanwhile wait for it; one that finds no daemon
says a deploy restarts it and when to try again
(`~/.local/share/browser-harness/deploying`). If the new one does not
come up, checkpoint compatibility gates the fallback below. When the
extension or the app changed, the app is installed over `/Applications`
and Safari reloads the
extension, which gives every tab a new id; the extension maps the ids
agents hold to the new ones and tells the daemon, so each agent keeps its
tabs. An agent session keeps its MCP server's code, and omp's extension,
until it restarts. A named REPL session keeps the release that started it,
so after a deploy its next call is refused until it ends
(`browser repl --close <name>`); its bindings and tabs stay until then.

Normal deployments must contain both the selected release and the running
release in their Git history. Unknown or unrelated history is refused
before a release is built or selected, with the files that differ. When a
release in use has the same files under unrelated history,
`scripts/dev-install.sh --same-tree [COMMIT]` deploys it. Use the current
installer; an old script without this check cannot enforce it.

`scripts/dev-install.sh --rollback` selects the previous release only when
its reader supports the current writer's checkpoint and browser-memory
formats. Version-2 checkpoints preserve dirty, held, foreign and resume
metadata. Browser-memory format 2 distinguishes research from personal
browsing. Older readers cannot preserve those boundaries, so an incompatible
downgrade is refused before changing the app, release link or daemon.
Do not invoke an older release's unguarded installer to bypass this boundary.

Before switching releases the installer snapshots the two existing
checkpoints for its HTTP port, byte-for-byte, in a private temporary backup.
On failed startup it stops the sole managed daemon before restoring or
switching anything. A compatible fallback retains the newest state. A
legacy fallback is allowed only if both checkpoints are unchanged since
the snapshot; it restores those exact bytes and permissions before starting
the old release. New files or changed metadata block fallback, retain the
backup and current state, and leave the current release selected. No
automatic downgrade or stale-state overwrite is attempted. The checkpoint
helper comes from an installed or selected release, never the working
copy. Recovery uses that same version to inspect and discard its backups.

`~/.local/share/browser-harness/deploys.log` records switches and verified
installs. If an install stops after switching, `deploy-transition.json`
beside the log names the actual previous release, the unfinished stage
and its backups. Retry the selected release or run `--rollback` to the
previous one. A verified install or rollback removes its recovery backups.
A commit not on origin/master adds an `unmerged <branch>` warning;
`browser status` reports how far ahead it is. The five latest releases
stay, along with any used in the past week.

## Use

`browser guide` is the short card of rules: tabs, sign-in, bot checks, and
waiting. `browser guide <tool>` prints one tool's section of the reference,
`browser guide reference` lists its sections, and `--query words` prints
only the parts of a guide that hold the words. The omp skill `browser`
points agents at both.

```
browser open https://example.com --bg   # prints the new tab's id, say 7
browser snapshot --tab 7                # [ref]s for click/type
browser snapshot --query price --tab 7  # only the lines that mention "price"
browser click 2 --snapshot --tab 7      # click, then print the page it led to
browser click 2 --snapshot=Total --tab 7  # only the lines of that page with "Total"
browser select 5 "US 8" --tab 7         # dropdown option by label
browser upload ~/photo.jpg --tab 7      # the page's file input
browser back --tab 7
browser wait --text "Welcome" --tab 7   # returns the moment it is on the page
browser extract --tab 7                 # the first 20,000 characters; a longer page's whole text goes to a file it names
browser extract --save --tab 7          # the whole text to a file; prints its path, size, and start
browser extract --expand --tab 7        # every comment behind its Load more; --scroll gathers a feed
browser extract --as table --tab 7      # tables and product lists as rows of JSON
browser extract --as images --tab 7     # full-size picture addresses, one a line
browser map https://a.example https://b.example   # up to 20 pages at once
browser eval "JSON.stringify(performance.timing)" --tab 7
browser net read --tab 7                # the page's requests since it loaded, with the start of each body
browser net read --body -1 --tab 7      # the latest request's whole body; or --body <part of its url>
browser shot --out page.png --tab 7     # protected pixels and an immutable evidence receipt
browser shot --full --tiles --tab 7     # readable overlapping pieces; original retained
browser download "Export CSV" --tab 7   # the file that button makes, into ~/Downloads
browser pdf --out page.pdf --tab 7      # the page as PDF; browser pdf read file.pdf (or a url, no tab)
browser fetch /api/me --tab 7           # a request with the page's cookies
browser read https://example.com/ --tab 7 --expect "Example Domain"  # readable page text; no target navigation
browser dialog accept --tab 7           # answer confirms with OK from now on
browser window 390 844 --tab 7          # a phone-width window for your tab
browser close 7                         # else it closes when omp's turn ends, or the program that opened it exits
browser keep 7                          # leave it open for the user: a form waiting on his answer
browser open https://example.com --keep  # the same, from the start
browser info --tab front                # the page the user has in front, when he asks
browser history-search invoice          # the browser's own history
browser call snapshot '{"tab":7,"diff":true}'  # any tool with its MCP arguments
browser passwords --do logins --tab 7   # the same, with each argument as a flag
browser click --help                    # a command's arguments and what they take
browser do "find the price of X on example.com"
browser session list                    # agent runs; resume, steer, queue, stop, delete
browser repl "const p = await openTab('https://example.com'); console.log((await snapshot(p)).tree)"
browser repl --session work "console.log((await gmail.search(0, 'from:bank', {limit: 5})).results)"
browser fill login --tab 7             # the login the vault keeps, never printed
browser --host studio tabs              # another Mac's browser, through ssh
browser host use studio                 # make it the default; `host use local` goes back
browser guide gusto                     # one site's note: sign-in, paths, what to confirm
browser learn cvs.com "Insurance card: Pharmacy > Insurance > Add card"   # a fact for later agents
browser guide repl                      # the REPL's API and recovery steps
browser imessage chats                  # recent conversations
browser imessage history "<chat>" --json # messages with attachment ids in files
browser imessage search --from "<contact>" --days 7 --json # find messages and their files
browser imessage files <id>... --out /absolute/folder --clipboard # save originals and copy file URLs
browser imessage code                   # wait for a sign-in code by text
browser imessage send "+1…" "hi"        # prints a draft and its draftId; --approve <draftId> sends it once
browser imessage send "+1…" --file ~/Pictures/a.jpg   # a photo; succeeds only once it uploaded
```

`browser agents` and the local `/agents` page include retained task history;
archived tasks cannot control a new process. Action pictures are opt-in
and use the same screenshot protection as CLI, MCP and REPL captures.
The user can choose Inspect only for a task: reads of its current pages
continue, while navigation, input, arbitrary scripts and session requests
refuse until the user allows actions again.
Automatic recovery cannot reopen a closed page or reload an unresponsive page
for an inspect-only task. Dropdown listing is refused too, because a custom
dropdown may need a click to reveal its choices.
A failed or uncertain action is not permission to retry it blindly.
After the user gives control back, take a fresh read of each task tab before
acting in it, including before a password change. If an input tool stops
without confirming a click or edit, stop the agent and make sure it has
stopped sending input before starting another task.

Get attachment ids from history/search messages' `files` array, then use
`imessage files`. Missing local files are fetched from iCloud through
Messages; this can open the conversation and mark it read. Copies keep
their original formats, and `--out` never overwrites an existing file.
`--clipboard` waits until every file is verified, then writes and reads back
their file URLs. Success does not mean every destination app accepts paste.

`browser do` defaults to local Ollama (`http://127.0.0.1:11434/v1`,
`gemma4:12b-mlx`); point it anywhere with `BROWSER_MODEL_BASE`,
`BROWSER_MODEL`, `BROWSER_MODEL_KEY`. Each run is a session kept in
`~/.local/share/browser-harness/sessions/`: `browser session steer <id>`
talks to it while it runs, `resume` goes on after it answers. Its agent can
search engram memory and read the site guides. From omp, use the MCP tools
instead.
### Browser inspection and native editing

Snapshots can return recoverable revisions with `--updates` and
`--since <revision>`. Protected screenshots can use `--ifChanged`: unchanged
pixels return the prior verified receipt, with its original time, not a new
image. Replaced or removed output files are republished instead of returning
an inconsistent image path.

Capture protection covers known passwords, card numbers, and sign-in codes
in titles, addresses, and page text, including values you typed. It also
hides codes in field labels. A capture stops if Safari shows another tab
during it, and its storage limit counts both saved copies. It cannot find
private text in every image; review pictures before sharing them.
See the [screenshot reference](docs/REFERENCE.md#shot).

Clicks refuse covered, hidden, disabled or uncertain
replacement targets, including readable containing frames. Viewport-fixed
controls remain clickable when body scrolling is locked; real containing-block
clips still apply, including scaled containers.
The role and name must still match the original read, including after healing
an old reference or waiting for a hidden control to appear. Account, invoice,
year and page numbers remain part of that identity. Only explicit count words
and whole cart/basket totals may change without another snapshot.

`real_input` supports atomic drag-and-drop and formatted paste with plain
text, HTML and TSV representations. Targets must be visible and uncovered.
Paste restores the old clipboard only if the user has not copied something
else. If an existing clipboard representation cannot be preserved, it sends no
paste and leaves the clipboard unchanged. It refuses password, code, card and
previously marked secret fields, and reports delivery, not editor acceptance.
Safari's [post-drag pointer-event defect](https://bugs.webkit.org/show_bug.cgi?id=202287)
can omit the next `pointerdown` after an HTML drag-and-drop. Native input
does not send an extra click or invent a successful page result to hide it.


Routines support durable pause/resume, cross-process overlap prevention and
`--session <id>` continuation of saved browser work. They never silently
replace missing or changed saved work with a fresh conversation. Pausing blocks
future runs while admitted work finishes. Resuming refuses until that work ends.


### browser repl

A Playwright-style JavaScript session over the same tools: `openTab`,
`snapshot`, locators, downloads, `page.pdf()`, cookie-bearing `fetch`, plus
site globals that read signed-in sites through their own APIs (`slack`,
`gmail`, `googleAccounts`, `notion`, `googleDocs`, `googleSheets`,
`googleSearch`, `youtube`, `x`/`twitter`, `linkedin`, `imessage`). Each
session runs in its own process behind a user-only unix socket and ends
after 30 minutes unused. Without `--session`, a call runs in its agent's own
session, which also ends when that agent exits, so what one call binds the
next reads; a named session (`--session`) is reachable from any terminal or
agent. The MCP server exposes it as the `repl` tool. `docs/REPL.md` is the
reference.
Site reads explicitly marked safe to repeat can replace an unresponsive owned
tab at its saved address, including a tab just recovered after closure.
Unresponsive writes and a second unresponsive read are not retried.
Secret-shaped values (API keys, JWTs, private keys, values after names such
as `API_KEY=` or `password:`) are cut to `[REDACTED:kind]`, with a count, in
what a model gets: its own tool answers (cookies excepted), REPL output and
errors, and long answers saved to `~/.local/share/browser-harness/saved/`. A
REPL script's own calls see pages as they are.


### Another Mac

`--host <ssh-host>` (or `browser host use`) forwards a local port over ssh
to that Mac's daemon, so the daemon still listens on 127.0.0.1 only. Tools
that need Full Disk Access run on that Mac through its own CLI over ssh.

The app and native helpers require macOS 26 or later.

For a remotely driven Mac, create
`~/.local/share/browser-harness/hidden-windows` to require the virtual
`Agents` display before any new agent window opens. The browser receives the
hidden-display position at creation. If the display is unavailable, a new
window is refused instead of opening on a physical screen.
Named leases still keep the job's tabs across separate commands.
Explicit `activate`, `handoff` and `real_input` still show a page when the
user needs to act.

Global mouse clicks, moves and drags refuse coordinates on `Agents` before
posting input. Background control actions and keyboard input do not use
that pointer path.

### Routines

```
browser routine add morning-inbox --at 08:00 "List today's unread Gmail senders and subjects."
browser routine list
browser routine run morning-inbox
browser routine remove morning-inbox
browser routine add stock --every 30 --watch https://example.com/item --selector ".stock"
browser routine add sell --on 2026-10-07 --at 06:36 --script sale.js
browser routine run sell --dry
```

A routine is a prompt file in `~/.local/share/browser-harness/routines/` plus a
launchd agent `at.aktan.browser-harness.routine.<name>` that runs
`omp -p --auto-approve` with it. A watch (`--watch <url>` with `--selector`,
`--text`, or `--eval`) runs no model: each run reads one value off
the page, keeps it in a series of its last 100 readings (`routine history`),
and alerts the user's phone when it changes; with `--kind price`, only when
the price falls below every price in the series, and with `--kind
availability`, only when something opens after none. A script (`--script
<file.js>`) runs no model either: each run is one `browser repl` call, and
what it prints goes to the user's phone; `run --dry` gives it `DRY = true`
and sends nothing. `--on YYYY-MM-DD` runs any routine once, on that day.
Output goes to `~/Library/Logs/browser-harness/routines/`.

### Opt-in browser memory

`http://127.0.0.1:37334/memory` provides separate opt-in controls for personal
browsing and agent research, plus search, source links, corrected summaries,
notes, retention and deletion. Both permissions start off.

Personal capture requires exact selected hosts and only observes the
foreground non-private user page. Agent tabs and filled editors are excluded.
This does not record the desktop or unsent drafts.

With research saving enabled, an agent selects useful public sources through
`save_source`, using short-lived receipts from actual safe page reads.
Receipts survive tab closure and retain the original text, URL, read time
and partial-read status. Arbitrary agent-supplied source text is not accepted.
Research reads use an HTTPS URL without a query string, and a save is refused
unless the text matches anonymous public HTML. Signed links and
query-dependent pages are skipped rather than replaying an access grant.
Receipts are short-lived bearer capabilities;
local process ids limit cleanup and accidental sharing, not authorization.
Private/project research is refused without trusted permission context.
Research is labelled separately from personal browsing and cannot overwrite
it simply because both use the same URL. Each saved source records the omp
session and agent that saved it; `browser memory search --session ID` lists
the sources saved in one session or by its helpers.

Page text and search stay local. Optional AI summaries send selected text
to OMP; relevant saved text can also accompany AI tasks. Every observation
keeps its source and visit time and is never treated as a confirmed action.
Engram federates browser recall read-only without copying it into records.

`browser memory search "oxygen spectrometer"` searches saved text;
`browser guide memory` explains configuration, provider consent and deletion.
Pausing keeps saved pages. Removing a personal browsing site erases its
personal observations; excluding a site erases both kinds. Expiry or confirmed
forget removes local text, summaries and notes. Forget invalidates unfinished
saves and summaries. Prior chats, provider copies and OS backups are outside
that local deletion boundary.

### Private website tools

```
browser playbooks run --name NAME --vars '{"query":"newer_than:2d"}' --json
```

The named run reads the current page and returns checked text or rows without
calling a model. Input-driven rows currently need one public parameter, an
exact observed URL-fragment marker for that input, and rows that differ from
the page before the search. An unchanged result refuses verification, even
when two searches legitimately return identical rows. Other search patterns
are not published as verified structured tools yet. An empty field in an
otherwise meaningful row remains an empty string.

To teach a tool, opt in on an agent-owned background tab,
perform the authorized actions, and save with a live end check. `bindings`
maps a public parameter to the observed control name when they differ.

```
browser playbooks learn --tab N --goal "Search mail" --params '["query"]' \
  --bindings '{"query":"q"}' --before '{"selector":"input[name=q]"}' \
  --output '{"rows":".ae4.UI.aZ6 tr.zA","fields":{"subject":"span.bog","date":"td.xW span[title]"}}'
# Type the example and click the observed search control.
browser playbooks save --tab N --selector '.ae4.UI.aZ6 tr.zA' \
  --output '{"rows":".ae4.UI.aZ6 tr.zA","fields":{"subject":"span.bog","date":"td.xW span[title]"}}' \
  --applied '{"param":"query","in":"hash","prefix":"search/"}' \
  --example '{"query":"newer_than:1d"}'
browser playbooks list
```

For an explicit change, pass `from` to
`playbooks learn`. A fresh passing example creates a new revision and keeps
older names available. It must retain the public inputs and existing start
and result checks of both the selected older version and the current
default. `playbooks restore --name PRIOR --vars ...` checks a prior revision
for that call only; it does not change the current default.

The reusable recording holds no input values, page text, URL query or
fragment. The private learning session keeps a salted digest of the starting
rows, not their text. Replay checks the live controls, the input
marker and the changed result rows again. A changed page, bot check, missing
input marker, secret or owner-approval boundary stops without an automatic
repair or blind retry. Only a named run skips model selection; goal-based
matching still asks Jev to choose or abstain.


### MCP

Add to an MCP client config. `timeout` (milliseconds, where the client reads
one) lets a long call finish: `repl` runs for up to 120 s, and omp otherwise
ends every call at 30 s. `scripts/dev-install.sh` raises omp's browser entry
in `~/.omp/agent/mcp.json` to 130000 when it is missing or lower.

the tool list keeps the repl help short. full examples stay in
`browser guide repl` and the site guides.

```json
{ "mcpServers": { "browser": { "command": "bun", "args": ["/path/to/browser-harness/daemon/mcp.ts"], "timeout": 130000 } } }
```

### CDP clients

Attach to `ws://127.0.0.1:37333/devtools/browser` (or a page id like
`/devtools/page/101`). A command acts on the tab its page socket or attached
session names; a browser-level command with neither is an error, never a
read of the tab the user has in front. Implemented: `Target.*`, `Page.navigate/reload/
captureScreenshot/getFrameTree/getNavigationHistory`, `Runtime.evaluate/
`Network.enable` + `Log.enable` (polled from the content-script capture, so
requests are those the page actually made after enabling; no request bodies,
no interception). Common setup calls (`DOM/CSS/Debugger/Profiler/
Performance.enable`, `Emulation.setDeviceMetricsOverride`, …) get empty
acks so clients can attach; the methods behind them, and anything else
unlisted, answer `-32000 not supported` — never a fake result.

## Known Safari limits (vs Chrome/Aside)

- no `chrome.debugger`: no CPU profiling, no request interception/blocking,
  no `postData`
- no `downloads` API: files are caught in the page (links, page-built
  files) and fetched with its cookies; a server-only download goes to
  ~/Downloads through Safari itself, where `browser repl` watches for it
- no `bookmarks`, `topSites`, or `tabGroups` APIs in Safari web extensions,
  so there are no tools for them
- screenshots use `tabs.captureVisibleTab`, so a background tab comes to the
  front of its window for the capture
- content scripts don't pierce closed shadow DOM
- the extension socket is single-client: one daemon owns Safari; CDP clients
  share it through the shim
- the background is a non-persistent MV3 page, not a service worker: as a
  service worker Safari starts it but it never opens its socket, and its
  console cannot be inspected. The page held its socket through a full test
  session; if Safari unloads it, the `alarms` keepalive reconnects it
- Messages and browsing history need Full Disk Access, and real input
  needs Accessibility; the launchd daemon has neither, so those tools run in
  the calling process (terminal or MCP server)
- a print sheet a page's frame raises stays on its window once the tab
  closes, and Safari then draws that window above every app's; only
  Accessibility cancels it, so the agent's terminal does (sheets.ts)

## Tests

keep tests for observable behavior, data integrity, privacy, public contracts and measured resource limits. remove tests that only pin wording, code layout, private bookkeeping or an answer supplied by the test itself. a meaningful failing test stays.

`scripts/fake-extension.ts` exercises the CLI, CDP shim, MCP, and agent loop
without a browser. Run a scratch daemon with a temporary `HOME` under
`/private/var/tmp`, separate `BROWSER_HARNESS_WS` and `BROWSER_HARNESS_HTTP_PORT`
values outside the installed ports, and a unique `BROWSER_HARNESS_FIXTURE_TOKEN`.
Pass the same WebSocket port and fixture token to `bun scripts/fake-extension.ts`. The fixture cannot join
an ordinary daemon. Run each `.test.ts` file in a fresh Bun process, for example
`bun test daemon/lifecycle.test.ts`, to isolate process-global browser mocks
and session state. The suites cover sign-in code detection, vault fills
and changes against a synthetic vault, tab ownership and cleanup, and the actual MCP
tool-list byte ceiling. Native conditional cases are unverified when skipped.

To check hidden windows after installation, build the observer in your
checkout with `xcrun swiftc -O scripts/window-watch.swift -o scripts/window-watch`,
then run `bun run check:hidden`. The observer checks that new Safari windows
stay off physical displays, existing windows do not move, and the test
leaves no windows behind.

The native transport fixture runs its stand-in with Node, so it exercises
Bun's child-process pipes without using Bun's readline implementation at
both ends. The production helper remains Swift.

`bun run check` runs live checks in real Safari, mostly against disposable local
pages. Its sign-in form check uses a public HTTPS frame, because insecure pages
must not accept saved logins. It closes its tabs after a complete run and its
local servers when the process exits. The opt-in `--restart`,
`--before-install`, and `--after-install` checks exercise service restarts
or reloads.

`bun run check:research` exercises the research features against real Safari
with local synthetic pages and fictional secrets. It verifies protected pixels
with on-device OCR, immutable receipts after output reuse, lossless overlapping
pieces, a fresh view after takeover and access-wall classification. It
closes its own tabs and server and prints the retained proof files.

`bun scripts/check-native-interactions.ts` uses only its own local fixture
page. It exercises real Safari click occlusion, snapshot recovery,
conditional protected captures and native drag/paste. It restores the prior
front tab, closes owned pages and removes its temporary capture bundles. CLI
delivery does not prove editor acceptance; the native smoke reads the actual
editor after delivery.

the bounded local attack scenarios use disposable homes and synthetic data:
`bun qa/attacks/identity.ts` and `bun qa/attacks/limits.ts`.

`bun test` also runs content.js in Safari's WebKit without Safari:
`bench/*.test.ts` build `scripts/bench.swift` into `.build/` (rebuilt only
when it changes), open each page in `bench/fixtures` in a web view no window
shows, with dialogs.js in the page's world and start.js in its own, put
content.js in each frame start.js reports in from, as background.js does in
a tab agents work in (an `untouched` row leaves it out until an `adopt`
step), and send the requests background.js sends. A row is one behavior: a
page, the requests, and the answers they must get (`bench/bench.ts` has the
fields), so a new behavior takes one page and one row. To try a page by hand,
build with `xcrun swiftc -O scripts/bench.swift -o scripts/bench`, then run
`scripts/bench extension`. It takes the same requests one JSON line at a
time. On a Mac without Apple's command line tools, the tests explain why
they are skipped. The bench cannot show Safari's own messaging, frame
stitching, background timers and painting, or real focus.
