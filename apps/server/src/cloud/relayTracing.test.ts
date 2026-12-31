import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, it } from "@effect/vitest";
import type { ManagedPolicyDocument } from "@t3tools/contracts/managedPolicy";
import * as RelayTracing from "@t3tools/shared/relayTracing";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpServerRequest from "effect/http/HttpServerRequest";

import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { makeApplyDesktopShellEnvironmentSnapshot } from "../resourceTelemetry/DesktopTelemetryReceiver.ts";
import { layerServerRelayBroker } from "./relayTracing.ts";
import { traceAuthenticatedRelayRequest } from "./traceRelayRequest.ts";

const configured = {
  T3CODE_TELEMETRY_ENABLED: "true",
  T3CODE_RELAY_CLIENT_OTLP_TRACES_URL: "https://traces.example.com",
  T3CODE_RELAY_CLIENT_OTLP_TRACES_DATASET: "relay",
  T3CODE_RELAY_CLIENT_OTLP_TRACES_TOKEN: "token",
};

const broker = (env: NodeJS.ProcessEnv, policy?: ManagedPolicyDocument) =>
  layerServerRelayBroker.pipe(
    Layer.provide(ManagedPolicy.layerTest(policy)),
    Layer.provide(Layer.succeed(HostProcess.Environment, env)),
    Layer.provide(FetchHttpClient.layer),
  );

const tracesTo = (policy?: ManagedPolicyDocument, env: NodeJS.ProcessEnv = {}) =>
  Effect.service(RelayTracing.RelayClientTracer).pipe(
    Effect.provide(broker({ ...configured, ...env }, policy)),
    Effect.map(Option.isSome),
  );

it.effect("a policy with telemetry off stops relay tracing to T3 Connect", () =>
  Effect.gen(function* () {
    assert.isTrue(yield* tracesTo());
    assert.isFalse(yield* tracesTo(undefined, { DO_NOT_TRACK: "1" }));
    assert.isFalse(
      yield* tracesTo({
        schemaVersion: 1,
        organization: "Example Corp",
        limits: { telemetry: false },
      }),
    );
  }),
);

it.effect.each(["allow", "shell opt-in", "deny", "revoke", "restore"])(
  "applies desktop shell consent to relay requests and queued spans (%s)",
  (scenario) =>
    Effect.gen(function* () {
      const env: NodeJS.ProcessEnv = {
        ...configured,
        T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING: "1",
      };
      if (scenario === "shell opt-in") delete env.T3CODE_TELEMETRY_ENABLED;
      const apply = makeApplyDesktopShellEnvironmentSnapshot(env, "darwin");
      const discover = (blocked: boolean) =>
        apply({
          version: 1,
          type: "shellEnvironment",
          platform: "darwin",
          discovered: true,
          profileKnown: true,
          environment: { T3CODE_TELEMETRY_ENABLED: "true", DO_NOT_TRACK: blocked ? "1" : null },
        });
      const trace = (name: string) =>
        traceAuthenticatedRelayRequest(Effect.void.pipe(Effect.withSpan(name)), {
          startTime: 1_000n,
          endTime: 2_000n,
        });
      const sent: Array<string> = [];
      const capture: typeof fetch = async (_url, init) => {
        sent.push(new TextDecoder().decode(init?.body as Uint8Array));
        return new Response(null, { status: 202 });
      };
      yield* Effect.gen(function* () {
        yield* trace("relay.pending");
        yield* discover(scenario === "deny");
        if (scenario === "revoke" || scenario === "restore") {
          yield* trace("relay.revoked");
          yield* discover(true);
          if (scenario === "restore") yield* discover(false);
        }
        yield* trace("relay.current");
      }).pipe(
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          HttpServerRequest.fromWeb(new Request("https://environment.example.test/")),
        ),
        Effect.provide([
          broker(env).pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, capture))),
          FileSystem.layerNoop({}),
        ]),
      );
      if (scenario === "deny" || scenario === "revoke") {
        assert.deepEqual(sent, []);
        return;
      }
      assert.lengthOf(sent, 1);
      assert.include(sent[0]!, "relay.current");
      assert.notMatch(sent[0]!, /relay\.pending|relay\.revoked/);
      assert.lengthOf(sent[0]!.match(/environment\.relay\.request/g) ?? [], 1);
    }),
);
