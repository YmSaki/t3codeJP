import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { allowsRelayTrace, resolveBrowserRelayTraceConsent } from "./relayTraceConsent";

type Environment = {
  readonly phase: "connected" | "reconnecting" | "connecting";
  readonly telemetryEnabled: boolean | null;
  readonly policyAllowsTelemetry?: boolean;
  readonly relayTracingAllowed?: boolean | null;
};

const resolve = (environments: Record<string, Environment>) =>
  resolveBrowserRelayTraceConsent(
    new Map(
      Object.entries(environments).map(([id, environment]) => [
        EnvironmentId.make(id),
        {
          connection: { phase: environment.phase },
          serverConfig:
            environment.telemetryEnabled === null
              ? null
              : {
                  observability:
                    environment.relayTracingAllowed === null
                      ? {}
                      : { relayTracingAllowed: environment.relayTracingAllowed ?? true },
                  settings: { telemetryEnabled: environment.telemetryEnabled },
                  ...(environment.policyAllowsTelemetry === undefined
                    ? {}
                    : {
                        managedPolicy: {
                          organization: "Example Corp",
                          lockedSettings: [],
                          limits: { telemetry: environment.policyAllowsTelemetry },
                        },
                      }),
                },
        },
      ]),
    ),
  );

describe("resolveBrowserRelayTraceConsent", () => {
  it.each([
    {
      name: "a consenting environment does not opt in a refusing one",
      environments: {
        refusing: { phase: "connected", telemetryEnabled: false },
        consenting: { phase: "connected", telemetryEnabled: true },
      },
      allowed: ["consenting"],
      accountLevel: false,
    },
    {
      // The primary is one more environment: its consent covers only its own relay traffic.
      name: "a consenting primary does not opt in a refusing remote environment",
      environments: {
        primary: { phase: "connected", telemetryEnabled: true },
        refusing: { phase: "connected", telemetryEnabled: false },
      },
      allowed: ["primary"],
      accountLevel: false,
    },
    {
      name: "a refusing primary leaves a consenting remote environment traced",
      environments: {
        primary: { phase: "connected", telemetryEnabled: false },
        consenting: { phase: "connected", telemetryEnabled: true },
      },
      allowed: ["consenting"],
      accountLevel: false,
    },
    {
      name: "a managed policy that disables telemetry overrides the saved setting",
      environments: {
        managed: { phase: "connected", telemetryEnabled: true, policyAllowsTelemetry: false },
        allowed: { phase: "connected", telemetryEnabled: true, policyAllowsTelemetry: true },
      },
      allowed: ["allowed"],
      accountLevel: false,
    },
    {
      name: "a server veto or an older server without a relay policy cannot grant consent",
      environments: {
        denied: { phase: "connected", telemetryEnabled: true, relayTracingAllowed: false },
        older: { phase: "connected", telemetryEnabled: true, relayTracingAllowed: null },
      },
      allowed: [],
      accountLevel: false,
    },
    {
      name: "an environment whose settings have not loaded is not traced",
      environments: {
        loading: { phase: "connecting", telemetryEnabled: null },
        consenting: { phase: "connected", telemetryEnabled: true },
      },
      allowed: ["consenting"],
      accountLevel: false,
    },
    {
      name: "reconnecting environments cannot use their last known consent",
      environments: {
        consenting: { phase: "reconnecting", telemetryEnabled: true },
        refusing: { phase: "reconnecting", telemetryEnabled: false },
        connected: { phase: "connected", telemetryEnabled: true },
      },
      allowed: ["connected"],
      accountLevel: false,
    },
    {
      name: "a disconnected environment cannot authorize tracing",
      environments: { consenting: { phase: "reconnecting", telemetryEnabled: true } },
      allowed: [],
      accountLevel: false,
    },
  ] satisfies ReadonlyArray<{
    name: string;
    environments: Record<string, Environment>;
    allowed: ReadonlyArray<string>;
    accountLevel: boolean;
  }>)("$name", ({ environments, allowed, accountLevel }) => {
    const consent = resolve(environments);

    expect(Object.keys(environments).filter((id) => allowsRelayTrace(consent, id))).toEqual(
      allowed,
    );
    expect(allowsRelayTrace(consent, undefined)).toBe(accountLevel);
  });
});
