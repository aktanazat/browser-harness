---
name: Google Search
hosts: www.google.com
---
# Google Search

No sign-in is needed. Google's "unusual traffic" check does not clear by waiting: solve it in the tab (`browser guide reference bot checks`); the reCAPTCHA box takes a `real_input` click. An `open`, `goto`, or `map` of Google after another agent met it still loads the page, with a `note` saying when the check showed.

## In browser repl
The `googleSearch` global loads the results page in the harness's own background tab for Google, which every agent's searches share, and reads the organic results off it, so Google sees the owner's normal browser session. It is a read; nothing is clicked or changed. Searches go out one at a time, at least three seconds apart, in turn with every map's Google searches. A query that lands on Google's "unusual traffic" page gets its checkbox ticked with a real click; a check still standing throws an error naming that page and its tab: solve it there with `real_input`. Nothing rests, so the next search tries Google again.

- `googleSearch.search(query, {limit, start})`: one page of organic results (`title`, `url`, `snippet`) plus `nextStart`, the `start` of the page after it when there is one; `start` is Google's page offset (0, 10, 20, ...), `limit` keeps fewer (default: the page's 10). Page on with `nextStart` until it is gone.

```js
const page = await googleSearch.search("safari web extension scripting api");
console.log(page.results.map((r) => `${r.title} — ${r.url}`).join("\n"));
const more = page.nextStart === undefined ? null : await googleSearch.search(page.query, { start: page.nextStart });
```
