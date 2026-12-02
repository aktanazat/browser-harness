import { expect, test } from "bun:test";
import { doctor, type Probes } from "./doctor.ts";

test.each([
  ["1:aaaaaaaaaaaaaaaa", "ok"],
  ["1:bbbbbbbbbbbbbbbb", "warn"],
  [undefined, "fail"],
] as const)("doctor checks the running WebKit bridge version %s without Safari-only helpers", async (code, status) => {
  const safariProbes: string[] = [];
  const probe: Probes = {
    browserRunning: async () => true,
    health: async () => ({ pid: 42, bridgePairing: "paired", bridgeCode: "1:aaaaaaaaaaaaaaaa", extension: { code, connected: true, stuck: false, timeouts: {} } }),
    launchd: async () => true,
    extensionKeys: async () => ({ deployed: "version", installed: "version" }),
    tabs: async () => 2,
    roundTrip: async () => 10,
    messages: async () => { throw new Error("no Messages access"); },
    passwords: async () => ({}),
    safaridriverMcp: async () => { safariProbes.push("safaridriver"); return true; },
    remoteAutomation: async () => { safariProbes.push("WebDriver settings"); return false; },
    freeBytes: async () => 1e12,
    swapMb: async () => undefined,
    alerts: () => ({ on: true }),
    deploying: () => undefined,
  };
  const checks = Object.fromEntries((await doctor(probe, { deep: true })).map(check => [check.name, check.status]));
  expect({ safariProbes, checks }).toMatchObject({ safariProbes: [], checks: {
    extension: "ok", "extension version": status, tabs: "ok", "round trip": "ok", messages: "fail", safaridriver: "skip",
  } });
});

test.each([undefined, 1234])("doctor distinguishes launchd alert readiness from an executable helper (%s)", async launchdAt => {
  const checks = await doctor({
    browserRunning: async () => true,
    health: async () => ({ bridgePairing: "paired", extension: { connected: true, stuck: false, timeouts: {} } }),
    launchd: async () => true,
    extensionKeys: async () => ({}),
    tabs: async opts => opts.all ? 6 : 0,
    roundTrip: async () => 0,
    messages: async () => {},
    passwords: async () => ({}),
    safaridriverMcp: async () => false,
    remoteAutomation: async () => false,
    freeBytes: async () => 1e12,
    swapMb: async () => undefined,
    alerts: () => ({ on: true, lastAt: 1234, ...(launchdAt === undefined ? {} : { launchdAt }) }),
    deploying: () => undefined,
  });
  expect(checks.find(check => check.name === "tabs")?.detail).toContain("6 tabs");
  const alerts = checks.find(check => check.name === "phone alerts");
  expect(alerts?.status).toBe(launchdAt === undefined ? "warn" : "ok");
  if (launchdAt === undefined) expect(alerts?.fix).toContain("Automation");
  else expect(alerts?.detail).toContain("confirmed delivery from launchd");
});

test.each([
  ["https://mac.ts.net:8447\n|-- / proxy http://127.0.0.1:37335\n", "fail"],
  ["https://mac.ts.net:8447\n|-- / proxy http://localhost:37333\n", "fail"],
  ["https://mac.ts.net:8451\n|-- / proxy http://127.0.0.1:37334\n|-- /screen/ proxy http://127.0.0.1:8792\n", "ok"],
] as const)("doctor tailnet exposure flags proxied daemon WS ports (%s -> %s)", async (serveStatus, expected) => {
  const checks = await doctor({
    browserRunning: async () => true,
    health: async () => ({ bridgePairing: "paired", extension: { connected: true, stuck: false, timeouts: {} } }),
    launchd: async () => true,
    extensionKeys: async () => ({}),
    tabs: async () => 1,
    roundTrip: async () => 0,
    messages: async () => {},
    passwords: async () => ({}),
    safaridriverMcp: async () => false,
    remoteAutomation: async () => false,
    freeBytes: async () => 1e12,
    swapMb: async () => undefined,
    alerts: () => ({ on: true, lastAt: 1, launchdAt: 1 }),
    deploying: () => undefined,
    tailscaleServe: async () => serveStatus,
  });
  const exposure = checks.find((c) => c.name === "tailnet exposure");
  expect(exposure?.status).toBe(expected);
  if (expected === "fail") expect(exposure?.fix).toContain("tailscale serve --https=");
});
