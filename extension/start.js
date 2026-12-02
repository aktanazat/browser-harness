// Safari Harness start script.

(() => {
  // Safari runs this again in each page open as the extension reloads, in
  // the world its first run left (11-11).
  const again = window.__safariHarnessStart === true;
  window.__safariHarnessStart = true;
  window.__safariHarnessStartListeners?.abort();
  const { signal } = window.__safariHarnessStartListeners = new AbortController();
  const api = (typeof browser !== "undefined" && browser.runtime) ? browser : chrome;
  const CFG = api.runtime?.harnessConfig;
  const EVT = CFG?.evtPrefix || "__sh_";
  const NATIVE_DIALOGS = !!CFG?.nativeDialogs;

  // Reports the frame in as its page loads, and again when Safari puts the
  // page back from its back-forward cache with no copy of content.js in it.
  const report = () => api.runtime.sendMessage({ __safariHarnessStart: 1 }).then((r) => r, () => null).then((r) => {
    if (signal.aborted) return;
    // The tab's and window's ids, by which the extension finds this tab
    // again after it reloads (adopt in background.js).
    if (r) {
      window.__safariHarnessTab = r.tab;
      window.__safariHarnessWindow = r.window;
    }
    // In a tab the harness owns, dialogs.js answers the page's dialogs from
    // now on, as content.js has it do once in (armDialogs).
    if (!NATIVE_DIALOGS && r?.dialogs) document.dispatchEvent(new CustomEvent(EVT + "dialog_policy", { detail: JSON.stringify({ ...r.dialogs, armed: true, owned: true }) }));
    // content.js is coming, and tells dialogs.js the rest itself.
    if (r?.content) return;
    // A print the page raised as it loaded shows (dialogs.js).
    if (!NATIVE_DIALOGS) document.dispatchEvent(new Event(EVT + "dialog_known"));
    // The page drops its request log and keeps its own fetch.
    if (r) document.dispatchEvent(new Event(EVT + "net_off"));
  });
  // A second run reports nothing, as content.js's guard had a copy do.
  if (!again || window.__safariHarnessTab === undefined || window.__safariHarnessWindow === undefined) report();
  addEventListener("pageshow", (e) => { if (e.persisted && !window.__safariHarnessInjected) report(); }, { signal });

  if (!again) window.__safariHarnessEdited = false;
  const edited = (event) => { if (event.isTrusted) window.__safariHarnessEdited = true; };
  addEventListener("input", edited, { capture: true, signal });
  addEventListener("change", edited, { capture: true, signal });

  const announce = (url) => {
    if (!signal.aborted && !window.__safariHarnessInjected) api.runtime.sendMessage({ __safariHarnessPopup: 1, ...(url ? { url } : {}) }).catch(() => {});
  };
  document.addEventListener(EVT + "popup", (e) => announce(typeof e.detail === "string" ? e.detail : undefined), { signal });
  addEventListener("click", (e) => {
    const link = e.composedPath().find((el) => el instanceof Element && el.matches("a[href], area[href]"));
    if (!link || link.hasAttribute("download")) return;
    // Read once the click is done, when the page has had its say.
    setTimeout(() => {
      const target = link.getAttribute("target") ?? document.querySelector("base[target]")?.target ?? "";
      if (!e.defaultPrevented && /^https?:$/.test(new URL(link.href, location.href).protocol) && target !== "" && !["_self", "_top", "_parent"].includes(target.toLowerCase())) announce(link.href);
    });
  }, { capture: true, signal });
})();
