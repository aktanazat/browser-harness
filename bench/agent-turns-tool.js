import { appendFileSync } from "node:fs";

const INSPECT_FIELDS = `Array.from(document.querySelectorAll("input, select, textarea"), el => ({
  selector: el.id ? "#" + CSS.escape(el.id) : el.name ? el.localName + "[name=" + CSS.escape(el.name) + "]" : null,
  label: el.getAttribute("aria-label") || Array.from(el.labels || [], label => label.textContent.trim()).join(" "),
  type: el.type, required: el.required, disabled: el.disabled,
  ...(el.options ? { options: Array.from(el.options, option => ({ value: option.value, label: option.label })) } : {})
}))`;

const INSPECT_VALIDATION = `Array.from(document.querySelectorAll(".MuiFormHelperText-root.Mui-error[role=alert]"), el => {
  const control = el.closest(".MuiFormControl-root");
  return { question: control?.querySelector(".MuiFormLabel-root")?.textContent.trim(), error: el.textContent.trim() };
})`;

export default function fixtureBrowser(pi) {
  const { zod: z } = pi;
  const origin = new URL(process.env.BROWSER_BENCH_ORIGIN);
  const addresses = new Set(JSON.parse(process.env.BROWSER_BENCH_ADDRESSES));
  const forms = new Set(JSON.parse(process.env.BROWSER_BENCH_FORMS));
  const form = process.env.BROWSER_BENCH_FORM;
  const tabs = new Map();
  const record = (entry) => appendFileSync(process.env.BROWSER_BENCH_TRACE, JSON.stringify(entry) + "\n");
  const address = (value) => {
    const url = new URL(value, origin).href;
    if (!addresses.has(url)) throw new Error("Use a page from this benchmark fixture.");
    return url;
  };
  const call = async (tool, args, signal) => {
    const proc = Bun.spawn([process.env.BROWSER_BENCH_BUN, process.env.BROWSER_BENCH_CLI, "--browser", "safari", "call", tool, JSON.stringify(args), "--json"], {
      stdout: "pipe", stderr: "pipe", signal,
    });
    const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    if (code !== 0) throw new Error(out.trim() || err.trim() || `${tool} did not complete`);
    const value = JSON.parse(out);
    if (value?.pageFailure) throw new Error(value.pageFailure.message ?? `${tool} could not read the fixture`);
    return value;
  };
  const result = (value) => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
  const run = async (input, signal, lastTab) => {
    const { tool } = input;
    if (tool === "open") {
      const url = address(input.url);
      const plan = url === form && process.env.BROWSER_BENCH_FORM_PLAN;
      let value;
      if (plan) {
        try {
          const { steps } = await call("run", { steps: await Bun.file(plan).json() }, signal);
          if (steps.length !== 3 || steps.some(step => step.error || step.value?.pageFailure)) throw new Error("the fixture setup did not finish");
          value = { ...steps[0].value, page: steps[2].value };
        } catch (error) {
          record({ tool: "setup_error", urls: [], error: String(error.message ?? error) });
          throw error;
        }
      } else {
        value = await call("open", { url, background: true, new: true, snapshot: input.snapshot ?? true }, signal);
      }
      if (!Number.isSafeInteger(value?.id) || value.url !== url) throw new Error("The fixture page did not open at the requested address.");
      tabs.set(value.id, url);
      record({ tool, urls: value.page || forms.has(url) ? [url] : [] });
      return value;
    }
    if (tool === "map") {
      const urls = input.urls.map(address);
      if (urls.includes(form)) throw new Error("Open the form to set it up before reading it.");
      const follow = input.follow;
      if (follow && (follow.match !== "a.vendor" || urls.length !== 1 || new URL(urls[0]).pathname !== "/vendors")) throw new Error("Only the fixture’s vendor directory supports follow.");
      const value = await call("map", { urls, what: input.what ?? "extract", fresh: true, ...(follow && { follow: { match: "a.vendor" } }) }, signal);
      const admitted = (page) => page.ok === true && addresses.has(page.url) && (!page.finalUrl || page.finalUrl === page.url);
      const read = value.pages?.filter(admitted).flatMap(page => [page.url, ...(page.items ?? []).filter(admitted).map(item => item.url)]) ?? [];
      if (read.length) record({ tool, urls: read });
      return value;
    }
    const tab = input.tab ?? lastTab;
    const url = tabs.get(tab);
    if (!url || (await call("info", { tab }, signal)).url !== url) throw new Error("Open the fixture page again and use that tab.");
    let args;
    if (tool === "snapshot") args = { tab, ...(input.query === undefined ? {} : { query: input.query }) };
    else if (tool === "extract") args = { tab, ...(input.selector === undefined ? {} : { selector: input.selector }) };
    else if (tool === "wait") args = { tab, text: input.text, snapshot: input.snapshot ?? false };
    else if (tool === "inspect" && url === form) args = { tab, expression: new URL(url).pathname === "/usc" ? INSPECT_VALIDATION : INSPECT_FIELDS, read: true };
    else if (forms.has(url) && (tool === "type" || tool === "select" || tool === "click")) {
      if (input.text?.includes("{{") || input.option?.includes("{{")) throw new Error("Use the literal fixture values, not secret substitutions.");
      args = { tab, ref: input.ref, ...(tool === "type" ? { text: input.text } : tool === "select" ? { option: input.option } : {}), snapshot: input.snapshot ?? false };
    } else throw new Error("That action is not available on this fixture page.");
    const value = await call(tool === "inspect" ? "eval" : tool, args, signal);
    record({ tool, urls: [url] });
    return value;
  };
  const tab = z.number().int().positive().optional();
  const ref = z.string().min(1);
  const snapshot = z.boolean().optional();
  pi.on("tool_call", event => event.toolName === "fixture_browser" ? undefined : { block: true, reason: "Only the fixture browser is enabled in this benchmark." });
  pi.registerTool({
    name: "fixture_browser",
    label: "Fixture browser",
    description: "Run browser actions in order on fixture pages. Use the tab returned by open or omit tab to use the latest open in this call. Use map to read pages, and refs or selectors for form actions.",
    parameters: z.object({ steps: z.array(z.union([
      z.object({ tool: z.literal("open"), url: z.string(), snapshot }),
      z.object({ tool: z.literal("map"), urls: z.array(z.string()).min(1), what: z.enum(["extract", "snapshot"]).optional(), follow: z.object({ match: z.literal("a.vendor") }).optional() }),
      z.object({ tool: z.literal("snapshot"), tab, query: z.string().optional() }),
      z.object({ tool: z.literal("extract"), tab, selector: z.string().optional() }),
      z.object({ tool: z.literal("wait"), tab, text: z.string().min(1), snapshot }),
      z.object({ tool: z.literal("inspect"), tab }),
      z.object({ tool: z.literal("type"), tab, ref, text: z.string(), snapshot }),
      z.object({ tool: z.literal("select"), tab, ref, option: z.string().min(1), snapshot }),
      z.object({ tool: z.literal("click"), tab, ref, snapshot }),
    ])).min(1) }),
    async execute(_call, { steps }, signal) {
      const done = [];
      let lastTab;
      for (const input of steps) {
        try {
          const value = await run(input, signal, lastTab);
          if (input.tool === "open") lastTab = value.id;
          done.push({ tool: input.tool, value });
        }
        catch (error) { return { ...result({ done, stopped: input.tool, error: String(error.message ?? error) }), isError: true }; }
      }
      return result({ done });
    },
  });
}
