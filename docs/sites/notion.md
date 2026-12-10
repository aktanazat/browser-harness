---
name: Notion
hosts: notion.so, www.notion.so, notion.site, notion.com, www.notion.com
---
# Notion

The web app lives at `app.notion.com`. Signed out, the global throws "not signed in to Notion in <browser>". Sign in there yourself with Google for the right account (below), then run it again.

## Signing in
- Google sign-in opens a popup with Google's account chooser; the popup closes itself after the user consents, and the tab signs in. In `browser repl`, catch it with `page.waitForEvent("popup")`.
- Pick the right Google account. The user's Notion workspace (SacHacks) belongs to his ucdavis.edu Google account. Picking his 99point.co account created a new, empty Notion account ("How do you want to use Notion?" at `app.notion.com/onboarding`, and `notion.listAccounts()` showed no spaces).
- Notion's email does not point to the right account: its mail sat in his gmail.com inbox. Check his notes (`mem-find "notion account"`) before choosing.
- Use `notion.getClient` with the intended account if it is already signed in. If it is not present, sign in to that account yourself (Google, above) beside the others. Do not sign him out.

## In browser repl
The `notion` global reads Notion through the browser's session, from one background tab of its own. Nothing in it writes.
- `notion.listAccounts()`: the accounts signed in, each with its user id, name, email, and spaces.
- `notion.getClient(userId?)`: a client for one account (user id or email; default: the first). Keep it in a `const` for later calls.
- `client.search(query, {limit, spaceId})`: `{results, hasMore}` for pages and databases in one space or across the account. Every match unless `limit` is set. `hasMore: true` means more matches were found past your `limit`; `null` means Notion filled the requested page without saying how many it has. Raise `limit`, or leave it out, to read the rest.
- `client.recent({since, limit, spaceId})`: pages edited after `since` (a date, an ISO time, or ms; default all time), newest first: `{pages, hasMore}`, every page unless `limit` is set. Each page has the fields of a search hit, `lastEditedTime` among them. `hasMore: true` means more pages were edited than `limit`: raise it or leave it out. Use it for "what changed since yesterday", not a loop of `search()` calls.
- `client.getPage(pageId)`: a page's title, properties (by name, for database rows; people by name), parent, and child block ids. A share link, a 32-character id, or a uuid all work as the id. On a database page it gives no title and no rows: `queryDatabase` gives its `name` and rows.
- `client.queryDatabase(databaseId, {limit})`: a database's rows: `{id, name, rows, hasMore}`. Each row is `{id, title, properties, createdTime, lastEditedTime, url}`, with `properties` by column name as text (status and select as the option, people by name, dates as `2026-01-31` or `start → end`). It reads every row, whatever the view's filter, unless `limit` is set; `hasMore: true` means more rows than that `limit`. The id is the database page's or an inline database block's; a row is a page, so `blockToMarkdown(row.id)` reads its body.
- `client.getBlock(blockId)`: one block: type, text, children.
- `client.blockToMarkdown(blockId, {maxBlocks})`: the page or block and everything under it as Markdown (headings, lists, to-dos, quotes, code, tables, links to child pages), stopping at `maxBlocks` only when given. An inline database shows as `(database: name, id)`, no rows; pass that id to `queryDatabase`.

```js
const n = await notion.getClient();
const { results: [hit] } = await n.search("roadmap");
console.log(await n.blockToMarkdown(hit.id));
const { pages, hasMore } = await n.recent({ since: new Date(Date.now() - 86_400_000) });
const { rows } = await n.queryDatabase("https://www.notion.so/Tasks-0123456789abcdef0123456789abcdef");
console.log(rows.filter((r) => r.properties.Status !== "Done"));
```

## Public `notion.site` pages
- Public `*.notion.site` pages hydrate client-side 3–6 seconds after navigation; parallel cold opens can read `"Loading"` or empty text.
- `map` automatically serializes `notion.site` / `notion.so` URLs on one tab and retries once after a short quiet settle when the initial read is loading or empty. For pages that stream blocks slowly, pass `wait: {"selector": ".notion-page-content"}` or `wait: {"quiet": true}`.
