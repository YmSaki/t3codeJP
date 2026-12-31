import * as Cause from "effect/Cause";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Tracer from "effect/Tracer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import type * as HttpBody from "effect/http/HttpBody";
import * as OtlpSerialization from "effect/observability/OtlpSerialization";
import * as OtlpTracer from "effect/observability/OtlpTracer";

import { allowsRelayTraceDestination } from "./productConfig.ts";

export interface RelayClientTracingConfig {
  readonly tracesUrl: string;
  readonly tracesDataset: string;
  readonly tracesToken: string;
}

export interface RelayClientTracingResource {
  readonly serviceName: string;
  readonly serviceVersion?: string;
  readonly runtime: string;
  readonly serviceInstanceId: string;
  readonly client: string;
  readonly component?: string;
  readonly attributes?: Readonly<Record<string, string>> | undefined;
}

/** The exporter itself, ungated: {@link withRelayClientTracing} applies {@link RelayTraceConsent}. */
export class RelayClientTracer extends Context.Reference(
  "@t3tools/shared/relayTracing/RelayClientTracer",
  {
    defaultValue: () => Option.none<Tracer.Tracer>(),
  },
) {}

/** Whether relay spans for an environment, or for account-level work (`undefined`), may export. */
export class RelayTraceConsent extends Context.Reference(
  "@t3tools/shared/relayTracing/RelayTraceConsent",
  {
    defaultValue: (): ((environmentId: string | undefined) => boolean | string) => () => true,
  },
) {}

class RelayTraceEnvironment extends Context.Reference(
  "@t3tools/shared/relayTracing/RelayTraceEnvironment",
  {
    defaultValue: (): string | undefined => undefined,
  },
) {}

class LocalTracer extends Context.Reference("@t3tools/shared/relayTracing/LocalTracer", {
  defaultValue: () => Option.none<Tracer.Tracer>(),
}) {}

/**
 * Export only T3 Connect spans; wrap local work with {@link withLocalTracing}. Spans follow the
 * consent of the environment an enclosing {@link withEnvironmentRelayClientTracing} names.
 */
export const withRelayClientTracing = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  RelayClientTracer.pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => effect,
        onSome: (tracer) =>
          Effect.all([Tracer.Tracer, RelayTraceConsent, RelayTraceEnvironment]).pipe(
            Effect.flatMap(([local, consent, environmentId]) =>
              effect.pipe(
                Effect.provideService(
                  Tracer.Tracer,
                  gatedTracer(tracer, () => consent(environmentId), environmentId),
                ),
                Effect.provideService(LocalTracer, Option.some(local)),
              ),
            ),
          ),
      }),
    ),
  );

/** Relay work on behalf of one environment, exported only while that environment consents. */
export const withEnvironmentRelayClientTracing =
  (environmentId: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    withRelayClientTracing(effect).pipe(
      Effect.provideService(RelayTraceEnvironment, environmentId),
    );

/** Keep local work in the local trace without exporting machine details through relay spans. */
export const withLocalTracing = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  LocalTracer.pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => effect,
        onSome: (local) => effect.pipe(Effect.provideService(Tracer.Tracer, local)),
      }),
    ),
  );

const SAFE_ERROR_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_.$]{0,63}$/;

// Messages carry machine names and stack frames carry local paths, so relay
// spans export only validated error type names along the cause chain.
function traceSafeError(value: unknown, seen = new WeakSet<object>()): Error {
  const rawName =
    typeof value === "object" && value !== null && "name" in value && typeof value.name === "string"
      ? value.name
      : "Error";
  const name = SAFE_ERROR_NAME_PATTERN.test(rawName) ? rawName : "Error";

  let cause: Error | undefined;
  if (typeof value === "object" && value !== null && !seen.has(value)) {
    seen.add(value);
    if ("cause" in value && value.cause !== undefined) {
      cause = traceSafeError(value.cause, seen);
    }
  }

  const error = new Error(name, cause ? { cause } : undefined);
  error.name = name;
  error.stack = cause ? `${name}\nCaused by: ${cause.stack}` : name;
  return error;
}

function traceSafeExit(exit: Exit.Exit<unknown, unknown>): Exit.Exit<unknown, unknown> {
  if (Exit.isSuccess(exit)) {
    return exit;
  }
  return Exit.failCause(
    Cause.fromReasons(
      exit.cause.reasons.map((reason) => {
        if (Cause.isFailReason(reason)) {
          return Cause.makeFailReason(traceSafeError(reason.error));
        }
        if (Cause.isDieReason(reason)) {
          return Cause.makeDieReason(traceSafeError(reason.defect));
        }
        return reason;
      }),
    ),
  );
}

// Relay-traced requests can target a user's machine, including over LAN or Tailscale.
const REQUEST_ADDRESS_ATTRIBUTES = new Set([
  "url.full",
  "url.query",
  "server.address",
  "server.port",
]);

export function nonInterferingTracer(delegate: Tracer.Tracer): Tracer.Tracer {
  return Tracer.make({
    span(options) {
      const span = delegate.span(options);
      const end = span.end.bind(span);
      const attribute = span.attribute.bind(span);
      span.end = (endTime, exit) => {
        try {
          end(endTime, traceSafeExit(exit));
        } catch {}
      };
      span.attribute = (key, value) => {
        if (!REQUEST_ADDRESS_ATTRIBUTES.has(key)) attribute(key, value);
      };
      // Effect adds raw logs to span events.
      span.event = () => {};
      return span;
    },
    ...(delegate.context ? { context: delegate.context } : {}),
  });
}

