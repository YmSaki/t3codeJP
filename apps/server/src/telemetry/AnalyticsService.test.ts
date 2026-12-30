import type { ManagedPolicyDocument } from "@t3tools/contracts/managedPolicy";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import * as NetAddress from "effect/net/NetAddress";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as FileSystem from "effect/FileSystem";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { hashTelemetryId } from "@t3tools/shared/telemetryId";

import { isTelemetrySending, type ServerTelemetryStatus } from "@t3tools/contracts/server";

import * as ServerConfig from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import { getTelemetryIdentity } from "./Identify.ts";
import * as AnalyticsService from "./AnalyticsService.ts";

interface RecordedBatchRequest {
  readonly path: string;
  readonly body: {
    readonly batch?: ReadonlyArray<{
      readonly event?: string;
      readonly properties?: {
        readonly index?: number;
        readonly clientType?: string;
        readonly serverOs?: string;
        readonly serverArch?: string;
        readonly serverAppVersion?: string;
        readonly serverMode?: string;
        readonly t3CodeVersion?: string;
      };
    }>;
  } | null;
}

interface RecordedBatchBody {
  readonly batch: ReadonlyArray<{
    readonly event?: string;
    readonly properties?: {
      readonly index?: number;
      readonly clientType?: string;
      readonly serverOs?: string;
      readonly serverArch?: string;
      readonly serverAppVersion?: string;
      readonly serverMode?: string;
      readonly t3CodeVersion?: string;
    };
  }>;
}

const SentBatch = Schema.fromJsonString(
  Schema.Struct({
    batch: Schema.Array(
      Schema.Struct({
        uuid: Schema.String,
        event: Schema.String,
        distinct_id: Schema.String,
        properties: Schema.Struct({
          telemetryChannel: Schema.String,
          installId: Schema.optionalKey(Schema.String),
          ownerSource: Schema.optionalKey(Schema.String),
          observedBy: Schema.optionalKey(Schema.String),
        }),
      }),
    ),
  }),
);
const decodeSentBatch = Schema.decodeEffect(SentBatch);
type SentEvent = (typeof SentBatch.Type)["batch"][number];
type Respond = (
  request: HttpClientRequest.HttpClientRequest,
) => Effect.Effect<HttpClientResponse.HttpClientResponse, HttpClientError.HttpClientError>;

const respondWithStatus =
  (status: number): Respond =>
  (request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status })));

/**
 * Answers 503 for `minutes` after the first send, then 204. `answers` holds each
 * answer with its time in ms after the first send (the test clock runs on across tests).
 */
const failingFor = (minutes: number) => {
  const answers: Array<{ readonly at: number; readonly status: number }> = [];
  let firstSend: number | undefined;
  const respond: Respond = (request) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) => {
      firstSend ??= now;
      const at = now - firstSend;
      const status = at < minutes * 60_000 ? 503 : 204;
      answers.push({ at, status });
      return respondWithStatus(status)(request);
    });
  return { respond, answers };
};

const recordTwentyEvents = Effect.gen(function* () {
  const analytics = yield* AnalyticsService.AnalyticsService;
  for (let index = 0; index < 20; index += 1) {
    yield* analytics.record("test.retry", { index });
  }
});

const analyticsLayerWith = (
  client: HttpClient.HttpClient,
  policy?: ManagedPolicyDocument,
  env?: Readonly<Record<string, string | boolean | undefined>>,
) =>
  AnalyticsService.layer.pipe(
    Layer.provideMerge(
      ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "t3-telemetry-retry-" }),
    ),
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          T3CODE_TELEMETRY_ENABLED: true,
          T3CODE_POSTHOG_KEY: "phc_test_key",
          T3CODE_POSTHOG_HOST: "http://localhost",
          ...env,
        }),
      ),
    ),
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(HostProcess.Platform, "win32"),
        Layer.succeed(HostProcess.Architecture, "x64"),
        Layer.succeed(HttpClient.HttpClient, client),
        ManagedPolicy.layerTest(policy),
      ),
    ),
  );

/**
 * Runs `record` (20 events by default), then lets `minutes` of background
 * flushes run against a client that answers every send with `respond`.
 * Returns the sent batches.
 */
