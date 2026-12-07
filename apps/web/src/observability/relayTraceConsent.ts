import type { EnvironmentId, ManagedPolicySummary, ServerSettings } from "@t3tools/contracts";

export interface BrowserRelayTraceConsent {
  readonly environments: ReadonlySet<string>;
}

export const NO_RELAY_TRACE_CONSENT: BrowserRelayTraceConsent = {
  environments: new Set(),
};

interface ConsentInput {
  readonly connection: { readonly phase: string };
  readonly serverConfig: {
    readonly settings: Pick<ServerSettings, "telemetryEnabled">;
    readonly managedPolicy?: ManagedPolicySummary | undefined;
  } | null;
}

// Only settings confirmed on the active connection may authorize relay export.
export function resolveBrowserRelayTraceConsent(
  presentations: ReadonlyMap<EnvironmentId, ConsentInput>,
): BrowserRelayTraceConsent {
  const environments = new Set<string>();
  for (const [environmentId, presentation] of presentations) {
    if (presentation.connection.phase !== "connected") continue;
    const config = presentation.serverConfig;
    const consents =
      config?.settings.telemetryEnabled === true &&
      config.managedPolicy?.limits?.telemetry !== false;
    if (consents) environments.add(environmentId);
  }
  return { environments };
}

export function sameRelayTraceConsent(
  left: BrowserRelayTraceConsent,
  right: BrowserRelayTraceConsent,
): boolean {
  return (
    left.environments.size === right.environments.size &&
    [...left.environments].every((environmentId) => right.environments.has(environmentId))
  );
}

export function allowsRelayTrace(
  consent: BrowserRelayTraceConsent,
  environmentId: string | undefined,
): boolean {
  return environmentId !== undefined && consent.environments.has(environmentId);
}
