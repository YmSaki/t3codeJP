import * as ManagedRuntime from "effect/ManagedRuntime";
import type * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Socket from "effect/socket/Socket";

import { layerRemoteHttpClient } from "@t3tools/client-runtime/rpc";
import * as RelayTracing from "@t3tools/shared/relayTracing";
import * as PrimaryEnvironmentHttpClient from "../environments/primary/httpClient";
import * as PrimaryEnvironmentHttpLayer from "../environments/primary/httpLayer";

import * as Dpop from "../cloud/dpop";
import * as ManagedRelayLayer from "../cloud/managedRelayLayer";
import {
  relayTelemetryEnabled,
  resolveCloudPublicConfig,
  resolveRelayTracingConfig,
} from "../cloud/publicConfig";
import * as ClientTracer from "../observability/clientTracer";
import {
  type BrowserRelayTraceConsent,
  NO_RELAY_TRACE_CONSENT,
} from "../observability/relayTraceConsent";

function configuredRelayUrl(): string {
  return resolveCloudPublicConfig().relayUrl ?? "http://relay.invalid";
}

let browserRelayTraceConsent: BrowserRelayTraceConsent = NO_RELAY_TRACE_CONSENT;
const browserConsentGrants = new Map<string, string>();
let nextBrowserConsentGrant = 0;

export function setBrowserRelayTraceConsent(consent: BrowserRelayTraceConsent): void {
  for (const id of browserConsentGrants.keys()) {
    if (
      !consent.environments.has(id) ||
      consent.sessions?.get(id) !== browserRelayTraceConsent.sessions?.get(id)
    ) {
      browserConsentGrants.delete(id);
    }
  }
  for (const id of consent.environments) {
    if (!browserConsentGrants.has(id))
      browserConsentGrants.set(id, String(++nextBrowserConsentGrant));
  }
  browserRelayTraceConsent = consent;
}

const layerHttpClient = layerRemoteHttpClient((input, init) => globalThis.fetch(input, init));
const layerRelayTracing = RelayTracing.layer(
  resolveRelayTracingConfig(),
  {
    serviceName: "t3code-web",
    serviceVersion: import.meta.env.APP_VERSION,
    runtime: "browser",
    serviceInstanceId: ClientTracer.serviceInstanceId,
    client: typeof window !== "undefined" && window.desktopBridge ? "desktop" : "web",
  },
  {
    getConsent: (environmentId) =>
      typeof window !== "undefined" && window.desktopBridge
        ? relayTelemetryEnabled() === true
        : environmentId === undefined
          ? false
          : (browserConsentGrants.get(environmentId) ?? false),
  },
).pipe(Layer.provide(layerHttpClient));

type RuntimeLayerSource =
  | typeof layerHttpClient
  | typeof Dpop.layer
  | typeof Socket.layerWebSocketConstructorGlobal
  | typeof layerRelayTracing
  | typeof ClientTracer.layer
  | ReturnType<typeof ManagedRelayLayer.layer>;

// A ManagedRuntime keeps a failed build forever. Provide this layer directly where a later attempt
// must recover, such as after the desktop app had no address for its server yet.
export const primaryHttpLayer = PrimaryEnvironmentHttpClient.layer.pipe(
  Layer.provide(PrimaryEnvironmentHttpLayer.layer),
);

const primaryHttpRuntime = ManagedRuntime.make(primaryHttpLayer);

export type PrimaryHttpEffectRunner = <A, E>(
  effect: Effect.Effect<A, E, PrimaryEnvironmentHttpClient.PrimaryEnvironmentHttpClient>,
) => Promise<A>;

const livePrimaryHttpRunner: PrimaryHttpEffectRunner = (effect) =>
  primaryHttpRuntime.runPromise(effect);

let primaryHttpRunner = livePrimaryHttpRunner;

export const runPrimaryHttp = <A, E>(
  effect: Effect.Effect<A, E, PrimaryEnvironmentHttpClient.PrimaryEnvironmentHttpClient>,
) => primaryHttpRunner(effect);

export function __setPrimaryHttpRunnerForTests(runner?: PrimaryHttpEffectRunner): void {
  primaryHttpRunner = runner ?? livePrimaryHttpRunner;
}

const layerRuntime = Layer.mergeAll(
  layerHttpClient,
  Dpop.layer,
  Socket.layerWebSocketConstructorGlobal,
  ClientTracer.layer,
  layerRelayTracing,
  ManagedRelayLayer.layer(configuredRelayUrl()).pipe(
    Layer.provide(Layer.mergeAll(layerHttpClient, Dpop.layer)),
  ),
);

export const runtime: ManagedRuntime.ManagedRuntime<
  Layer.Success<RuntimeLayerSource>,
  Layer.Error<RuntimeLayerSource>
> = ManagedRuntime.make(layerRuntime);

export const layer: Layer.Layer<
  Layer.Success<RuntimeLayerSource>,
  Layer.Error<RuntimeLayerSource>
> = Layer.effectContext(runtime.contextEffect);
