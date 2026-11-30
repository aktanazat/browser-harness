---
name: Poshmark
hosts: poshmark.com
---
# Poshmark

Public listings. Notes from hunts on 10-16 and 10-23.

## Search
- `poshmark.com/search?query=<query>&department=Men&type=listings&sort_by=added_desc` lists the newest first; `&max_id=2` is the second page.
- The results are in the page's `window.__INITIAL_STATE__`. Read them with the `search` reader below, not the page text. For a part it does not return, `eval` with `page: true`: `window.__INITIAL_STATE__.$_search.gridData` holds `data` (the listings), `more`, and `total_listing_count` (11-29). The whole `gridData` is about 1 MB, so return only the part you need.
- A script calling the site's own posts API failed with "The string did not match the expected pattern." (10-16), Safari's error for a request or parse that went wrong; the page state above worked.

## Listings
- A listing is `poshmark.com/listing/<title>-<id>`; `/listing/<id>` alone redirects there. Many of them: one `map` call, not a goto loop.
- Full-size images: the `url_large` picture, `l_` in the file name (1000x1333 on 10-23); `m_` is 550 wide.

## Readers
Shipped with the harness; they read `__INITIAL_STATE__`, so they run in the page's world by themselves. A plain `extract` or `map` of such a page answers with its reader's data (`as: "text"` reads the words); `eval {tab, reader}` runs one by name.
- `search` on a search page: `total`, `more`, and `rows` (id, url, title, brand, price, original price, size, status, seller, listed, large image).
- `listing` on a /listing/ page: title, brand, price, original price, size, status, description, seller, listed, likes, and large images.
