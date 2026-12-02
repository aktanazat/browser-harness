// Harness Browser (webkit/host), the agents' own browser, as the bridge
// drives it: this process starts the app as its child and talks to it over
// its stdin and stdout, one JSON message a line, in WebDriver BiDi's shape.
// No port is open, so no other process can drive the browser or read its
// cookies.

import { join } from "node:path";
import { spawn, type Subprocess } from "bun";

// Each release carries its build of the app (webkit/build-app.sh).
export const APP = join(import.meta.dir, "Harness Browser.app");

export type HostEvent = { method: string; params: Record<string, unknown> };
type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void };
type Wire = { id?: number; type?: string; method?: string; params?: Record<string, unknown>; result?: unknown; message?: string };

export class Host {
  readonly #pending = new Map<number, Pending>();
  readonly #listeners = new Set<(event: HostEvent) => void>();
  #seq = 0;
  #closing = false;
  readonly closed: Promise<string>;

  private constructor(readonly app: Subprocess<"pipe", "pipe", "inherit">, readonly userAgent: string, lines: AsyncIterable<Wire>) {
    this.closed = (async () => {
      let reason = "Harness Browser closed";
      try {
        for await (const m of lines) this.#receive(m);
      } catch (e) {
        reason = `Harness Browser transport failed: ${e instanceof Error ? e.message : String(e)}`;
        app.kill();
      } finally {
        this.#closing = true;
        for (const p of this.#pending.values()) p.reject(new Error(reason));
        this.#pending.clear();
      }
      const code = await app.exited;
      return reason === "Harness Browser closed" ? `Harness Browser exited (${code})` : reason;
    })();
  }

  // Starts the app and waits for its ready line, which names the Safari
  // version it presents itself as.
  static async launch(app = APP, { ephemeral = false } = {}): Promise<Host> {
    const child = spawn([`${app}/Contents/MacOS/Harness Browser`, ...(ephemeral ? ["--ephemeral"] : [])], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
    const lines = readLines(child.stdout);
    let ready: Wire;
    try {
      const first = await lines.next();
      if (first.done || first.value.method !== "webkit:ready") throw new Error("ready message missing");
      ready = first.value;
    } catch (e) {
      child.kill();
      await lines.return(undefined);
      throw new Error(`Harness Browser did not start (exit ${await child.exited})`, { cause: e });
    }
    const offered = ready.params?.userAgentApplication;
    const name = typeof offered === "string" ? offered : "";
    const userAgent = `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) ${name}`;
    return new Host(child, userAgent, { [Symbol.asyncIterator]: () => lines });
  }

  #receive(m: Wire) {
    if (m.id === undefined) {
      if (m.type === "event" && m.method) for (const fn of this.#listeners) fn({ method: m.method, params: m.params ?? {} });
      return;
    }
    const p = this.#pending.get(m.id);
    if (!p) return;
    this.#pending.delete(m.id);
    if (m.type === "success") p.resolve(m.result);
    else p.reject(new Error(m.message ?? "Harness Browser failed the command"));
  }

  call<T>(method: string, params: object = {}): Promise<T> {
    if (this.#closing) return Promise.reject(new Error("Harness Browser closed"));
    const id = ++this.#seq;
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    this.#pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
    try {
      if (this.app.stdin.write(`${JSON.stringify({ id, method, params })}\n`) <= 0) throw new Error("could not write the command");
      const flushed = this.app.stdin.flush();
      if (flushed instanceof Promise) void flushed.catch((e: unknown) => { if (this.#pending.delete(id)) reject(e); });
      else if (flushed < 0) throw new Error("could not flush the command");
    } catch (e) {
      this.#pending.delete(id);
      reject(e);
    }
    return promise;
  }

  on(fn: (event: HostEvent) => void): () => void {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }

  async close(): Promise<void> {
    if (!this.#closing) {
      this.#closing = true;
      this.app.stdin.end();
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), 3000); });
    const done = await Promise.race([this.closed.then(() => "closed" as const), timeout]);
    if (timer) clearTimeout(timer);
    if (done === "timeout") {
      try { this.app.kill(); } catch {}
      await this.closed;
    }
  }
}

async function* readLines(stream: ReadableStream<Uint8Array>): AsyncGenerator<Wire> {
  const decoder = new TextDecoder();
  let parts: string[] = [];
  for await (const chunk of stream) {
    const text = decoder.decode(chunk, { stream: true });
    let start = 0;
    for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", start)) {
      const line = text.slice(start, at);
      start = at + 1;
      if (parts.length) {
        parts.push(line);
        const complete = parts.join("");
        parts = [];
        yield wireMessage(complete);
      } else if (line) yield wireMessage(line);
    }
    if (start < text.length) parts.push(text.slice(start));
  }
  if (parts.length || decoder.decode()) throw new Error("incomplete message");
}

function wireMessage(line: string): Wire {
  try {
    const value = JSON.parse(line) as Wire | null;
    if (value && (value.type === "event" && typeof value.method === "string" ||
        typeof value.id === "number" && (value.type === "success" || value.type === "error"))) return value;
  } catch {}
  throw new Error("invalid message");
}
