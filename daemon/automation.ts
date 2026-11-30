// Whether an extension socket comes from a Safari that Apple's safaridriver
// launched for WebDriver (the safari-clean MCP server, safaridriver --mcp).
// That Safari is a second process, started with --automation, and it runs
// its own copy of the extension, which sees none of the user's windows and
// answers the daemon's ping like the real one. On 10-17 one stayed up for
// 70 minutes behind an agent's clean-lane session; whenever the user's copy
// was slow to answer under load, the copy took the connection, and every
// tab request timed out until Safari was quit. navigator.webdriver is false
// in that copy, so the extension cannot tell; the process can.
//
// The socket's client end belongs to the WebKit networking process of its
// Safari (lsof); macOS names the Safari responsible for that process; and
// that Safari's arguments say whether it was launched for automation. A
// step that fails answers false, and the copy is judged by its ping alone.

import { dlopen, FFIType, ptr } from "bun:ffi";

const { symbols } = dlopen("/usr/lib/libSystem.B.dylib", {
  responsibility_get_pid_responsible_for_pid: { args: [FFIType.i32], returns: FFIType.i32 },
  proc_pidinfo: { args: [FFIType.i32, FFIType.i32, FFIType.u64, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
  proc_pidfdinfo: { args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
});

// lsof answers in about 70 ms; under the 10-17 load a connect still must
// not wait on it for long.
const LOOKUP_MS = 3000;

async function run(argv: string[]): Promise<string> {
  const child = Bun.spawn(argv, { stdout: "pipe", stderr: "ignore", timeout: LOOKUP_MS });
  return new Response(child.stdout).text();
}

// Darwin's 64-bit proc_fdinfo and socket_fdinfo layouts (sys/proc_info.h).
const FDS = { list: 1, size: 8, type: 4, socket: 2 };
const SOCKET = { query: 3, size: 792, family: 184, options: 188, kind: 256 };
const TCP = { remotePort: 264, localPort: 268, remoteIp: 308, localIp: 324, state: 344 };
const UNIX = { length: 280, path: 282, family: 1, kind: 3, accept: 2 };
const LOOPBACK = 0x7f000001;

function hasSocket(pid: number, matches: (socket: Buffer) => boolean): boolean {
  if (!Number.isInteger(pid) || pid <= 1 || pid > 0x7fffffff) return false;
  const size = symbols.proc_pidinfo(pid, FDS.list, 0n, null, 0);
  if (size <= 0 || size % FDS.size !== 0) return false;
  const fds = Buffer.allocUnsafe(size);
  const bytes = symbols.proc_pidinfo(pid, FDS.list, 0n, ptr(fds), fds.length);
  if (bytes <= 0 || bytes > fds.length || bytes % FDS.size !== 0) return false;
  let socket: Buffer | undefined;
  for (let at = 0; at < bytes; at += FDS.size) {
    if (fds.readUInt32LE(at + FDS.type) !== FDS.socket) continue;
    socket ??= Buffer.allocUnsafe(SOCKET.size);
    if (symbols.proc_pidfdinfo(pid, fds.readInt32LE(at), SOCKET.query, ptr(socket), SOCKET.size) === SOCKET.size && matches(socket)) return true;
  }
  return false;
}

export function ownsLocalSocket(pid: number, peerPort: number, serverPort: number): boolean {
  if (peerPort <= 0 || serverPort <= 0) return false;
  return hasSocket(pid, (socket) =>
    // AF_INET, SOCKINFO_TCP, TSI_S_ESTABLISHED; addresses and ports are in network order.
    socket.readInt32LE(SOCKET.family) === 2 && socket.readInt32LE(SOCKET.kind) === 2 && socket.readInt32LE(TCP.state) === 4 &&
    socket.readUInt32BE(TCP.remoteIp) === LOOPBACK && socket.readUInt32BE(TCP.localIp) === LOOPBACK &&
    socket.readUInt16BE(TCP.remotePort) === serverPort && socket.readUInt16BE(TCP.localPort) === peerPort);
}

export function ownsLocalListener(pid: number, path: string): boolean {
  return hasSocket(pid, (socket) => {
    if (socket.readInt32LE(SOCKET.family) !== UNIX.family || socket.readInt32LE(SOCKET.kind) !== UNIX.kind ||
        !(socket.readUInt16LE(SOCKET.options) & UNIX.accept)) return false;
    const length = socket.readUInt8(UNIX.length);
    if (length <= 2) return false;
    const end = socket.indexOf(0, UNIX.path);
    return socket.toString("utf8", UNIX.path, end >= UNIX.path ? Math.min(end, UNIX.length + length) : UNIX.length + length) === path;
  });
}

// port: the client end of a socket on 127.0.0.1.
export async function fromAutomation(port: number): Promise<boolean> {
  try {
    const listed = await run(["/usr/sbin/lsof", "-nP", `-iTCP@127.0.0.1:${port}`, "-sTCP:ESTABLISHED", "-Fp"]);
    const client = listed.split("\n").filter((l) => l.startsWith("p")).map((l) => Number(l.slice(1))).find((pid) => pid !== process.pid);
    if (client === undefined) return false;
    const safari = symbols.responsibility_get_pid_responsible_for_pid(client);
    if (safari <= 0) return false;
    return /\s--automation(\s|$)/.test(await run(["/bin/ps", "-o", "args=", "-p", String(safari)]));
  } catch {
    return false;
  }
}
