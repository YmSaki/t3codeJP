import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import type { ServerSettings } from "@t3tools/contracts/settings";

export interface BrowserRelayTraceConsent {
  readonly environments: ReadonlySet<string>;
  readonly sessions?: ReadonlyMap<string, number>;
}

export const NO_RELAY_TRACE_CONSENT: BrowserRelayTraceConsent = {
  environments: new Set(),
};

interface ConsentInput {
  readonly sessionGeneration?: number;
  readonly connection: { readonly phase: string };
  readonly serverConfig: {
    readonly observability: { readonly relayTracingAllowed?: boolean };
    readonly settings: Pick<ServerSettings, "telemetryEnabled">;
    readonly managedPolicy?: ManagedPolicySummary | undefined;
  } | null;
}

// Only settings confirmed on the active connection may authorize relay export.
export function resolveBrowserRelayTraceConsent(
  presentations: ReadonlyMap<EnvironmentId, ConsentInput>,
): BrowserRelayTraceConsent {
  const environments = new Set<string>();
  const sessions = new Map<string, number>();
  for (const [environmentId, presentation] of presentations) {
    if (presentation.connection.phase !== "connected") continue;
    const config = presentation.serverConfig;
    const consents =
      config?.settings.telemetryEnabled === true &&
      config.observability.relayTracingAllowed === true &&
      config.managedPolicy?.limits?.telemetry !== false;
    if (consents) {
      environments.add(environmentId);
      if (presentation.sessionGeneration !== undefined)
        sessions.set(environmentId, presentation.sessionGeneration);
    }
  }
  return { environments, sessions };
}

export function sameRelayTraceConsent(
  left: BrowserRelayTraceConsent,
  right: BrowserRelayTraceConsent,
): boolean {
  return (
    left.environments.size === right.environments.size &&
    [...left.environments].every(
      (environmentId) =>
        right.environments.has(environmentId) &&
        left.sessions?.get(environmentId) === right.sessions?.get(environmentId),
    )
  );
}

export function allowsRelayTrace(
  consent: BrowserRelayTraceConsent,
  environmentId: string | undefined,
): boolean {
  return environmentId !== undefined && consent.environments.has(environmentId);
}
