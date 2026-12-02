# Browser Harness Field Feedback & QoL Log (2026-12-01)

Captured from **227 live `browser` MCP calls** in a full-day production sweep spanning GitHub, Discord, Notion, X, Reddit, HuggingFace, ChromForum, cloud billing consoles (Meta, Baseten, Mistral, Modal), iMessage/Contacts, Apple Passwords, and multi-source `web_research`.
Baseline deployed daemon during session: `releases/e850b32` (now at `origin/master` `ddde241` with PR #370 merged).
All examples below are scrubbed of secrets, tokens, credentials, and personal URLs.

---

## P0 Bugs (Cost, Data Loss & Reliability)

### 1. `web_search(answer=true)` still invokes Claude Haiku on zero search results
- **Observed symptom:** When both Google and Bing returned 0 readable results for a compound Reddit site query (`Google returned no readable results. Bing returned no readable results.`), the daemon still sent an empty context to Claude Haiku, returning:
  `"No sources were included with your message, so I can't answer this from the numbered sources you intended."`
- **Impact:** Wastes API cost (`$0.0001+`) and adds 2-4 s of latency for a guaranteed non-answer.
- **Recommended fix & test:**
  - Short-circuit before calling the summarizer model whenever extracted/returned search results are empty (`results.length === 0`).
  - Return a clear zero-cost message plus a query-simplification hint (e.g., drop extra quoted phrases or `OR` clauses).
  - Add a unit test ensuring `answer: true` does not call the LLM summarizer when Google and Bing both return zero results.

### 2. `map` per-page share truncation drops the rest of truncated pages without saving to `saved/`
- **Observed symptom:** Running `map` across 4 HuggingFace pages (`maxBytes: 25000`) split the 30,000-char budget to `~7,241` characters per page:
  - Pages of `26,547` chars and `100,063` chars crossed the disk-save threshold and were written to `saved/...txt`.
  - Pages of `17,147` chars (`thinkingmachines/Inkling-2-Small`) and `14,043` chars (`thinkingmachines/Inkling-2-Mini`) were cut at `7,241` characters (`...cut at 7241 of 17147 characters`) with **no saved file path printed**, discarding the bottom half (`>50%`) of both pages and forcing re-fetches if needed later.
- **Impact:** Silent data loss on medium-sized pages whenever `map` runs across 3+ URLs and hits the per-page share cap.
- **Recommended fix & test:**
  - Whenever ANY page inside `map` is truncated (either by `maxBytes` or by the `30000 / N` share cap), persist its full extracted text to `saved/` and emit `saved in <path>` in `map`'s header summary for that URL.
  - Regression test: `map` 4 pages of 10k-20k chars each and assert all 4 have saved file paths when truncated below their full length.

### 3. `map(concurrency=4)` evicts active `open`ed tabs and can leave dangling tabs open
- **Observed symptoms:**
  1. An agent explicitly opened a Discord tab (`tab 5263`), then ran `map` across 4 HuggingFace URLs (`concurrency: 4`). Immediately afterward, `wait` and `goto` on tab `5263` reported:
     `note: tab 5263 had closed past its agent's limit of open tabs ... tab 5263 is now tab 5276, loaded fresh` (and later `5276 -> 5299`).
     Resetting an SPA tab from scratch destroys hydrated websocket/state on heavy SPAs like Discord.
  2. After `map` ran across 4 `x.com` URLs (`https://x.com/whitecircle` and 3 `x.com/search` pages), `tabs` later showed an orphaned `tab 5190` at `https://x.com/home` still open and `active: true` inside the agent window (`windowId: 604`) that had to be manually `close`d.
- **Impact:** Breaks ongoing multi-step `open` -> `wait` -> `extract` flows via silent eviction and leaves leaked background tabs behind.
- **Recommended fix & test:**
  - Protect explicitly `open`ed, not-yet-closed task tabs from eviction by `map` (either reserve those slots and cap `map`'s effective concurrency to remaining headroom, or run `map` in a dedicated ephemeral slot budget that never closes explicit `open` tabs).
  - Track every tab ID created by `map` (including tabs that redirect to a different URL like `x.com/home`) and guarantee closure in a `finally` block on completion/error/timeout.
  - Regression test: open tab A explicitly -> run `map` with 4 URLs -> assert tab A stays open on the same underlying tab ID without reload AND `tabs` shows zero leftover `map` tabs afterward.

### 4. `web_search` complex boolean / multi-operator queries degrade silently to off-topic Bing results + wasted Haiku reads
- **Observed symptom:** Searching `("CuspAI" OR "FutureHouse" OR "Emerald Cloud Lab" OR "BixBench" OR "ChemBench" OR "ScienceAgentBench") 2025 2026 funding OR benchmark OR autonomous lab` with `answer: true, read: 3` fell back to Bing, which returned 10 travel forum threads (`flyertalk.com` from 2001-2020 about `Expedia` and `Priceline`) -- **0% overlap** with the query terms -- yet still fetched the top 3 travel threads (`read: 3`) and spent Haiku synthesis (`$0.0013`) before concluding the sources did not answer the question.
- **Impact:** Wasted browser fetches, Haiku cost, and ~15 seconds of turn latency on completely unrelated SERP fallbacks.
- **Recommended fix & test:**
  - Prefer routing multi-`OR` / `site:` / parenthesized boolean queries to Google (or simplify long boolean queries into clean core keywords when falling back to Bing).
  - Before executing `read: n` page fetches and Haiku synthesis, compute a lightweight query-keyword overlap check on SERP titles/snippets/URLs: if top results share near-zero non-stopword terms from the query, skip `read: n` + Haiku and tell the caller why (suggesting a simpler query).

### 5. `extract` / `map` on pages with small auto-opened modals or cookie banners discards the page behind them
- **Observed symptoms:**
  - `map` on `https://gemma.ai/tuning/` returned only `"Search"` (`pageState` note: `this is the dialog "Search" open over the page; extract with selector "body" reads the page behind it`).
  - `map` on `https://www.kaggle.com/competitions/gemma-4-developer-agent` returned only a 3-line cookie banner (`"Kaggle uses cookies from Google..."` / `Learn more` / `OK, Got it.`), hiding the competition overview completely.
- **Impact:** Forces a follow-up single-tab `extract(selector="body")` call and breaks batch reading in `map`.
- **Recommended fix & test:**
  - In `extract` and `map` (when `selector` is not explicitly set), if the detected active `<dialog>` / `[role="dialog"]` contains trivial boilerplate (`text.length < 150` chars, or matches cookie/consent/search-box patterns), automatically extract the underlying main document content and append a short `note:` mentioning the small overlay instead of returning 1-2 lines.
  - Ensure `map` itself obeys the same underlying-body fallback so batch URL reads stay useful on cookie-gated documentation/competition pages.

---

## P1 Quality-of-Life Improvements (Reduce Round-Trips & Fragility)

### 6. `web_search(read=n)` and `web_research` should backfill past bot-checked URLs (+ PyPI JSON fast-path)
- **Observed symptom:** In multiple `web_search(..., read=2/3)` and `web_research` calls today, top ranks returned:
  `not read: could not read ... a bot check stands in for the page` (`researchgate.net`, `reuters.com`, `pypi.org`, `chemrxiv.org`, `sciencedirect.com`, `dotmed.com`), leaving fewer than `n` readable pages even when ranks 4-10 were readable (`github.com`, `arxiv.org`, `openmhp.com`, `pmc.ncbi.nlm.nih.gov`).
- **Recommended fix & test:**
  - Maintain a small candidate buffer past `n`: when a candidate in the top `n` is skipped for cached domain bot-check cooldown or returns an immediate bot/consent wall (`not_content`), automatically fetch the next ranked candidate up to a reasonable ceiling (`maxAttempts = n + 5`) so `read: n` delivers `n` readable pages whenever available.
  - Add a plain unauthenticated JSON/API fast-path for `pypi.org/project/<pkg>/...` via `https://pypi.org/pypi/<pkg>/json` (project metadata + description + latest version) in `web_fetch` / search reads so PyPI package lookups never hit the HTML bot check.

### 7. Heavy SPA support: Discord (`discord.com`), Notion (`notion.site`), and Meta Dev Portal (`dev.meta.ai`)
- **Observed symptoms:**
  - Calling `extract(as="chat")` on Discord returned `nothing on the page matches a chat log`, requiring manual `extract(selector="main")`.
  - Opening 4 `discord.com/channels/...` URLs simultaneously in `map(concurrency=4)` timed out on 3 of 4 tabs because Discord's React app + Gateway websocket hydration stalls under parallel cold opens. Opening a single `discord.com/channels/...` tab similarly saw `Did you know` loading splash for >8 seconds past `wait(selector="[data-list-id='chat-messages']")`.
  - Mapping 5 `whitecircle.notion.site` pages returned `not content (loading 3)` / `empty 2` until an explicit wait/DOM settle elapsed.
  - Calling `goto` on `dev.meta.ai/platform/models` inside a `run` chain hit a 25s timeout (`effect: "possibly_effected"`), yet a follow-up `extract` showed the page had already rendered fine.
- **Recommended fix & test:**
  - Teach `extract(as="chat")` to recognize Discord's `[data-list-id="chat-messages"]` message nodes (author, timestamp, body).
  - Cap per-host concurrency to `1` in `map` for heavy stateful SPAs (`discord.com`, `notion.site`, `mail.proton.me`), or wait briefly for Notion/Discord loading placeholders (`"Loading"`, `"Did you know"`) to clear before judging empty.
  - Add `docs/sites/discord.md` and `docs/sites/notion.md` (and make sure first-visit site notes point to reliable selectors and `goto` timeout expectations on slow React consoles).

### 8. Clearer state-check diagnostics when `click` targets custom checkboxes / switches / toggles
- **Observed symptom:** Clicking Discord's rules agreement checkbox/control in `tab 4561` reported `{"ok": true, "effect": {"changed": 2}}` followed by generic `next: "only 2 elements changed in place, with no request, new text, focus, or state change"`, without noting whether the target control's `checked` / `aria-checked` attribute stayed `false` or whether a scrollable terms container needed scrolling first (which caused Submit `[86]` to remain disabled).
- **Recommended fix:** When `click` (or `press` Space) lands on an element with `role="checkbox" | "switch" | "radio"` or `<input type=checkbox|radio>` and its `checked` / `aria-checked` state does not change, report explicitly: e.g., `"checkbox/switch state stayed unchecked/unchanged (try clicking its label/inner input, or scrolling the enclosing modal first)"`.

### 9. `imessage_history(chat="<Name>")` fallback via Contacts lookup
- **Observed symptom:** Calling `imessage_history(chat="Davis Rens", limit=15)` failed with `no chat matches "Davis Rens"`, requiring separate `contacts` / `imessage_chats` lookups when the underlying Messages thread only stores a phone number or Apple ID handle without a cached display name.
- **Recommended fix & test:** Before returning `no chat matches "<query>"`, check the Contacts store for `<query>` and retry chat lookup against the matched phone/email handles. Preserve exact behavior when Contacts also finds no match.

### 10. `passwords(do="code", site=..., username=...)` miss should list TOTP-enabled usernames on that site
- **Observed symptom:** Calling `passwords(do="code", site="github.com", username="<email>")` returned `the vault keeps no verification-code key for <email> on github.com`, even though the vault DID hold a working GitHub TOTP entry under `<handle>`. Checking `do="logins"` first was required to discover the mismatch.
- **Recommended fix & test:** When `do="code"` finds logins on `site` with TOTP keys under other usernames (just not the supplied `username`), include the non-secret matching `usernames` list in the error `message` / `next` hint (strictly usernames only, NEVER secrets/passwords/TOTP codes).

### 11. Surface `click(..., dismiss=true)` cleanly for toast overlays in `run` / MCP schema
- **Observed symptom:** On `app.baseten.co`, clicking `"Credits"` inside `run` failed cleanly with `stale_view: covered by link "Upcoming change to Model APIs overload responses"; its close control is [55] button "Dismiss"; click again with dismiss: true`. Note the error message was genuinely helpful! However, `click.json` did not clearly highlight `dismiss: true` in the main parameter summary (or allow `run` callers to pass/opt into dismissing overlapping toasts automatically).
- **Recommended fix:** Verify `dismiss` is documented concisely in `click.json` + skill guide, and evaluate whether `click(..., dismiss=true)` works reliably inside multi-step `run` calls when clicking by text/label rather than just ref.

---

## P2 Feature Ideas (High-Leverage Workflow Upgrades)

### 12. Batch pagination / expansion in `map` (`expand: true`, bounded `scroll`) + `as: "feed"` / `"thread"` for X & Reddit
- **Observed symptom:** Every X (`x.com`) search result and Reddit (`reddit.com`) thread returned via `map` warned:
  - X: `...incomplete: 2 controls such as "Show more"; extract with expand: true clicks them until none is left; x.getUserTweets("whitecircle") in repl reads the posts`
  - Reddit: `...incomplete: 2 controls such as "1 more reply" ... reddit.getThread(url, {limit}) in repl reads the post and its comments`
  Reading 4 X searches or 4 Reddit threads completely currently requires switching from 1 `map` call into custom multi-line `repl` scripts or 4 separate `open` -> `extract(expand=true)` -> `close` loops.
- **Recommended fix:**
  - Support optional `expand: true` (and bounded `scroll: true` / `maxScrolls`) directly in `map` so short "Show more" / "more replies" controls expand cleanly inside batch reads.
  - Consider first-class `as: "feed"` / `as: "thread"` support (leveraging existing `x.*` / `reddit.*` readers when available in runtime helpers) so `map` and `extract` return complete posts and nested replies out of the box.
