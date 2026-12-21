import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, it } from "@effect/vitest";
import type { ManagedPolicyDocument } from "@t3tools/contracts";
import * as RelayTracing from "@t3tools/shared/relayTracing";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { FetchHttpClient } from "effect/http";

import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { relayLayer } from "./relayTracing.ts";

const tracesTo = (policy?: ManagedPolicyDocument, env: NodeJS.ProcessEnv = {}) =>
  Effect.service(RelayTracing.RelayClientTracer).pipe(
    Effect.provide(
      relayLayer({
        serviceName: "t3code-server",
        runtime: "node",
        client: "environment-server",
      }).pipe(
        Layer.provide(ManagedPolicy.layerTest(policy)),
        Layer.provide(
          Layer.succeed(HostProcess.Environment, {
            T3CODE_TELEMETRY_ENABLED: "true",
            T3CODE_RELAY_CLIENT_OTLP_TRACES_URL: "https://traces.example.com",
            T3CODE_RELAY_CLIENT_OTLP_TRACES_DATASET: "relay",
            T3CODE_RELAY_CLIENT_OTLP_TRACES_TOKEN: "token",
            ...env,
          }),
        ),
        Layer.provide(FetchHttpClient.layer),
      ),
    ),
    Effect.map(Option.isSome),
  );

it.effect("a policy with telemetry off stops relay tracing to T3 Connect", () =>
  Effect.gen(function* () {
    assert.isTrue(yield* tracesTo());
    assert.isFalse(yield* tracesTo(undefined, { DO_NOT_TRACK: "1" }));
    assert.isFalse(yield* tracesTo(undefined, { T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING: "1" }));
    assert.isFalse(
      yield* tracesTo({
        schemaVersion: 1,
        organization: "Example Corp",
        limits: { telemetry: false },
      }),
    );
  }),
);
