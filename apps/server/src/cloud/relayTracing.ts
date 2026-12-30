import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  nodeProcessRuntimeAttributes,
  processServiceInstanceId,
} from "@t3tools/shared/observability";
import * as RelayTracing from "@t3tools/shared/relayTracing";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Function from "effect/Function";
import * as Layer from "effect/Layer";

import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { resolveRelayClientTracingConfig } from "./publicConfig.ts";

export class RefreshRelayTraceConsent extends Context.Reference<() => void>(
  "t3/cloud/RefreshRelayTraceConsent",
  { defaultValue: () => Function.constVoid },
) {}

/** Relay traces leave the machine for T3 Connect, so a policy with `telemetry: false` stops them. */
const relayLayer = (resource: Omit<RelayTracing.RelayClientTracingResource, "serviceInstanceId">) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const env = yield* HostProcess.Environment;
      const policy = yield* ManagedPolicy.ManagedPolicy;
      const config =
        ManagedPolicy.deniedBy(policy, "telemetry") === undefined
          ? resolveRelayClientTracingConfig(env)
          : null;
      const identity = { ...resource, serviceInstanceId: processServiceInstanceId() };
      if (!config) return RelayTracing.layer(null, identity);

      // Rotate the grant on re-enable so a later flush cannot revive a revoked batch.
      let generation = 0;
      let grant: string | false = false;
      const refresh = () => {
        if (!config.isEnabled()) grant = false;
        else if (grant === false) grant = String(++generation);
      };
      refresh();
      return Layer.merge(
        RelayTracing.layer(config.destination, identity, { getConsent: () => grant }),
        Layer.succeed(RefreshRelayTraceConsent, refresh),
      );
    }),
  );

export const layerHeadlessRelayClient = relayLayer({
  serviceName: "t3code-server",
  runtime: "node",
  attributes: nodeProcessRuntimeAttributes(),
  client: "headless-cli",
});

export const layerServerRelayBroker = relayLayer({
  serviceName: "t3code-server",
  runtime: "node",
  attributes: nodeProcessRuntimeAttributes(),
  client: "environment-server",
  component: "relay-broker",
});
