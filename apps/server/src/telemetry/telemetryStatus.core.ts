import type { ServerTelemetryStatus } from "@t3tools/contracts/server";

export interface TelemetryStatusInput {
  /** A managed policy can switch analytics off over the environment, never on. */
  readonly policyAllows: boolean;
  readonly environmentBlocks: boolean;
  /** `T3CODE_TELEMETRY_ENABLED` as the server started with it. */
  readonly startupPreference: boolean | undefined;
  /** The desktop app started the server before reading the login shell's environment. */
  readonly startedBeforeShellDiscovery: boolean;
  readonly shellDiscoveryPending: boolean;
  /** `T3CODE_TELEMETRY_ENABLED` now, which shell discovery can set. Unparseable values are `false`. */
  readonly currentPreference: boolean | undefined;
}

export function resolveTelemetryStatus(input: TelemetryStatusInput): ServerTelemetryStatus {
  if (!input.policyAllows) return { source: "policy" };
  if (input.environmentBlocks || input.startupPreference === false)
    return { source: "environment", enabled: false };
  // A cached PATH does not establish consent from the current login shell.
  if (input.startedBeforeShellDiscovery && input.shellDiscoveryPending)
    return { source: "pending" };
  if (input.startupPreference === true) {
    return {
      source: "environment",
      enabled:
        !input.startedBeforeShellDiscovery ||
        input.currentPreference === undefined ||
        input.currentPreference,
    };
  }
  return input.currentPreference === undefined
    ? { source: "settings" }
    : { source: "environment", enabled: input.currentPreference };
}
