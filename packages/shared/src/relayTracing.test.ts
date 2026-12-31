import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Tracer from "effect/Tracer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { vi } from "vite-plus/test";

import {
  layer,
  nonInterferingTracer,
  RelayClientTracer,
  RelayTraceConsent,
  withEnvironmentRelayClientTracing,
  withLocalTracing,
  withRelayClientTracing,
} from "./relayTracing.ts";

function collectingTracer(spans: Array<string>): Tracer.Tracer {
  return Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      const end = span.end.bind(span);
      span.end = (endTime, exit) => {
        end(endTime, exit);
        spans.push(span.name);
      };
      return span;
    },
  });
}

describe("withRelayClientTracing", () => {
  it.effect("uses the product tracer only for relay operations", () =>
    Effect.gen(function* () {
      const userSpans: Array<string> = [];
      const productSpans: Array<string> = [];
      const userTracer = collectingTracer(userSpans);
      const productTracer = collectingTracer(productSpans);

      yield* Effect.void.pipe(Effect.withSpan("user.operation"), Effect.withTracer(userTracer));
      yield* Effect.void.pipe(
        Effect.withSpan("relay.operation"),
        withRelayClientTracing,
        Effect.provideService(RelayClientTracer, Option.some(productTracer)),
        Effect.withTracer(userTracer),
      );

      expect(userSpans).toEqual(["user.operation"]);
      expect(productSpans).toEqual(["relay.operation"]);
    }),
  );

  it.effect("exports each environment's relay spans only under that environment's consent", () =>
    Effect.gen(function* () {
      const productSpans: Array<string> = [];
      const relay = (name: string, environmentId?: string) =>
        Effect.void.pipe(
          Effect.withSpan(name),
          environmentId === undefined
            ? withRelayClientTracing
            : withEnvironmentRelayClientTracing(environmentId),
        );

      yield* Effect.all([
        relay("relay.account"),
        relay("relay.consenting", "consenting"),
        relay("relay.refusing", "refusing"),
        // Account-level relay work nested in a refusing environment's operation stays local.
        relay("relay.refusing.nested").pipe(withEnvironmentRelayClientTracing("refusing")),
      ]).pipe(
        Effect.provideService(RelayClientTracer, Option.some(collectingTracer(productSpans))),
        Effect.provideService(RelayTraceConsent, (environmentId) => environmentId !== "refusing"),
      );

      expect(productSpans).toEqual(["relay.account", "relay.consenting"]);
    }),
  );
});

describe("nonInterferingTracer", () => {
  it.effect("exports failures without their messages or stack frames", () =>
    Effect.gen(function* () {
      const exits: Array<Exit.Exit<unknown, unknown>> = [];
      const delegate = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (endTime, exit) => {
            end(endTime, exit);
            exits.push(exit);
          };
          return span;
        },
      });
      const cause = Object.assign(new Error("connect ECONNREFUSED studio-mac.local"), {
        name: "SocketError\n    at connect (/home/alice/app.js:7:2)",
        stack:
          "SocketError\n    at inner (/Users/bob/project/cause.ts:12:3)\n    at connect (<anonymous>)",
      });
      const failure = Object.assign(
        new Error("studio-mac could not establish a WebSocket connection.", { cause }),
        {
          name: "ConnectionTransientError",
          stack: "ConnectionTransientError\n    at outer (/var/app/server/outer.ts:99:1)",
        },
      );

      yield* Effect.fail(failure).pipe(
        Effect.withSpan("relay.connection.attempt"),
        Effect.withTracer(nonInterferingTracer(delegate)),
        Effect.ignore,
      );

      const exit = exits[0];
      if (exit === undefined || !Exit.isFailure(exit)) throw new Error("expected a failed span");
      const exported = Cause.prettyErrors(exit.cause, { includeCauseInStack: true });
      expect(exported.map((error) => error.name)).toEqual(["ConnectionTransientError"]);
      const text = exported.map((error) => `${error.message}\n${error.stack}`).join("\n");
      expect(text).toContain("Caused by: Error");
      expect(text).not.toContain("studio-mac");
      expect(text).not.toContain("/home/alice");
      expect(text).not.toContain("/Users/bob");
      expect(text).not.toContain("/var/app");
      expect(text).not.toContain("relayTracing.test");
      expect(text).not.toMatch(/^\s*at\s+/m);
    }),
  );
});

