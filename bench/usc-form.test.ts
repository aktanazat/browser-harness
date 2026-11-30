import { afterAll, expect } from "bun:test";
import { benchRows, type Step } from "./bench.ts";
import { USC_FORM, uscAssets } from "./fixtures/usc-form.ts";

const assets = await uscAssets();
const preview = "Fixture review ready";
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
  const url = new URL(request.url);
  const address = url.pathname + url.search;
  return assets(address, preview) ?? new Response(null, { status: 404 });
} });
afterAll(() => server.stop(true));
const page = new URL(USC_FORM, server.url).href;
const ready: Step = { op: "wait", args: [null, { text: "Save & Continue" }], answer: { value: { found: true } } };
const save: Step = { op: "click", args: ["Save & Continue"], answer: { value: { ok: true } } };
const allMissing = /radiogroup "Legal Sex" \{required empty\}[\s\S]*radiogroup "Do you have any materials under a former legal name\?" \{required empty\}[\s\S]*combobox "Date of Birth Month" \{required empty\}[\s\S]*combobox "Date of Birth Day" \{[^\n]+required empty\}[\s\S]*combobox "Date of Birth Year" \{[^\n]+required empty\}[\s\S]*combobox "Country \*" \{required empty\}[\s\S]*combobox "State\/Province \*" \{required empty\}/;
const invalid = String.raw`required empty, invalid "This question is required\."`;
const errors = new RegExp(String.raw`^(?![\s\S]*alert: This question is required)[\s\S]*radiogroup "Legal Sex" \{${invalid}\}[\s\S]*radiogroup "Do you have any materials under a former legal name\?" \{${invalid}\}[\s\S]*combobox "Date of Birth Month" \{${invalid}\}[\s\S]*combobox "Date of Birth Day" \{[^\n]+${invalid}\}[\s\S]*combobox "Date of Birth Year" \{[^\n]+${invalid}\}[\s\S]*combobox "Country \*" \{${invalid}\}[\s\S]*combobox "State/Province \*" \{${invalid}\}`);
const choose = (field: string, option: string): Step => ({ op: "select", args: [field, option], answer: { value: { ok: true, value: option } } });

benchRows("USC-like Material UI application", [
  { name: "names required radio groups and date parts, with each error on its question", page, steps: [
    ready,
    { op: "snapshot", args: [{ query: "required empty" }], answer: { value: { snapshot: expect.stringMatching(allMissing) } } },
    save,
    { pageEval: "document.activeElement.textContent", answer: { value: "Go to first error" } },
    { op: "snapshot", answer: { value: { snapshot: expect.stringMatching(errors) } } },
    { op: "snapshot", args: [{ root: ".MuiFormHelperText-root.Mui-error" }], answer: { value: { snapshot: "alert: This question is required." } } },
    choose("Date of Birth Month", "May"),
    { op: "snapshot", args: [{ query: "Date of Birth" }], answer: { value: { snapshot: expect.stringMatching(/combobox "Date of Birth Month" \{[^\n]*value="May", required\}\n[^\n]*"Date of Birth Day"[^\n]*invalid[^\n]*\n[^\n]*"Date of Birth Year"[^\n]*invalid/) } } },
    { pageEval: `document.querySelector(".MuiFormHelperText-root.Mui-error").insertAdjacentHTML("beforeend", ' <a href="#help">Get help</a>');
      document.querySelector("main").insertAdjacentHTML("beforeend", '<fieldset><legend>Start date</legend><div class="MuiFormControl-root"><select><option value="">Month</option></select></div><div class="MuiFormControl-root"><select><option value="">Day</option></select></div></fieldset>');`, answer: { value: null } },
    { op: "snapshot", args: [{ query: "Get help|Start date Month" }], answer: { value: { snapshot: expect.stringMatching(/link "Get help"[\s\S]*combobox "Start date Month"/) } } },
  ] },
  { name: "chooses each MUI Autocomplete in one select and reaches the exact local preview", page, steps: [
    ready, save,
    { op: "click", args: ["Female"], answer: { value: { ok: true } } },
    { op: "click", args: ["No"], answer: { value: { ok: true } } },
    { op: "click", args: ["#month"], answer: { value: { ok: true } } },
    { pageEval: "document.querySelector('[role=listbox]') === null", answer: { value: true } },
    choose("Date of Birth Month", "May"), choose("Date of Birth Day", "18"), choose("Date of Birth Year", "2004"),
    choose("Country *", "United States"), choose("State/Province *", "California"),
    save,
    { op: "wait", args: [null, { text: preview }], answer: { value: { found: true } } },
  ] },
  { name: "a missing filtered choice reports failure without picking a different option", page, steps: [
    ready,
    { op: "select", args: ["Country *", "Portugal"], answer: { error: expect.stringContaining("no matching option was selected") } },
    { op: "snapshot", args: [{ query: "Portugal|selected" }], answer: { value: { snapshot: expect.stringMatching(/^.*combobox "Country \*".*value="Portugal"[^]*$/) } } },
  ] },
]);
