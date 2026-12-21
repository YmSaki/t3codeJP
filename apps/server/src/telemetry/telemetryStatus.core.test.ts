import { assert, describe, it } from "@effect/vitest";

import { resolveTelemetryStatus, type TelemetryStatusInput } from "./telemetryStatus.core.ts";

const unmanaged: TelemetryStatusInput = {
  policyAllows: true,
  environmentBlocks: false,
  startupPreference: undefined,
  startedBeforeShellDiscovery: false,
  shellDiscoveryPending: false,
  currentPreference: undefined,
};

describe("resolveTelemetryStatus", () => {
  it.each([
    { name: "no override", input: {}, status: { source: "settings" } },
    {
      name: "policy over a forced opt-in",
      input: { policyAllows: false, startupPreference: true, currentPreference: true },
      status: { source: "policy" },
    },
    {
      name: "startup opt-out",
      input: { startupPreference: false, currentPreference: false },
      status: { source: "environment", enabled: false },
    },
    {
      name: "startup opt-in",
      input: { startupPreference: true, currentPreference: true },
      status: { source: "environment", enabled: true },
    },
    {
      name: "opt-out read from the login shell",
      input: { currentPreference: false },
      status: { source: "environment", enabled: false },
    },
    {
      name: "startup opt-out while the shell is still being read",
      input: {
        startupPreference: false,
        startedBeforeShellDiscovery: true,
        shellDiscoveryPending: true,
      },
      status: { source: "environment", enabled: false },
    },
    {
      name: "startup opt-in while the shell is still being read",
      input: {
        startupPreference: true,
        startedBeforeShellDiscovery: true,
        shellDiscoveryPending: true,
      },
      status: { source: "pending" },
    },
    {
      name: "login shell opt-out over a startup opt-in",
      input: {
        startupPreference: true,
        startedBeforeShellDiscovery: true,
        currentPreference: false,
      },
      status: { source: "environment", enabled: false },
    },
    {
      name: "startup opt-in kept by a login shell without a preference",
      input: { startupPreference: true, startedBeforeShellDiscovery: true },
      status: { source: "environment", enabled: true },
    },
    {
      name: "no startup preference while the shell is still being read",
      input: { startedBeforeShellDiscovery: true, shellDiscoveryPending: true },
      status: { source: "pending" },
    },
    {
      name: "login shell without a preference",
      input: { startedBeforeShellDiscovery: true },
      status: { source: "settings" },
    },
  ] satisfies ReadonlyArray<{
    name: string;
    input: Partial<TelemetryStatusInput>;
    status: ReturnType<typeof resolveTelemetryStatus>;
  }>)("$name", ({ input, status }) => {
    assert.deepEqual(resolveTelemetryStatus({ ...unmanaged, ...input }), status);
  });
});