it.effect.each([
  { tracesUrl: "https://traces.example.com", enabledAtFlush: true, expected: 1 },
  { tracesUrl: "https://traces.example.com", enabledAtFlush: false, expected: 0 },
  { tracesUrl: "invalid", enabledAtFlush: true, expected: 0 },
  { tracesUrl: "http://traces.example.com", enabledAtFlush: true, expected: 0 },
  { tracesUrl: "https://t3.codes/v1/traces", enabledAtFlush: true, expected: 0 },
  { tracesUrl: "https://RELAY.T3.CODES.:8443/v1/traces", enabledAtFlush: true, expected: 0 },
  { tracesUrl: "https://t3.codes.example.com/v1/traces", enabledAtFlush: true, expected: 1 },
])("relay export to $tracesUrl ($enabledAtFlush)", ({ tracesUrl, enabledAtFlush, expected }) => {
  const fetchFn = vi.fn<typeof fetch>(async () => new Response(null, { status: 202 }));
  let enabled = true;
  return Effect.logWarning("private error detail").pipe(
    Effect.withSpan("relay.request", {
      attributes: {
        "url.full": "http://studio-mac.local:3773/api/threads?cursor=secret",
        "url.path": "/api/threads",
        "url.query": "cursor=secret",
        "server.address": "studio-mac.local",
        "server.port": 3773,
      },
    }),
    withRelayClientTracing,
    Effect.andThen(Effect.sync(() => (enabled = enabledAtFlush))),
    Layer.effectDiscard,
    Layer.provide(
      layer(
        { tracesUrl, tracesDataset: "relay", tracesToken: "token" },
        { serviceName: "t3code-test", runtime: "node", serviceInstanceId: "id", client: "test" },
        { isEnabled: () => enabled },
      ),
    ),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetchFn)),
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnvRecord({ OTEL_RESOURCE_ATTRIBUTES: "host.name=private-host" }),
      ),
    ),
    Layer.build,
    Effect.scoped,
    Effect.andThen(
      Effect.sync(() => {
        expect(fetchFn).toHaveBeenCalledTimes(expected);
        if (!expected) return;
        const sent = new TextDecoder().decode(fetchFn.mock.calls[0]?.[1]?.body as Uint8Array);
        expect(sent).toContain("/api/threads");
        expect(sent).not.toMatch(
          /studio-mac|cursor=secret|server\.port|private error detail|private-host/,
        );
      }),
    ),
  );
});

describe("withLocalTracing", () => {
  it.effect("keeps local work inside a relay span off the product tracer", () =>
    Effect.gen(function* () {
      const localSpans: Array<string> = [];
      const productSpans: Array<string> = [];
      const localTracer = collectingTracer(localSpans);
      const productTracer = collectingTracer(productSpans);

      yield* Effect.void.pipe(
        Effect.withSpan("relay.connection.nested"),
        Effect.andThen(
          Effect.void.pipe(
            Effect.withSpan("sql.execute"),
            Effect.withSpan("ServerSecretStore.get"),
            withLocalTracing,
          ),
        ),
        Effect.withSpan("environment.orchestration.threadSnapshot"),
        withRelayClientTracing,
        Effect.provideService(RelayClientTracer, Option.some(productTracer)),
        Effect.withTracer(localTracer),
      );

      expect(productSpans).toEqual([
        "relay.connection.nested",
        "environment.orchestration.threadSnapshot",
      ]);
      expect(localSpans).toEqual(["sql.execute", "ServerSecretStore.get"]);
    }),
  );
});
