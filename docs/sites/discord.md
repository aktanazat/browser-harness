---
name: Discord
hosts: discord.com, ptb.discord.com, canary.discord.com
---
# Discord

Discord is a heavy React + Gateway websocket SPA. Cold opens often show the `"Did you know"` loading splash for 5–12 seconds before the channel messages hydrate.

## Reading channels
- `extract(as="chat")` recognizes `[data-list-id="chat-messages"]` message nodes (author, timestamp, body, and date dividers).
- `extract(selector="main")` reads the channel header together with the visible message list.
- When waiting for a freshly opened channel, pass `wait(selector="[data-list-id='chat-messages']", ms=20000)` instead of a short text wait.
- `map` automatically serializes `discord.com` URLs on a single tab and retries once after a quiet settle if the initial extract sees the loading splash.

## Server rules & onboarding modals
- Server rules modals keep Submit disabled until the terms container is scrolled to the bottom and the agreement checkbox is checked.
- If clicking the agreement checkbox reports that its `checked` / `aria-checked` state stayed `unchecked`, scroll the enclosing terms container to the bottom first or click the checkbox's inner input/label.