const sendFor = (
  minutes: number,
  respond: Respond,
  record: Effect.Effect<
    void,
    never,
    AnalyticsService.AnalyticsService | Effect.Services<typeof getTelemetryIdentity>
  > = recordTwentyEvents,
  policy?: ManagedPolicyDocument,
) =>
  Effect.gen(function* () {
    const batches: Array<ReadonlyArray<SentEvent>> = [];
    const client = HttpClient.make((request) =>
      Effect.gen(function* () {
        if (request.body._tag === "Uint8Array") {
          const body = yield* decodeSentBatch(new TextDecoder().decode(request.body.body)).pipe(
            Effect.orDie,
          );
          batches.push(body.batch);
        }
        return yield* respond(request);
      }),
    );
    const runtimeLayer = analyticsLayerWith(client, policy);

    yield* Effect.gen(function* () {
      yield* record;
      for (let second = 0; second < minutes * 60; second += 1) {
        yield* TestClock.adjust("1 second");
      }
    }).pipe(Effect.provide(runtimeLayer));
    return batches;
  });

const testLayer = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  Layer.succeed(HostProcess.Environment, {}),
);

it.layer(testLayer)("AnalyticsService test", (it) => {
  it.effect("waits for desktop shell consent and honors a late telemetry opt-out", () =>
    Effect.gen(function* () {
      const env: NodeJS.ProcessEnv = { T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING: "1" };
      const batches = yield* sendFor(
        0,
        respondWithStatus(204),
        Effect.gen(function* () {
          const analytics = yield* AnalyticsService.AnalyticsService;
          yield* analytics.record("test.before-discovery");
          yield* analytics.flush;
          env.T3CODE_TELEMETRY_ENABLED = "false";
          delete env.T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING;
          yield* analytics.record("test.opted-out");
          yield* analytics.flush;
          env.T3CODE_TELEMETRY_ENABLED = "true";
          env.DO_NOT_TRACK = "1";
          yield* analytics.record("test.denied-by-shell");
          yield* analytics.flush;
          delete env.DO_NOT_TRACK;
          yield* analytics.record("agent.feedback", { trace: "private conversation" });
          yield* analytics.record("test.allowed");
          yield* analytics.flush;
        }),
      ).pipe(Effect.provideService(HostProcess.Environment, env));
      assert.deepEqual(
        batches.flat().map((event) => event.event),
        ["test.allowed"],
      );
    }),
  );

  it.effect("client owner reports cannot use up the server's owner cap", () =>
    Effect.gen(function* () {
      const batches = yield* sendFor(
        10,
        respondWithStatus(204),
        Effect.gen(function* () {
          const analytics = yield* AnalyticsService.AnalyticsService;
          yield* analytics.recordOwners(
            Effect.succeed(
              Array.from({ length: 1_001 }, (_, index) => ({
                source: "device" as const,
                ownerId: index.toString(16).padStart(64, "0"),
              })),
            ),
            "client",
          );
          // The event buffer also holds 1,000, so send the client events first.
          yield* analytics.flush;
          yield* analytics.recordOwners(
            Effect.succeed([{ source: "connect", ownerId: "a".repeat(64) }]),
            "server",
          );
        }),
      );
      const owners = batches.flat().map((event) => event.properties.observedBy);

      assert.equal(owners.filter((observedBy) => observedBy === "client").length, 1_000);
      assert.equal(owners.filter((observedBy) => observedBy === "server").length, 1);
    }),
  );

  it.effect.each([
    { install: "a new install", existingAnonymousId: undefined },
    { install: "an existing install", existingAnonymousId: "existing-anonymous-id" },
  ])(
    "keeps no identity or owners while off and records only later observations in $install",
    ({ existingAnonymousId }) =>
      Effect.gen(function* () {
        const batches: Array<ReadonlyArray<SentEvent>> = [];
        const client = HttpClient.make((request) =>
          Effect.gen(function* () {
            if (request.body._tag === "Uint8Array") {
              const body = yield* decodeSentBatch(new TextDecoder().decode(request.body.body)).pipe(
                Effect.orDie,
              );
              batches.push(body.batch);
            }
            return yield* respondWithStatus(204)(request);
          }),
        );
        let ownerReads = 0;
        const owners = Effect.sync(() => {
          ownerReads += 1;
          return [{ source: "connect", ownerId: "a".repeat(64) }] as const;
        });

        yield* Effect.gen(function* () {
          const config = yield* ServerConfig.ServerConfig;
          const fileSystem = yield* FileSystem.FileSystem;
          const settings = yield* ServerSettings.ServerSettingsService;
          if (existingAnonymousId !== undefined) {
            yield* fileSystem.writeFileString(config.anonymousIdPath, existingAnonymousId);
          }
          const analytics = yield* AnalyticsService.make;

          yield* analytics.recordOwners(owners, "server");
          yield* analytics.record("test.off");
          yield* analytics.flush;
          assert.equal(ownerReads, 0);
          assert.equal(
            yield* fileSystem.exists(config.anonymousIdPath),
            existingAnonymousId !== undefined,
          );

          yield* settings.updateSettings({ telemetryEnabled: true });
          const acquiring = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const pending = yield* analytics
            .recordOwners(
              Effect.gen(function* () {
                yield* Deferred.succeed(acquiring, undefined);
                yield* Deferred.await(release);
                return yield* owners;
              }),
              "server",
            )
            .pipe(Effect.forkChild);
          yield* Deferred.await(acquiring);
          yield* settings.updateSettings({ telemetryEnabled: false });
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(pending);
          yield* analytics.flush;
          assert.deepEqual(batches, []);

          yield* settings.updateSettings({ telemetryEnabled: true });
          yield* Effect.all(
            [analytics.recordOwners(owners, "server"), analytics.recordOwners(owners, "server")],
            { concurrency: "unbounded" },
          );
          yield* analytics.record("test.on");
          yield* analytics.flush;

          const anonymousId = yield* fileSystem.readFileString(config.anonymousIdPath);
          assert.equal(anonymousId, existingAnonymousId ?? anonymousId);
          const sent = batches.flat();
          assert.deepEqual(
            sent.map((event) => event.event),
            ["install.owner_observed", "test.on"],
          );
          assert.isTrue(sent.every((event) => event.distinct_id === hashTelemetryId(anonymousId)));
        }).pipe(
          Effect.scoped,
          Effect.provide(
            Layer.mergeAll(
              ServerConfig.ServerConfig.layerTest(process.cwd(), {
                prefix: "t3-telemetry-toggle-",
              }),
              ConfigProvider.layer(
                ConfigProvider.fromUnknown({
                  T3CODE_POSTHOG_KEY: "phc_test_key",
                  T3CODE_POSTHOG_HOST: "http://localhost",
                }),
              ),
              Layer.succeed(HostProcess.Platform, "win32"),
              Layer.succeed(HostProcess.Architecture, "x64"),
              Layer.succeed(HttpClient.HttpClient, client),
              ManagedPolicy.layerTest(),
              // Defaults stand in for settings saved before the telemetry key existed.
              ServerSettings.ServerSettingsService.layerTest(),
            ),
          ),
          Effect.provideService(HostProcess.Environment, {}),
        );
      }),
  );

  it.effect("keeps a failed batch through a 20-minute outage and sends it once after", () =>
    Effect.gen(function* () {
      const ingest = failingFor(20);
      const batches = yield* sendFor(40, ingest.respond);
      const statuses = ingest.answers.map(({ status }) => status);
      assert.equal(statuses.at(-1), 204);
      assert.equal(statuses.filter((status) => status === 204).length, 1);
      const sentUuids = new Set(batches.map((batch) => batch.map(({ uuid }) => uuid).join()));
      assert.equal(sentUuids.size, 1);
      assert.equal(batches[0]?.length, 20);
    }),
  );

  it.effect("does not forward an analytics batch through a redirect", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const paths: Array<string> = [];
        const server = yield* HttpServer.HttpServer;
        yield* server.serve(
          Effect.gen(function* () {
            const request = yield* HttpServerRequest.HttpServerRequest;
            yield* request.text;
            paths.push(request.url);
            return request.url === "/batch/"
              ? HttpServerResponse.redirect("/other", { status: 307 })
              : HttpServerResponse.empty({ status: 204 });
          }),
        );
        if (!NetAddress.isInetAddress(server.address)) {
          return yield* Effect.die(new Error("Expected a TCP address"));
        }
        const client = yield* HttpClient.HttpClient.pipe(Effect.provide(FetchHttpClient.layer));
        yield* Effect.gen(function* () {
          const analytics = yield* AnalyticsService.AnalyticsService;
          yield* analytics.record("test.redirect");
        }).pipe(
          Effect.provide(
            analyticsLayerWith(client, undefined, {
              T3CODE_POSTHOG_HOST: `http://127.0.0.1:${server.address.port}`,
            }),
          ),
        );
        assert.deepEqual(paths, ["/batch/"]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("drops a batch that keeps failing for 30 minutes", () =>
    Effect.gen(function* () {
      const ingest = failingFor(Infinity);
      yield* sendFor(60, ingest.respond);
      const lastSend = ingest.answers.at(-1)?.at ?? 0;
      assert.isAtLeast(lastSend, 30 * 60_000);
      assert.isBelow(lastSend, 36 * 60_000);
    }),
  );

  it.effect(
    "sends nothing when a managed policy turns telemetry off, despite the environment",
    () =>
      Effect.gen(function* () {
        const policy = { schemaVersion: 1, organization: "Example Corp" } as const;
        const allowed = yield* sendFor(1, respondWithStatus(204), recordTwentyEvents, {
          ...policy,
          limits: { telemetry: true },
        });
        assert.equal(allowed.length, 1);
        const denied = yield* sendFor(1, respondWithStatus(204), recordTwentyEvents, {
          ...policy,
          limits: { telemetry: false },
        });
        assert.deepEqual(denied, []);
      }),
  );

  it.effect("reports the status that decides whether events are sent", () =>
    Effect.gen(function* () {
      const deny: ManagedPolicyDocument = {
        schemaVersion: 1,
        organization: "Example Corp",
        limits: { telemetry: false },
      };
      const cases: ReadonlyArray<{
        readonly env: Readonly<Record<string, string | boolean | undefined>>;
        readonly host?: NodeJS.ProcessEnv;
        readonly saved: boolean;
        readonly policy?: ManagedPolicyDocument;
        readonly status: ServerTelemetryStatus;
        readonly sent: boolean;
      }> = [
        {
          env: { T3CODE_TELEMETRY_ENABLED: undefined },
          host: { GITHUB_ACTIONS: "true" },
          saved: true,
          status: { source: "environment", enabled: false, recipientHost: "localhost" },
          sent: false,
        },
        {
          env: { T3CODE_TELEMETRY_ENABLED: true },
          host: { CI: "1", DO_NOT_TRACK: "yes" },
          saved: true,
          status: { source: "environment", enabled: false, recipientHost: "localhost" },
          sent: false,
        },
        {
          env: { T3CODE_TELEMETRY_ENABLED: true },
          host: { CI: "1" },
          saved: false,
          status: { source: "environment", enabled: true, recipientHost: "localhost" },
          sent: true,
        },
        {
          env: { T3CODE_TELEMETRY_ENABLED: undefined },
          saved: true,
          status: { source: "settings", recipientHost: "localhost" },
          sent: true,
        },
        {
          env: { T3CODE_TELEMETRY_ENABLED: undefined },
          saved: false,
          status: { source: "settings", recipientHost: "localhost" },
          sent: false,
        },
        {
          env: { T3CODE_TELEMETRY_ENABLED: false },
          saved: true,
          status: { source: "environment", enabled: false, recipientHost: "localhost" },
          sent: false,
        },
        {
          env: { T3CODE_TELEMETRY_ENABLED: true },
          saved: false,
          status: { source: "environment", enabled: true, recipientHost: "localhost" },
          sent: true,
        },
        {
          env: {
            T3CODE_POSTHOG_HOST: "https://user:secret@ingest.example.com:8443/proxy",
            T3CODE_TELEMETRY_OPERATOR: " Example Corp ",
            T3CODE_TELEMETRY_RETENTION: "30 days",
            T3CODE_TELEMETRY_TRANSFERS: "None",
          },
          saved: true,
          status: {
            source: "environment",
            enabled: true,
            recipientHost: "ingest.example.com:8443",
            recipientDetails: { operator: "Example Corp", retention: "30 days", transfers: "None" },
          },
          sent: true,
        },
        {
          env: {
            T3CODE_TELEMETRY_OPERATOR: "Example Corp",
            T3CODE_TELEMETRY_RETENTION: "30 days",
            T3CODE_TELEMETRY_TRANSFERS: "   ",
          },
          saved: false,
          status: { source: "environment", enabled: true, recipientHost: "localhost" },
          sent: true,
        },
        {
          env: {},
          saved: true,
          policy: deny,
          status: { source: "policy", recipientHost: "localhost" },
          sent: false,
        },
        {
          env: { T3CODE_POSTHOG_KEY: undefined },
          saved: true,
          status: { source: "unconfigured", recipientHost: "localhost" },
          sent: false,
        },
        {
          env: { T3CODE_POSTHOG_HOST: "https://Ingest.T3.Codes.:8443/path" },
          saved: true,
          status: { source: "unconfigured", recipientHost: null },
          sent: false,
        },
        {
          env: { T3CODE_POSTHOG_HOST: undefined },
          saved: true,
          status: { source: "unconfigured", recipientHost: null },
          sent: false,
        },
      ];
      for (const { env, saved, policy, status, sent, host } of cases) {
        let sends = 0;
        const client = HttpClient.make((request) => {
          sends += 1;
          return respondWithStatus(204)(request);
        });
        const reported = yield* Effect.gen(function* () {
          const analytics = yield* AnalyticsService.AnalyticsService;
          yield* analytics.record("test.status");
          yield* analytics.flush;
          return yield* analytics.status;
        }).pipe(
          Effect.provide(
            analyticsLayerWith(client, policy, env).pipe(
              Layer.provide(
                ServerSettings.ServerSettingsService.layerTest({ telemetryEnabled: saved }),
              ),
            ),
          ),
          Effect.provideService(HostProcess.Environment, host ?? {}),
        );
        assert.deepEqual(reported, status);
        assert.equal(sends > 0, sent, JSON.stringify(status));
        assert.equal(isTelemetrySending(reported, saved), sent, JSON.stringify(status));
      }
    }),
  );

  it.effect("reports WSL as a boolean without the user-defined distro name", () =>
    Effect.gen(function* () {
      const bodies: Array<string> = [];
      const client = HttpClient.make((request) => {
        if (request.body._tag === "Uint8Array") {
          bodies.push(new TextDecoder().decode(request.body.body));
        }
        return respondWithStatus(204)(request);
      });
      yield* Effect.gen(function* () {
        const analytics = yield* AnalyticsService.AnalyticsService;
        yield* analytics.record("test.wsl");
        yield* analytics.flush;
      }).pipe(
        Effect.provide(
          analyticsLayerWith(client, undefined, { WSL_DISTRO_NAME: "acme-secret-distro" }),
        ),
      );
      assert.equal(bodies.length, 1);
      assert.notInclude(bodies[0], "acme-secret-distro");
      assert.include(bodies[0], '"wsl":true');
    }),
  );

  it.effect(
    "disables analytics before acquiring delivery services for missing or invalid PostHog config",
    () =>
      Effect.gen(function* () {
        for (const env of [
          { T3CODE_POSTHOG_KEY: undefined },
          { T3CODE_POSTHOG_HOST: undefined },
          { T3CODE_POSTHOG_KEY: "" },
          { T3CODE_POSTHOG_HOST: " " },
          { T3CODE_POSTHOG_HOST: "https://t3.codes" },
          { T3CODE_POSTHOG_HOST: "file:///tmp/batch" },
          { T3CODE_POSTHOG_HOST: "invalid" },
        ]) {
          const make = AnalyticsService.make.pipe(
            Effect.provideService(
              ConfigProvider.ConfigProvider,
              ConfigProvider.fromUnknown({
                T3CODE_TELEMETRY_ENABLED: true,
                T3CODE_POSTHOG_KEY: "phc_test_key",
                T3CODE_POSTHOG_HOST: "http://localhost",
                ...env,
              }),
            ),
            Effect.scoped,
          );
          // Required delivery services are absent so a lookup fails before URL validation.
          const analytics = yield* Effect.updateContext(make, (_context: Context.Context<never>) =>
            Context.makeUnsafe<Effect.Services<typeof make>>(new Map()),
          );
          yield* analytics.record("test.unconfigured");
          yield* analytics.recordOwners(
            Effect.succeed([{ source: "connect", ownerId: "a".repeat(64) }]),
            "server",
          );
          yield* analytics.flush;
        }
      }),
  );

  it.effect("drops a batch the endpoint rejects without sending it again", () =>
    Effect.gen(function* () {
      const batches = yield* sendFor(10, respondWithStatus(400));
      assert.equal(batches.length, 1);
    }),
  );

  it.effect("shutdown stops waiting for a telemetry endpoint that never answers", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const context = yield* Layer.buildWithScope(
        analyticsLayerWith(HttpClient.make(() => Effect.never)),
        scope,
      );
      yield* recordTwentyEvents.pipe(Effect.provide(context));

      const shutdown = yield* Scope.close(scope, Exit.void).pipe(Effect.forkChild);
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(shutdown);
    }),
  );

  it.effect("flush drains all buffered events across multiple batches", () =>
    Effect.gen(function* () {
      const capturedRequests: Array<RecordedBatchRequest> = [];
      const layerServerConfig = ServerConfig.ServerConfig.layerTest(process.cwd(), {
        prefix: "t3-telemetry-base-",
      });

      const layerTelemetry = AnalyticsService.layer.pipe(Layer.provideMerge(layerServerConfig));
      const layerConfig = ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          T3CODE_TELEMETRY_ENABLED: true,
          T3CODE_POSTHOG_KEY: "phc_test_key",
          T3CODE_POSTHOG_HOST: "http://localhost",
          T3CODE_TELEMETRY_FLUSH_BATCH_SIZE: 20,
        }),
      );
      const layerBatchServer = HttpServer.serve(
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          if (request.method !== "POST") {
            return HttpServerResponse.empty({ status: 404 });
          }

          const payload = yield* request.json.pipe(
            Effect.map((body) => body as RecordedBatchRequest["body"]),
            Effect.orElseSucceed(() => null),
          );

          capturedRequests.push({ path: request.url, body: payload });

          return HttpServerResponse.jsonUnsafe({});
        }),
      );
      const layerRuntime = layerTelemetry.pipe(
        Layer.provide(layerConfig),
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(HostProcess.Platform, "linux"),
            Layer.succeed(HostProcess.Architecture, "arm64"),
            ManagedPolicy.layerTest(),
          ),
        ),
        Layer.provideMerge(NodeHttpServer.layerTest),
      );

      yield* Effect.gen(function* () {
        yield* Layer.launch(layerBatchServer).pipe(Effect.forkScoped);
        const { distinctId } = yield* getTelemetryIdentity;
        assert.equal(distinctId !== null, true);
        const analytics = yield* AnalyticsService.AnalyticsService;

        for (let index = 0; index < 45; index += 1) {
          yield* analytics.record("test.flush.drain", { index });
        }

        yield* analytics.flush;
      }).pipe(Effect.provide(layerRuntime));

      const batchRequests = capturedRequests.filter(
        (request): request is RecordedBatchRequest & { readonly body: RecordedBatchBody } =>
          Array.isArray(request.body?.batch),
      );
      assert.equal(batchRequests.length, 3);
      assert.equal(
        batchRequests.every(
          (request) => request.path.endsWith("/batch/") || request.path.endsWith("/batch"),
        ),
        true,
      );
      const deliveredIndexes = batchRequests.flatMap((request) =>
        request.body.batch
          .filter((event) => event.event === "test.flush.drain")
          .map((event) => event.properties?.index)
          .filter((index): index is number => typeof index === "number"),
      );

      const sorted = deliveredIndexes.toSorted((a, b) => a - b);
      assert.equal(sorted.length, 45);
      assert.deepEqual(
        sorted,
        Array.from({ length: 45 }, (_, index) => index),
      );
      assert.equal(
        batchRequests.every((request) =>
          request.body.batch.every((event) => event.properties?.clientType === "cli-web-client"),
        ),
        true,
      );
      assert.equal(
        batchRequests.every((request) =>
          request.body.batch.every(
            (event) =>
              event.properties?.serverOs === "Linux" &&
              event.properties.serverArch === "arm64" &&
              event.properties.serverAppVersion === event.properties.t3CodeVersion &&
              event.properties.serverMode === "web",
          ),
        ),
        true,
      );
    }),
  );

  it.effect("does not send batch requests when telemetry is disabled", () =>
    Effect.gen(function* () {
      const capturedPaths: Array<string> = [];
      const layerServerConfig = ServerConfig.ServerConfig.layerTest(process.cwd(), {
        prefix: "t3-telemetry-disabled-",
      });
      const layerTelemetry = AnalyticsService.layer.pipe(Layer.provideMerge(layerServerConfig));
      const layerConfig = ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          T3CODE_TELEMETRY_ENABLED: false,
          T3CODE_POSTHOG_KEY: "phc_test_key",
          T3CODE_POSTHOG_HOST: "http://localhost",
        }),
      );
      const layerBatchServer = HttpServer.serve(
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          capturedPaths.push(request.url);
          return HttpServerResponse.jsonUnsafe({});
        }),
      );
      const layerRuntime = layerTelemetry.pipe(
        Layer.provide(layerConfig),
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(HostProcess.Platform, "linux"),
            Layer.succeed(HostProcess.Architecture, "arm64"),
            ManagedPolicy.layerTest(),
          ),
        ),
        Layer.provideMerge(NodeHttpServer.layerTest),
      );

      yield* Effect.gen(function* () {
        yield* Layer.launch(layerBatchServer).pipe(Effect.forkScoped);
        const analytics = yield* AnalyticsService.AnalyticsService;
        yield* analytics.record("test.disabled", { index: 1 });
        yield* analytics.flush;
      }).pipe(Effect.provide(layerRuntime));

      assert.deepEqual(capturedPaths, []);
    }),
  );

  it.effect(
    "defaults to off when T3CODE_TELEMETRY_ENABLED is unset and settings opt-in is false",
    () =>
      Effect.gen(function* () {
        const capturedPaths: Array<string> = [];
        const layerServerConfig = ServerConfig.ServerConfig.layerTest(process.cwd(), {
          prefix: "t3-telemetry-default-off-",
        });
        const layerTelemetry = AnalyticsService.layer.pipe(Layer.provideMerge(layerServerConfig));
        const layerConfig = ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            T3CODE_POSTHOG_KEY: "phc_test_key",
            T3CODE_POSTHOG_HOST: "http://localhost",
          }),
        );
        const layerBatchServer = HttpServer.serve(
          Effect.gen(function* () {
            const request = yield* HttpServerRequest.HttpServerRequest;
            capturedPaths.push(request.url);
            return HttpServerResponse.jsonUnsafe({});
          }),
        );
        const layerRuntime = layerTelemetry.pipe(
          Layer.provide(layerConfig),
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(HostProcess.Platform, "linux"),
              Layer.succeed(HostProcess.Architecture, "arm64"),
              ManagedPolicy.layerTest(),
              ServerSettings.ServerSettingsService.layerTest({ telemetryEnabled: false }),
            ),
          ),
          Layer.provideMerge(NodeHttpServer.layerTest),
        );

        yield* Effect.gen(function* () {
          yield* Layer.launch(layerBatchServer).pipe(Effect.forkScoped);
          const analytics = yield* AnalyticsService.AnalyticsService;
          yield* analytics.record("test.default.off", { index: 1 });
          yield* analytics.flush;
        }).pipe(Effect.provide(layerRuntime));

        assert.deepEqual(capturedPaths, []);
      }),
  );

  it.effect("sends batch requests when ServerSettings.telemetryEnabled is true", () =>
    Effect.gen(function* () {
      const capturedPaths: Array<string> = [];
      const layerServerConfig = ServerConfig.ServerConfig.layerTest(process.cwd(), {
        prefix: "t3-telemetry-settings-on-",
      });
      const layerTelemetry = AnalyticsService.layer.pipe(Layer.provideMerge(layerServerConfig));
      const layerConfig = ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          T3CODE_POSTHOG_KEY: "phc_test_key",
          T3CODE_POSTHOG_HOST: "http://localhost",
        }),
      );
      const layerBatchServer = HttpServer.serve(
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          capturedPaths.push(request.url);
          return HttpServerResponse.jsonUnsafe({});
        }),
      );
      const layerRuntime = layerTelemetry.pipe(
        Layer.provide(layerConfig),
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(HostProcess.Platform, "linux"),
            Layer.succeed(HostProcess.Architecture, "arm64"),
            ManagedPolicy.layerTest(),
            ServerSettings.ServerSettingsService.layerTest({ telemetryEnabled: true }),
          ),
        ),
        Layer.provideMerge(NodeHttpServer.layerTest),
      );

      yield* Effect.gen(function* () {
        yield* Layer.launch(layerBatchServer).pipe(Effect.forkScoped);
        const analytics = yield* AnalyticsService.AnalyticsService;
        yield* analytics.record("test.settings.on", { index: 1 });
        yield* analytics.flush;
      }).pipe(Effect.provide(layerRuntime));

      assert.equal(capturedPaths.length, 1);
    }),
  );
});
