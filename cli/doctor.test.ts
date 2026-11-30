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
    accessibility: async () => { safariProbes.push("accessibility"); throw new Error("no Accessibility permission"); },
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
    extension: "ok", "extension version": status, tabs: "ok", "round trip": "ok", messages: "fail", accessibility: "skip", safaridriver: "skip",
  } });
});
