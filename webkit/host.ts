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
  readonly closed: Promise<string>;

  private constructor(readonly app: Subprocess<"pipe", "pipe", "inherit">, readonly userAgent: string, lines: AsyncIterable<Wire>) {
    this.closed = (async () => {
      for await (const m of lines) this.#receive(m);
      for (const p of this.#pending.values()) p.reject(new Error("Harness Browser closed"));
      this.#pending.clear();
      return `Harness Browser exited (${await app.exited})`;
    })();
  }

  // Starts the app and waits for its ready line, which names the Safari
  // version it presents itself as.
  static async launch(app = APP): Promise<Host> {
    const child = spawn([`${app}/Contents/MacOS/Harness Browser`], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
    const lines = readLines(child.stdout)[Symbol.asyncIterator]();
    const first = await lines.next();
    const ready = first.value as Wire | undefined;
    if (first.done || ready?.method !== "webkit:ready") throw new Error(`Harness Browser did not start (exit ${await child.exited})`);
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
    const id = ++this.#seq;
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    this.#pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
    this.app.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
    this.app.stdin.flush();
    return promise;
  }

  on(fn: (event: HostEvent) => void): () => void {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }

  async close(): Promise<void> {
    this.app.stdin.end();
    await this.app.exited;
  }
}

async function* readLines(stream: ReadableStream<Uint8Array>): AsyncGenerator<Wire> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of stream) {
    buffer += decoder.decode(chunk, { stream: true });
    for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      if (line) yield JSON.parse(line) as Wire;
    }
  }
}
