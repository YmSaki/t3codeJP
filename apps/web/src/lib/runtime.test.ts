import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import {
  withEnvironmentRelayClientTracing,
  withRelayClientTracing,
} from "@t3tools/shared/relayTracing";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { resolveBrowserRelayTraceConsent } from "../observability/relayTraceConsent";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Tracer from "effect/Tracer";
// Load the runtime's module graph once at collection, outside the per-test timeout;
// each case re-evaluates it from that cache after vi.resetModules().
import "./runtime";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const answers = (...values: Array<boolean | null>) => {
  let call = 0;
  return () => values[Math.min(call++, values.length - 1)] ?? null;
};

describe("web runtime relay telemetry policy", () => {
  it.each([
    {
      surface: "desktop opt-out",
      desktopBridge: { getRelayTelemetryEnabled: () => false },
      exports: false,
    },
    {
      surface: "desktop enabled",
      desktopBridge: { getRelayTelemetryEnabled: () => true },
      exports: true,
    },
    {
      // The desktop host reads the login shell after the renderer has started.
      surface: "desktop enabled once the login shell is read",
      desktopBridge: { getRelayTelemetryEnabled: answers(null, true) },
      exports: true,
    },
    {
      surface: "desktop opt-out found in the login shell",
      desktopBridge: { getRelayTelemetryEnabled: answers(null, false, true) },
      exports: false,
    },
    ...[false, true].map((policyDenied) => ({
      surface: `browser reconnect with A ${policyDenied ? "policy-denied" : "off"} and B on`,
      desktopBridge: undefined,
      environmentId: "B",
      exports: true,
      reconnect: { policyDenied },
      browserConsent: undefined,
    })),
    ...(["in-flight", "queued"] as const).flatMap((timing) =>
      (["off", "policy-denied", "shell-denied", "disconnected"] as const).map((reason) => ({
        surface: `browser revocation ${reason} with A ${timing} and B on`,
        desktopBridge: undefined,
        environmentId: "B",
        exports: true,
        revocation: { timing, reason },
        browserConsent: undefined,
      })),
    ),
    ...(["in-flight", "queued"] as const).flatMap((timing) =>
      (["off", "policy-denied", "shell-denied", "disconnected", "session-replaced"] as const).map(
        (reason) => ({
          surface: `browser ${timing} revoked grant stays revoked after ${reason} then re-enable`,
          desktopBridge: undefined,
          environmentId: "B",
          exports: true,
          revocation: { timing, reason, restore: true },
          browserConsent: undefined,
        }),
      ),
    ),
    {
      surface: "browser fully revoked batch sends no HTTP request",
      desktopBridge: undefined,
      environmentId: "A",
      exports: false,
      revocation: { timing: "queued", reason: "off" },
      browserConsent: undefined,
    },
    {
      surface: "ordinary browser defaults to off",
      desktopBridge: undefined,
      exports: false,
    },
    {
      surface: "ordinary browser refuses unscoped work even with consenting environments",
      desktopBridge: undefined,
      browserConsent: { environments: new Set(["consenting"]) },
      exports: false,
    },
    {
      surface: "ordinary browser exports a consenting environment's relay work",
      desktopBridge: undefined,
      browserConsent: { environments: new Set(["consenting"]) },
      environmentId: "consenting",
      exports: true,
    },
    {
      surface: "ordinary browser keeps a refusing environment's relay work local",
      desktopBridge: undefined,
      browserConsent: { environments: new Set(["consenting"]) },
      environmentId: "refusing",
      exports: false,
    },
  ])(
    "applies $surface before the first relay span",
    async ({ desktopBridge, browserConsent, environmentId, exports, ...scenario }) => {
      vi.resetModules();
      vi.stubEnv("T3CODE_TELEMETRY_ENABLED", "false");
      vi.stubEnv("T3CODE_OTEL_SDK_DISABLED", "true");
      vi.stubEnv("OTEL_SDK_DISABLED", "true");
      vi.stubEnv("VITE_RELAY_OTLP_TRACES_URL", "https://telemetry.example.test/v1/traces");
      vi.stubEnv("VITE_RELAY_OTLP_TRACES_DATASET", "relay-test");
      vi.stubEnv("VITE_RELAY_OTLP_TRACES_TOKEN", "test-token");
      vi.stubGlobal("window", { desktopBridge });
      const fetchFn = vi.fn<typeof fetch>(async () => new Response(null, { status: 202 }));
      vi.stubGlobal("fetch", fetchFn);
      // Re-import after setting runtime policy: static initialization creates the exporter layer.
      const { runtime: freshRuntime, setBrowserRelayTraceConsent } = await import("./runtime");
      if (browserConsent !== undefined) {
        setBrowserRelayTraceConsent(browserConsent);
      }
      const { setDelegate } = await import("../observability/clientTracer");
      const userSpans: Array<string> = [];

      try {
        if ("reconnect" in scenario && scenario.reconnect) {
          const { policyDenied } = scenario.reconnect;
          const config = (enabled: boolean, denied = false) => ({
            observability: { relayTracingAllowed: true },
            settings: { telemetryEnabled: enabled },
            managedPolicy: {
              organization: "Example",
              lockedSettings: [],
              limits: { telemetry: !denied },
            },
          });
          const stages = [
            { connection: { phase: "connected" }, serverConfig: config(true) },
            { connection: { phase: "reconnecting" }, serverConfig: config(true) },
            { connection: { phase: "connecting" }, serverConfig: config(true) },
            { connection: { phase: "connected" }, serverConfig: null },
            {
              connection: { phase: "connected" },
              serverConfig: config(policyDenied, policyDenied),
            },
          ];
          let liveConsent = resolveBrowserRelayTraceConsent(new Map());
          setBrowserRelayTraceConsent(liveConsent);
          for (const [index, a] of stages.entries()) {
            liveConsent = resolveBrowserRelayTraceConsent(
              new Map([
                [EnvironmentId.make("A"), a],
                [
                  EnvironmentId.make("B"),
                  { connection: { phase: "connected" }, serverConfig: config(true) },
                ],
              ]),
            );
            setBrowserRelayTraceConsent(liveConsent);
            // The initial ON stage establishes prior consent without exporting work.
            if (index === 0) continue;
            await freshRuntime.runPromise(
              Effect.void.pipe(
                Effect.withSpan(`relay.A.${index}`),
                withEnvironmentRelayClientTracing("A"),
              ),
            );
            await freshRuntime.runPromise(
              Effect.void.pipe(
                Effect.withSpan(`relay.B.${index}`),
                withEnvironmentRelayClientTracing("B"),
              ),
            );
            await freshRuntime.runPromise(
              Effect.void.pipe(Effect.withSpan(`relay.unscoped.${index}`), withRelayClientTracing),
            );
          }
        }
        if ("revocation" in scenario && scenario.revocation) {
          const { timing, reason } = scenario.revocation;
          const connected = (
            enabled: boolean,
            allowed = true,
            sessionGeneration = 1,
            relayTracingAllowed = true,
          ) => ({
            sessionGeneration,
            connection: { phase: "connected" },
            serverConfig: {
              observability: { relayTracingAllowed },
              settings: { telemetryEnabled: enabled },
              managedPolicy: {
                organization: "Example",
                lockedSettings: [],
                limits: { telemetry: allowed },
              },
            },
          });
          let liveConsent = resolveBrowserRelayTraceConsent(
            new Map([
              [EnvironmentId.make("A"), connected(true)],
              [EnvironmentId.make("B"), connected(true)],
            ]),
          );
          setBrowserRelayTraceConsent(liveConsent);
          if (exports) {
            await freshRuntime.runPromise(
              Effect.void.pipe(
                Effect.withSpan("relay.B.queued"),
                withEnvironmentRelayClientTracing("B"),
              ),
            );
          }
          const span = await freshRuntime.runPromise(
            Effect.makeSpan("relay.A.revoked").pipe(withEnvironmentRelayClientTracing("A")),
          );
          if (timing === "queued") span.end(span.status.startTime + 1n, Exit.void);
          // No flush yet: A's finished span remains in the real exporter's batch.
          expect(fetchFn).not.toHaveBeenCalled();
          liveConsent = resolveBrowserRelayTraceConsent(
            new Map([
              [
                EnvironmentId.make("A"),
                reason === "disconnected"
                  ? {
                      connection: { phase: "reconnecting" },
                      serverConfig: connected(true).serverConfig,
                    }
                  : connected(
                      reason !== "off",
                      reason !== "policy-denied",
                      reason === "session-replaced" ? 2 : 1,
                      reason !== "shell-denied",
                    ),
              ],
              [EnvironmentId.make("B"), connected(true)],
            ]),
          );
          setBrowserRelayTraceConsent(liveConsent);
          if (timing === "in-flight") span.end(span.status.startTime + 1n, Exit.void);
          if ("restore" in scenario.revocation) {
            setBrowserRelayTraceConsent(
              resolveBrowserRelayTraceConsent(
                new Map([
                  [
                    EnvironmentId.make("A"),
                    connected(
                      true,
                      true,
                      reason === "disconnected" || reason === "session-replaced" ? 2 : 1,
                    ),
                  ],
                  [EnvironmentId.make("B"), connected(true)],
                ]),
              ),
            );
            await freshRuntime.runPromise(
              Effect.void.pipe(
                Effect.withSpan("relay.A.new-grant"),
                withEnvironmentRelayClientTracing("A"),
              ),
            );
          }
          await freshRuntime.runPromise(
            Effect.void.pipe(Effect.withSpan("relay.unscoped.revoked"), withRelayClientTracing),
          );
        }
        expect(
          await freshRuntime.runPromise(
            Effect.succeed("relay operation completed").pipe(
              Effect.withSpan("relay.first-operation"),
              environmentId === undefined
                ? withRelayClientTracing
                : withEnvironmentRelayClientTracing(environmentId),
            ),
          ),
        ).toBe("relay operation completed");

        setDelegate(
          Tracer.make({
            span(options) {
              userSpans.push(options.name);
              return new Tracer.NativeSpan(options);
            },
          }),
        );
        await freshRuntime.runPromise(Effect.void.pipe(Effect.withSpan("user.work")));
        expect(userSpans).toEqual(["user.work"]);
      } finally {
        setDelegate(null);
        // Closing the runtime flushes the exporter without waiting for its batch timer.
        await freshRuntime.dispose();
      }

      if (exports) {
        expect(fetchFn).toHaveBeenCalledOnce();
        expect(String(fetchFn.mock.calls[0]?.[0])).toBe("https://telemetry.example.test/v1/traces");
        const payload = new TextDecoder().decode(fetchFn.mock.calls[0]?.[1]?.body as Uint8Array);
        expect(payload).toContain('"name":"relay.first-operation"');
        expect(payload).not.toContain("t3code.relay.internal.environment");
        expect(payload).not.toContain("t3code.relay.internal.consent-grant");
        if ("revocation" in scenario) {
          expect(payload).toContain('"name":"relay.B.queued"');
          expect(payload).not.toContain('"name":"relay.A.revoked"');
          expect(payload).not.toContain('"name":"relay.unscoped.revoked"');
          if (scenario.revocation && "restore" in scenario.revocation) {
            expect(payload).toContain('"name":"relay.A.new-grant"');
          }
        }
        if ("reconnect" in scenario) {
          expect(payload).not.toContain('"name":"relay.A.');
          expect(payload).not.toContain('"name":"relay.unscoped.');
          for (const index of [1, 2, 3, 4]) expect(payload).toContain(`"name":"relay.B.${index}"`);
        }
      } else {
        expect(fetchFn).not.toHaveBeenCalled();
      }
    },
  );
});
