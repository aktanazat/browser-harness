import { Resolver } from "node:dns/promises";
import { get as httpGet, type IncomingMessage } from "node:http";
import { get as httpsGet } from "node:https";
import { BlockList, isIP } from "node:net";

let lists: { blocked: BlockList; globalV6: BlockList } | undefined;
function blockLists() {
  if (lists) return lists;
  const blocked = new BlockList();
  for (const [address, prefix] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4]] as const) blocked.addSubnet(address, prefix, "ipv4");
  const globalV6 = new BlockList();
  globalV6.addSubnet("2000::", 3, "ipv6");
  blocked.addSubnet("2001::", 23, "ipv6");
  blocked.addSubnet("2001:db8::", 32, "ipv6");
  blocked.addSubnet("2002::", 16, "ipv6");
  return lists = { blocked, globalV6 };
}

export function publicHostname(value: string): string | undefined {
  const host = value.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (host.includes(":")) return host;
  if (!host.includes(".") || /(?:^|\.)(?:localhost|local|internal|lan|home|home\.arpa|ts\.net)$/.test(host)) return;
  return host;
}

export function explicitPrivateHost(name: string): boolean {
  const host = publicHostname(name);
  if (host === undefined) return true;
  const family = isIP(host);
  return family !== 0 && !publicIp(host, family);
}

function publicIp(address: string, family: number): boolean {
  const { blocked, globalV6 } = blockLists();
  return family === 4 ? !blocked.check(address, "ipv4") : globalV6.check(address, "ipv6") && !blocked.check(address, "ipv6");
}

export class NonPublicDestination extends Error {}

export async function publicResponse(url: URL, headers: Record<string, string>, signal: AbortSignal): Promise<IncomingMessage> {
  const host = publicHostname(url.hostname);
  if (!host || url.username || url.password || !/^https?:$/.test(url.protocol)) throw new NonPublicDestination("not a public web address");
  const get = url.protocol === "https:" ? httpsGet : httpGet;
  signal.throwIfAborted();
  const literal = isIP(host);
  const addresses = literal ? [{ address: host, family: literal }] : await resolvePublic(host, signal);
  if (addresses.some(({ address, family }) => !publicIp(address, family))) {
    throw new NonPublicDestination("the address resolves to a private network");
  }
  const pinned = addresses[0];
  if (!pinned) throw new Error("the web address did not resolve");
  const { promise, resolve, reject } = Promise.withResolvers<IncomingMessage>();
  const request = get(url, { agent: false, autoSelectFamily: false, signal, headers,
    lookup: (_host, _options, callback) => callback(null, pinned.address, pinned.family),
  }, resolve);
  request.on("error", reject);
  return promise;
}

async function resolvePublic(host: string, signal: AbortSignal): Promise<{ address: string; family: number }[]> {
  signal.throwIfAborted();
  const resolver = new Resolver({ timeout: 2000, tries: 1 });
  const cancel = () => resolver.cancel();
  signal.addEventListener("abort", cancel, { once: true });
  const empty = (error: unknown): string[] => {
    if (error && typeof error === "object" && "code" in error && (error.code === "ENODATA" || error.code === "ENOTFOUND")) return [];
    throw error;
  };
  try {
    const [v4, v6] = await Promise.all([resolver.resolve4(host).catch(empty), resolver.resolve6(host).catch(empty)]);
    return [...v4.map((address) => ({ address, family: 4 })), ...v6.map((address) => ({ address, family: 6 }))];
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}
const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

export async function verifyPublicMemorySource(source: { url: string; title: string; body: string }, mask: (text: string) => string): Promise<boolean> {
  const url = URL.parse(source.url);
  if (!url || url.protocol !== "https:" || url.port || url.search || !publicHostname(url.hostname) || isIP(url.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "")) || source.body.length > 24000) return false;
  try {
    const response = await publicResponse(url, { accept: "text/html", "accept-encoding": "identity", "cache-control": "no-store", "user-agent": "OpenAI File Downloader, XaiImageApiFetch/1.0" }, AbortSignal.timeout(5000));
    if (response.statusCode !== 200 || !response.headers["content-type"]?.startsWith("text/html") || Number(response.headers["content-length"] ?? 0) > 524288 || (response.headers["content-encoding"] && response.headers["content-encoding"] !== "identity")) {
      response.destroy();
      return false;
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of response) {
      bytes += chunk.length;
      if (bytes > 524288) return false;
      chunks.push(chunk);
    }
    const html = Buffer.concat(chunks, bytes).toString("utf8");
    let text = "", title = "";
    await new HTMLRewriter().on("title", { text(chunk) { title += chunk.text; } }).onDocument({ text(chunk) { text += chunk.text; } }).transform(new Response(html)).text();
    const normalize = (value: string) => value.replace(/&#(?:x([0-9a-f]+)|(\d+));/gi, (original: string, hex: string | undefined, decimal: string | undefined) => {
      const code = Number.parseInt(hex ?? decimal ?? "", hex ? 16 : 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : original;
    }).replace(/&(amp|lt|gt|quot|apos|nbsp);/g, (_original, name: string) => entities[name] ?? "").replace(/\s+/g, " ").trim();
    const publicText = mask(normalize(text));
    const lines = source.body.split("\n").map(normalize).filter(Boolean);
    return normalize(source.title) === mask(normalize(title)) && lines.length > 0 && lines.every((line) => publicText.includes(line));
  } catch {
    return false;
  }
}
