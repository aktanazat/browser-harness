---
name: Google Docs
hosts: docs.google.com/document
---
# Google Docs

Documents are read through their export links, so the editor never opens and nothing changes in the document.

## In browser repl

The `googleDocs` global reads a document through its export endpoints with the signed-in browser session; nothing is opened in the editor.

- `parseUrl(url)`: `{id, kind, account?}` from a Docs, Sheets, Slides, Forms, or Drive link (`kind` is document, spreadsheet, presentation, form, or file; `account` is the `/u/<n>/` index when the link has one).
- `getDocumentText(idOrUrl, {account})`: the document as plain text.
- `getDocumentHTML(idOrUrl, {account})`: the document as HTML, with its styles and images.

```js
const { id } = googleDocs.parseUrl("https://docs.google.com/document/d/<docId>/edit");
const text = await googleDocs.getDocumentText(id);
console.log(text.split("\n").slice(0, 5));
```

A link with `/u/<n>/` or an explicit `account` selects the signed-in
account. Pass an email address or a numeric account index. If Docs cannot
confirm that account on the loaded file, the harness stops before exporting.
A document the account cannot open may return HTTP 404.
