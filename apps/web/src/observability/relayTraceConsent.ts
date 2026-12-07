import type { EnvironmentId, ManagedPolicySummary, ServerSettings } from "@t3tools/contracts";

export interface BrowserRelayTraceConsent {
  readonly environments: ReadonlySet<string>;
  /** Relay work no single environment owns, such as listing linked environments. */
  readonly accountLevel: boolean;
}

export const NO_RELAY_TRACE_CONSENT: BrowserRelayTraceConsent = {
  environments: new Set(),
  accountLevel: false,
};

interface ConsentInput {
  readonly connection: { readonly phase: string };
  readonly serverConfig: {
    readonly settings: Pick<ServerSettings, "telemetryEnabled">;
    readonly managedPolicy?: ManagedPolicySummary | undefined;
  } | null;
}

// An environment's last known config keeps counting while it reconnects, so its reconnect
// attempts stay traced. Account-level work exports only when every connected environment agrees.
export function resolveBrowserRelayTraceConsent(
  presentations: ReadonlyMap<EnvironmentId, ConsentInput>,
): BrowserRelayTraceConsent {
  const environments = new Set<string>();
  let connected = 0;
  let connectedRefusals = 0;
  for (const [environmentId, presentation] of presentations) {
    const config = presentation.serverConfig;
    const consents =
      config?.settings.telemetryEnabled === true &&
      config.managedPolicy?.limits?.telemetry !== false;
    if (consents) environments.add(environmentId);
    if (presentation.connection.phase !== "connected") continue;
    connected += 1;
    if (!consents) connectedRefusals += 1;
  }
  return { environments, accountLevel: connected > 0 && connectedRefusals === 0 };
}

export function sameRelayTraceConsent(
  left: BrowserRelayTraceConsent,
  right: BrowserRelayTraceConsent,
): boolean {
  return (
    left.accountLevel === right.accountLevel &&
    left.environments.size === right.environments.size &&
    [...left.environments].every((environmentId) => right.environments.has(environmentId))
  );
}

export function allowsRelayTrace(
  consent: BrowserRelayTraceConsent,
  environmentId: string | undefined,
): boolean {
  return environmentId === undefined
    ? consent.accountLevel
    : consent.environments.has(environmentId);
}
