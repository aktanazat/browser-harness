// Page-world observations are untrusted data, never action receipts or authority.
// The accessors return copies and only control this page's own logs.
(() => {
  const KEY = "__safariHarnessObserve";
  if (Object.getOwnPropertyDescriptor(window.fetch, KEY)?.value) return;
  const wrap = (fn, apply) => new Proxy(fn, { apply });
  const listen = EventTarget.prototype.addEventListener;
  const Decoder = TextDecoder;
  const XHR = XMLHttpRequest.prototype;
  const plain = { fetch: window.fetch, open: XHR.open, send: XHR.send };
  const net = { on: true, log: [] };
  const kept = [];
  const errors = [];
  const consoles = { on: false, log: [] };
  let errorsOn = true;
  const prefix = `req:${crypto.getRandomValues(new Uint32Array(4)).join("-")}:`;
  let sequence = 0;
  let generation = 0;
  const LOG_MAX = 100;
  const BODY_MAX = 300;
  const TEXT_MAX = 90_000;
  const BUDGET = 2_000_000;
  const cut = (s, max) => s.length > max ? s.slice(0, max) + "…" : s;
  const textual = (type) => !/^text\/event-stream\b/i.test(type ?? "") && /^text\/|[/+]json\b/i.test(type ?? "");
  const address = (value) => {
    let href = String(value);
    try { href = new URL(href, document.baseURI).href; } catch {}
    return cut(href, 500);
  };
  const trim = () => {
    let total = kept.reduce((n, k) => n + k.text.length, 0);
    while (kept.length && (total > BUDGET || !net.log.includes(kept[0].entry))) {
      const body = kept.shift();
      total -= body.text.length;
      body.reader?.cancel().catch(() => {});
    }
  };
  const record = (entry, start, epoch) => {
    if (!net.on || epoch !== generation) return false;
    entry.request = prefix + ++sequence;
    entry.ms = Math.round(performance.now() - start);
    entry.t = Date.now();
    net.log.push(entry);
    if (net.log.length > LOG_MAX) net.log.shift();
    trim();
    return true;
  };
  const fetched = (entry, start, epoch, res) => {
    entry.status = res.status;
    if (!record(entry, start, epoch) || !textual(res.headers.get("content-type"))) return;
    const reader = res.clone().body?.getReader();
    if (!reader) return;
    const body = { entry, text: "", truncated: false, arriving: true, reader };
    kept.push(body);
    const decoder = new Decoder();
    const more = ({ done, value }) => {
      if (!net.on || epoch !== generation || !kept.includes(body)) return;
      body.text += decoder.decode(value, { stream: !done });
      entry.body = cut(body.text.slice(0, BODY_MAX + 1), BODY_MAX);
      body.truncated = body.text.length > TEXT_MAX;
      if (body.truncated) body.text = body.text.slice(0, TEXT_MAX);
      trim();
      if (!done && !body.truncated && kept.includes(body)) return reader.read().then(more);
    };
    reader.read().then(more).catch(() => {}).finally(() => {
      body.arriving = false;
      reader.cancel().catch(() => {});
    });
  };
  const fetch = wrap(plain.fetch, (original, self, args) => {
    const start = performance.now();
    const epoch = generation;
    const pending = Reflect.apply(original, self, args);
    if (!net.on) return pending;
    let entry;
    try {
      const [input, init] = args;
      const req = input instanceof Request ? input : null;
      entry = { kind: "fetch", url: address(req ? req.url : input), method: String(init?.method ?? req?.method ?? "GET").toUpperCase() };
    } catch { return pending; }
    return pending.then((res) => {
      try { fetched(entry, start, epoch, res); } catch {}
      return res;
    }, (error) => {
      try { record({ ...entry, error: String(error) }, start, epoch); } catch {}
      throw error;
    });
  });
  const xhrs = new WeakMap();
  const listening = new WeakSet();
  const ended = (xhr) => {
    const req = xhrs.get(xhr);
    if (!req || req.start === null) return;
    xhrs.delete(xhr);
    const { entry, start, epoch } = req;
    const answered = xhr.readyState === 4 && xhr.status > 0;
    if (answered) entry.status = xhr.status;
    else entry.error = "no response";
    if (!record(entry, start, epoch) || !answered) return;
    if ((xhr.responseType === "" || xhr.responseType === "text") && textual(xhr.getResponseHeader("content-type"))) {
      const text = xhr.responseText;
      entry.body = cut(text.slice(0, BODY_MAX + 1), BODY_MAX);
      kept.push({ entry, text: text.slice(0, TEXT_MAX), truncated: text.length > TEXT_MAX, arriving: false });
      trim();
    }
  };
  XHR.open = wrap(plain.open, (open, self, args) => {
    try { ended(self); } catch {}
    const result = Reflect.apply(open, self, args);
    if (net.on) try { xhrs.set(self, { entry: { kind: "xhr", url: address(args[1]), method: String(args[0]).toUpperCase() }, start: null, epoch: generation }); } catch {}
    return result;
  });
  XHR.send = wrap(plain.send, (send, self, args) => {
    const req = xhrs.get(self);
    if (!net.on || !req || req.start !== null) return Reflect.apply(send, self, args);
    if (!listening.has(self)) {
      listening.add(self);
      Reflect.apply(listen, self, ["loadend", () => { try { if (self.readyState === 4) ended(self); } catch {} }]);
    }
    req.start = performance.now();
    try { return Reflect.apply(send, self, args); } catch (error) {
      req.start = null;
      throw error;
    }
  });
  const thrown = (message) => {
    if (!errorsOn) return;
    errors.push({ level: "error", text: cut(message, 200), t: Date.now(), uncaught: true });
    if (errors.length > 20) errors.shift();
  };
  addEventListener("error", (e) => {
    if (e.target instanceof HTMLScriptElement && e.target.src) thrown(`failed to load script ${e.target.src}`);
    else if (e.target instanceof HTMLLinkElement && e.target.rel === "stylesheet") thrown(`failed to load style sheet ${e.target.href}`);
    else if (e.message) thrown(String(e.message));
  }, true);
  addEventListener("unhandledrejection", (e) => {
    let why = "";
    try { why = e.reason instanceof Error ? e.reason.message : String(e.reason); } catch {}
    thrown(`unhandled rejection: ${why}`);
  });
  const bodyOf = (key) => {
    const rows = net.log.filter((row) => typeof key?.request === "string" ? row.request === key.request : row.url === key?.url && row.t === key?.t);
    if (rows.length > 1) return { error: "that address and time are ambiguous: read the network log again and use the request ID" };
    const body = kept.find((item) => item.entry === rows[0]);
    return body ? { text: body.text, truncated: body.truncated, arriving: body.arriving, untrusted: true }
      : { error: "that request's body is no longer kept: fetch its url to ask again" };
  };
  const observe = (kind, cmd, key) => {
    if (kind === "body") return bodyOf(key);
    if (kind === "net") {
      if (cmd === "read") return { entries: net.log.map((row) => ({ ...row })), untrusted: true };
      generation++;
      net.on = cmd === "start";
      net.log.length = 0;
      for (const body of kept) body.reader?.cancel().catch(() => {});
      kept.length = 0;
      return { ok: true };
    }
    if (kind !== "console") return { error: "unknown page observation" };
    if (cmd === "read") return { entries: [...errors, ...consoles.log].map((row) => ({ ...row })).sort((a, b) => a.t - b.t).slice(-100), untrusted: true };
    consoles.on = cmd === "start";
    errorsOn = consoles.on;
    consoles.log.length = 0;
    errors.length = 0;
    return { ok: true };
  };
  Object.defineProperty(fetch, KEY, { value: observe });
  window.fetch = fetch;
  for (const level of ["log", "warn", "error"]) {
    const original = console[level];
    console[level] = wrap(original, (fn, self, args) => {
      if (consoles.on) {
        consoles.log.push({ level, text: args.map((a) => { try { return typeof a === "string" ? a : JSON.stringify(a); } catch { return String(a); } }).join(" ").slice(0, 500), t: Date.now() });
        if (consoles.log.length > 500) consoles.log.shift();
      }
      return Reflect.apply(fn, self, args);
    });
  }
})();