const ENVIRONMENT_ATTRIBUTE = "t3code.relay.internal.environment";
const GRANT_ATTRIBUTE = "t3code.relay.internal.consent-grant";

/** Spans started while `isEnabled` says no stay local instead of being exported. */
function gatedTracer(
  delegate: Tracer.Tracer,
  getConsent: () => boolean | string,
  environmentId: string | undefined,
): Tracer.Tracer {
  return Tracer.make({
    span(options) {
      const consent = getConsent();
      if (consent === false) return Tracer.nativeTracer.span(options);
      const span = delegate.span(options);
      if (environmentId !== undefined) span.attribute(ENVIRONMENT_ATTRIBUTE, environmentId);
      if (typeof consent === "string") span.attribute(GRANT_ATTRIBUTE, consent);
      return span;
    },
    ...(delegate.context ? { context: delegate.context } : {}),
  });
}

export function layer(
  config: RelayClientTracingConfig | null,
  resource: RelayClientTracingResource,
  options?: {
    readonly isEnabled?: (environmentId: string | undefined) => boolean;
    /** A stable token for a continuous consent period; revoked tokens must never be reused. */
    readonly getConsent?: (environmentId: string | undefined) => boolean | string;
  },
): Layer.Layer<never, never, HttpClient.HttpClient> {
  if (config === null || !allowsRelayTraceDestination(config.tracesUrl)) {
    return Layer.succeed(RelayClientTracer, Option.none());
  }

  const getConsent = options?.getConsent ?? options?.isEnabled ?? (() => true);
  const layerTransport = Layer.effectContext(
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      const serialization = yield* OtlpSerialization.OtlpSerialization;
      // Keep attribution with the batch through retries, without exporting internal IDs or
      // retaining a separate span-ID registry after the exporter drops a batch.
      const batches = new WeakMap<HttpBody.HttpBody, OtlpTracer.TraceData>();
      const guardedClient = client.pipe(
        HttpClient.transform((response, request) =>
          Effect.suspend(() => {
            const data = batches.get(request.body);
            if (data === undefined) return response;
            const filtered: OtlpTracer.TraceData = {
              resourceSpans: data.resourceSpans.map((resource) => ({
                ...resource,
                scopeSpans: resource.scopeSpans.map((scope) => ({
                  ...scope,
                  spans: scope.spans
                    .filter((span) => {
                      const environment = span.attributes.find(
                        (attribute) => attribute.key === ENVIRONMENT_ATTRIBUTE,
                      );
                      const consent = getConsent(environment?.value.stringValue ?? undefined);
                      const grant = span.attributes.find(
                        (attribute) => attribute.key === GRANT_ATTRIBUTE,
                      );
                      return (
                        consent !== false &&
                        (typeof consent === "string"
                          ? grant?.value.stringValue === consent
                          : grant === undefined)
                      );
                    })
                    .map((span) => ({
                      ...span,
                      attributes: span.attributes.filter(
                        (attribute) =>
                          attribute.key !== ENVIRONMENT_ATTRIBUTE &&
                          attribute.key !== GRANT_ATTRIBUTE,
                      ),
                    })),
                })),
              })),
            };
            if (
              !filtered.resourceSpans.some((resource) =>
                resource.scopeSpans.some((scope) => scope.spans.length > 0),
              )
            ) {
              return Effect.succeed(
                HttpClientResponse.fromWeb(request, new Response(null, { status: 200 })),
              );
            }
            return client.execute(
              HttpClientRequest.setBody(request, serialization.traces(filtered)),
            );
          }),
        ),
      );
      return Context.make(HttpClient.HttpClient, guardedClient).pipe(
        Context.add(OtlpSerialization.OtlpSerialization, {
          ...serialization,
          traces(data) {
            const body = serialization.traces({ resourceSpans: [] });
            batches.set(body, data);
            return body;
          },
        }),
      );
    }),
  ).pipe(Layer.provide(OtlpSerialization.layerJson));

  const layerTracer = OtlpTracer.layer({
    url: config.tracesUrl,
    headers: {
      Authorization: `Bearer ${config.tracesToken}`,
      "X-Axiom-Dataset": config.tracesDataset,
    },
    resource: {
      serviceName: resource.serviceName,
      serviceVersion: resource.serviceVersion,
      attributes: {
        "service.namespace": "t3code",
        "service.instance.id": resource.serviceInstanceId,
        "service.runtime": resource.runtime,
        "t3code.component": resource.component ?? "relay-client",
        "t3code.client.surface": resource.client,
        ...resource.attributes,
      },
    },
  }).pipe(
    Layer.provide(layerTransport),
    // The operator's OTEL_RESOURCE_ATTRIBUTES belong only to their own receiver.
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord({}))),
  );

  const layerExporter = Layer.effect(
    RelayClientTracer,
    Tracer.Tracer.pipe(Effect.map(nonInterferingTracer), Effect.asSome),
  ).pipe(Layer.provide(layerTracer));
  return options?.isEnabled || options?.getConsent
    ? Layer.merge(layerExporter, Layer.succeed(RelayTraceConsent, getConsent))
    : layerExporter;
}
