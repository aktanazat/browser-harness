---
name: Google Sheets
hosts: docs.google.com/spreadsheets
---
# Google Sheets

Spreadsheets are read through their export links, so the editor never opens and nothing changes in the sheet.

## In browser repl

The `googleSheets` global reads a spreadsheet through its export endpoints with the signed-in browser session; the grid is never opened in the editor.

- `getSpreadsheetInfo(idOrUrl, {account})`: `{id, title, sheets: [{name, gid}]}`.
- `readSheet(idOrUrl, {sheet | gid, range, account})`: one sheet's cells as rows of strings, the values as shown (formatted, not formulas); the first sheet unless `sheet` (its name) or `gid` says which; `range` like `"A1:C20"` narrows it. Trailing empty cells and rows are dropped.
- `readAllSheets(idOrUrl, {account})`: every sheet as `{name, gid, rows}`.

```js
const info = await googleSheets.getSpreadsheetInfo("https://docs.google.com/spreadsheets/d/<id>/edit#gid=0");
const rows = await googleSheets.readSheet(info.id, { sheet: info.sheets[0].name, range: "A1:F50" });
console.table(rows.slice(0, 10));
```

A link with `/u/<n>/` or an explicit `account` selects the signed-in
account. Pass an email address or a numeric account index. If Sheets cannot
confirm that account on the loaded file, the harness stops before reading
cells. Reading every sheet uses one data request per sheet.
A spreadsheet the account cannot open may return HTTP 404.
