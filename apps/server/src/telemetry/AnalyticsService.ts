import { blocksTelemetry } from "@t3tools/shared/otelEnvironment";
import { allowsTelemetryDestination } from "@t3tools/shared/productConfig";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type { ClientOs } from "@t3tools/contracts/baseSchemas";
import {
  isTelemetrySending,
  type ServerTelemetryStatus,
  TelemetryRecipientDetails,
} from "@t3tools/contracts/server";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Function from "effect/Function";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerConfig from "../config.ts";
import { telemetryHttpClient } from "../observability/TelemetryHttpClient.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import { getTelemetryIdentity, type TelemetryOwner } from "./Identify.ts";
import { resolveTelemetryStatus } from "./telemetryStatus.core.ts";
import {
  enqueueEvent,
  type BufferedAnalyticsEvent,
  type BufferState,
  type OwnerObservation,
} from "./analyticsBuffer.core.ts";

interface DeliveryState {
  readonly failedBatch: ReadonlyArray<BufferedAnalyticsEvent>;
  readonly batchAttempts: number;
  readonly firstFailedAt: number;
  readonly failures: number;
  readonly retryAt: number;
}

// Retry delays shorter than this still wait for the next background check.
const FLUSH_INTERVAL_MS = 10_000;
// A hung send would hold the flush lock for the next background flush.
const SEND_TIMEOUT = "10 seconds";
// Quit and restart wait for this flush; events it cannot send in time are dropped.
const SHUTDOWN_FLUSH_TIMEOUT = "1 second";
// A failed batch is tried again until it has failed for this long. Ingest answers 503 when it
// cannot store a batch, and a broken Cloudflare location can take about 5 minutes to fail over.
// The waiting batch holds newer events back; `maxBufferedEvents` bounds them meanwhile.
const MAX_BATCH_RETRY_MS = 30 * 60_000;
const RETRY_BASE_DELAY_MS = 2_000;
const RETRY_MAX_DELAY_MS = 300_000;
// These statuses reject the batch itself; unlike 408/429, retrying cannot help.
const REJECTED_BATCH_STATUSES = new Set([400, 401, 413]);

/** `random` is in [0, 1). */
function retryDelayMs(failures: number, random: number): number {
  const ceiling = Math.min(RETRY_MAX_DELAY_MS, RETRY_BASE_DELAY_MS * 2 ** (failures - 1));
  return Math.round(ceiling / 2 + (ceiling / 2) * random);
}

const nonEmptyString = (name: string) =>
  Config.String(name).pipe(
    Config.option,
    Config.map(Option.filter((value) => value.trim() !== "")),
  );

const decodeRecipientDetails = Schema.decodeUnknownOption(TelemetryRecipientDetails);

// No built-in destination: an unconfigured fork must never fall back to upstream ingest.
const TelemetryEnvConfig = Config.all({
  posthogKey: nonEmptyString("T3CODE_POSTHOG_KEY"),
  posthogHost: nonEmptyString("T3CODE_POSTHOG_HOST").pipe(
    Config.map(Option.filter(allowsTelemetryDestination)),
  ),
  operator: Config.String("T3CODE_TELEMETRY_OPERATOR").pipe(Config.option),
  retention: Config.String("T3CODE_TELEMETRY_RETENTION").pipe(Config.option),
  transfers: Config.String("T3CODE_TELEMETRY_TRANSFERS").pipe(Config.option),
  enabled: Config.Boolean("T3CODE_TELEMETRY_ENABLED").pipe(Config.option),
  flushBatchSize: Config.Number("T3CODE_TELEMETRY_FLUSH_BATCH_SIZE").pipe(Config.withDefault(20)),
  maxBufferedEvents: Config.Number("T3CODE_TELEMETRY_MAX_BUFFERED_EVENTS").pipe(
    Config.withDefault(1_000),
  ),
  wslDistroName: Config.String("WSL_DISTRO_NAME").pipe(Config.option),
});

export class AnalyticsService extends Context.Service<
  AnalyticsService,
  {
    readonly record: (
      event: string,
      properties?: Readonly<Record<string, unknown>>,
    ) => Effect.Effect<void>;

    readonly flush: Effect.Effect<void>;

    /** What decides delivery right now; `isTelemetrySending` adds the saved preference. */
    readonly status: Effect.Effect<ServerTelemetryStatus>;

    /**
     * Records `install.owner_observed` for each owner of this install that the
     * server read itself or a connecting client reported. Each owner is sent once
     * per server process, so reconnects and repeated reads are free. `owners` runs
     * only while telemetry is on, so nothing is read or remembered while it is off.
     */
    readonly recordOwners: <R>(
      owners: Effect.Effect<ReadonlyArray<TelemetryOwner>, never, R>,
      observedBy: "server" | "client",
    ) => Effect.Effect<void, never, R>;
  }
>()("t3/telemetry/AnalyticsService") {}

function serverOsFromNodePlatform(platform: string): ClientOs {
  switch (platform) {
    case "darwin":
      return "macOS";
    case "win32":
      return "Windows";
    case "linux":
      return "Linux";
    case "android":
      return "Android";
    default:
      return "other";
  }
}

/** @public */
export const make = Effect.gen(function* () {
  const telemetryConfig = yield* TelemetryEnvConfig;
  // Every client receives the status, so it carries the host, never a path or credentials.
  const recipientHost = Option.match(telemetryConfig.posthogHost, {
    onNone: () => null,
    onSome: (value) => new URL(value).host,
  });
  const details = decodeRecipientDetails({
    operator: Option.getOrUndefined(telemetryConfig.operator),
    retention: Option.getOrUndefined(telemetryConfig.retention),
    transfers: Option.getOrUndefined(telemetryConfig.transfers),
  });
  const recipient = {
    recipientHost,
    ...(recipientHost && Option.isSome(details) ? { recipientDetails: details.value } : {}),
  };
  if (Option.isNone(telemetryConfig.posthogKey) || Option.isNone(telemetryConfig.posthogHost)) {
    yield* Effect.logInfo(
      "Telemetry disabled: T3CODE_POSTHOG_KEY or T3CODE_POSTHOG_HOST is missing or invalid",
    );
    return AnalyticsService.of({
      record: Function.constant(Effect.void),
      flush: Effect.void,
      status: Effect.succeed({ source: "unconfigured", ...recipient }),
      recordOwners: Function.constant(Effect.void),
    });
  }
  const posthogKey = telemetryConfig.posthogKey.value;
  const posthogHost = telemetryConfig.posthogHost.value;
  const hostEnvironment = yield* HostProcess.Environment;
  const serverSettingsService = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const startedBeforeShellDiscovery =
    hostEnvironment.T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING === "1";
  const policyAllows =
    ManagedPolicy.deniedBy(yield* ManagedPolicy.ManagedPolicy, "telemetry") === undefined;
  const isServerSettingsTelemetryEnabled = Effect.gen(function* () {
    if (Option.isNone(serverSettingsService)) return false;
    return yield* serverSettingsService.value.getSettings.pipe(
      Effect.map((settings) => settings.telemetryEnabled),
      Effect.orElseSucceed(() => false),
    );
  });
  const status = Effect.gen(function* () {
    const preference = hostEnvironment.T3CODE_TELEMETRY_ENABLED;
    const startupPreference = Option.getOrUndefined(telemetryConfig.enabled);
    const resolved = resolveTelemetryStatus({
      policyAllows,
      startupPreference,
      environmentBlocks: blocksTelemetry(hostEnvironment, startupPreference),
      startedBeforeShellDiscovery,
      shellDiscoveryPending: hostEnvironment.T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING === "1",
      currentPreference:
        preference === undefined
          ? undefined
          : yield* Config.Boolean("T3CODE_TELEMETRY_ENABLED").pipe(
              Config.withDefault(false),
              Effect.provideService(
                ConfigProvider.ConfigProvider,
                ConfigProvider.fromEnv({ env: { T3CODE_TELEMETRY_ENABLED: preference } }),
              ),
              Effect.orElseSucceed(() => false),
            ),
    });
    return { ...resolved, ...recipient };
  });
  const telemetryEnabled = Effect.gen(function* () {
    const current = yield* status;
    return isTelemetrySending(
      current,
      current.source === "settings" && (yield* isServerSettingsTelemetryEnabled),
    );
  });
  const httpClient = yield* telemetryHttpClient;
  const serverConfig = yield* ServerConfig.ServerConfig;
  // Resolved on first use while telemetry is on, so an opted-out install never creates its id.
  const telemetryIdentity = yield* Effect.cached(
    Effect.provideContext(
      getTelemetryIdentity,
      yield* Effect.context<Effect.Services<typeof getTelemetryIdentity>>(),
    ),
  );
  const crypto = yield* SecureRandom.SecureRandom;
  const bufferRef = yield* Ref.make<BufferState>({
    events: [],
    owners: { server: new Set(), client: new Set() },
  });
  const deliveryRef = yield* Ref.make<DeliveryState>({
    failedBatch: [],
    batchAttempts: 0,
    firstFailedAt: 0,
    failures: 0,
    retryAt: 0,
  });
  // The background flush and the shutdown flush must not send the same batch at once.
  const flushLock = yield* Semaphore.make(1);
  const clientType = serverConfig.mode === "desktop" ? "desktop-app" : "cli-web-client";
  const hostPlatform = yield* HostProcess.Platform;
  const hostArchitecture = yield* HostProcess.Architecture;

  const enqueueBufferedEvent = (
    uuid: string,
    event: string,
    properties?: Readonly<Record<string, unknown>>,
    owner?: OwnerObservation,
  ) =>
    Effect.flatMap(DateTime.now, (now) =>
      Ref.modify(bufferRef, (current) =>
        enqueueEvent(
          current,
          {
            uuid,
            event,
            ...(properties ? { properties } : {}),
            capturedAt: DateTime.formatIso(now),
          },
          telemetryConfig.maxBufferedEvents,
          owner,
        ),
      ),
    );

  const sendBatch = Effect.fn("AnalyticsService.sendBatch")(function* (
    events: ReadonlyArray<BufferedAnalyticsEvent>,
  ) {
    if (!(yield* telemetryEnabled)) return;
    const { distinctId, installId } = yield* telemetryIdentity;
    if (!distinctId) return;

    const payload = {
      api_key: posthogKey,
      batch: events.map((event) => ({
        uuid: event.uuid,
        event: event.event,
        distinct_id: distinctId,
        properties: {
          ...event.properties,
          ...(installId === null ? {} : { installId }),
          $process_person_profile: false,
          platform: hostPlatform,
          // Distro names are user-defined and can identify a company or project.
          wsl: Option.isSome(telemetryConfig.wslDistroName),
          arch: hostArchitecture,
          t3CodeVersion: packageJson.version,
          telemetryChannel: ServerConfig.telemetryChannel,
          clientType,
          serverOs: serverOsFromNodePlatform(hostPlatform),
          serverArch: hostArchitecture,
          serverAppVersion: packageJson.version,
          serverMode: serverConfig.mode,
        },
        timestamp: event.capturedAt,
      })),
    };

    yield* HttpClientRequest.post(`${posthogHost}/batch/`).pipe(
      HttpClientRequest.bodyJson(payload),
      Effect.flatMap(httpClient.execute),
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.timeout(SEND_TIMEOUT),
    );
  });

  const takeBatch = Ref.modify(bufferRef, (current) => {
    const nextBatch = current.events.slice(0, telemetryConfig.flushBatchSize);
    return [nextBatch, { ...current, events: current.events.slice(nextBatch.length) }] as const;
  });

  // Back off even after dropping rejected batches so bad API keys cannot drain the queue in a tight loop.
  const flush: AnalyticsService["Service"]["flush"] = Effect.gen(function* () {
    while (true) {
      const delivery = yield* Ref.get(deliveryRef);
      const batch = delivery.failedBatch.length > 0 ? delivery.failedBatch : yield* takeBatch;
      if (batch.length === 0) {
        return;
      }

      const sent = yield* Effect.result(sendBatch(batch));
      if (Result.isSuccess(sent)) {
        yield* Ref.set(deliveryRef, {
          failedBatch: [],
          batchAttempts: 0,
          firstFailedAt: 0,
          failures: 0,
          retryAt: 0,
        });
        continue;
      }

      const now = yield* Clock.currentTimeMillis;
      const failures = delivery.failures + 1;
      const batchAttempts = delivery.batchAttempts + 1;
      const firstFailedAt = delivery.batchAttempts === 0 ? now : delivery.firstFailedAt;
      const retryAt = now + retryDelayMs(failures, yield* Random.next);
      const error = sent.failure;
      const rejected =
        error._tag === "HttpClientError" &&
        error.reason._tag === "StatusCodeError" &&
        REJECTED_BATCH_STATUSES.has(error.reason.response.status);
      if (!rejected && now - firstFailedAt < MAX_BATCH_RETRY_MS) {
        yield* Ref.set(deliveryRef, {
          failedBatch: batch,
          batchAttempts,
          firstFailedAt,
          failures,
          retryAt,
        });
        yield* Effect.logDebug("Failed to send telemetry batch; will retry", {
          attempt: batchAttempts,
          cause: error,
        });
        return;
      }
      yield* Ref.set(deliveryRef, {
        failedBatch: [],
        batchAttempts: 0,
        firstFailedAt: 0,
        failures,
        retryAt,
      });
      yield* Effect.logWarning(
        rejected
          ? "Dropped telemetry batch the endpoint rejected"
          : "Dropped telemetry batch after repeated send failures",
        { events: batch.length, attempts: batchAttempts, cause: error },
      );
      return;
    }
  }).pipe(flushLock.withPermit);

  const flushWhenDue = Effect.gen(function* () {
    const { retryAt } = yield* Ref.get(deliveryRef);
    if ((yield* Clock.currentTimeMillis) >= retryAt) {
      yield* flush;
    }
  });

  const record = Effect.fn("AnalyticsService.record")(function* (
    event: string,
    properties?: Readonly<Record<string, unknown>>,
    owner?: OwnerObservation,
  ) {
    // Usage telemetry consent does not authorize sending conversations.
    if (event === "agent.feedback") return;
    if (!(yield* telemetryEnabled) || !(yield* telemetryIdentity).distinctId) return;

    // Catch Node UUID defects too; best-effort telemetry drops events without UUIDs.
    const uuid = yield* Effect.exit(crypto.uuidV7());
    if (Exit.isFailure(uuid)) return;
    if (!(yield* telemetryEnabled)) return;

    const enqueueResult = yield* enqueueBufferedEvent(uuid.value, event, properties, owner);
    if (enqueueResult.dropped) {
      yield* Effect.logDebug("analytics buffer full; dropping oldest event", {
        size: enqueueResult.size,
        event,
      });
    }
  });

  const recordOwners: AnalyticsService["Service"]["recordOwners"] = Effect.fn(
    "AnalyticsService.recordOwners",
  )(function* <R>(
    owners: Effect.Effect<ReadonlyArray<TelemetryOwner>, never, R>,
    observedBy: "server" | "client",
  ) {
    if (!(yield* telemetryEnabled)) return;
    for (const { source, ownerId } of yield* owners) {
      yield* record(
        "install.owner_observed",
        { ownerSource: source, ownerId, observedBy },
        { key: `${source}:${ownerId}`, observedBy },
      );
    }
  });

  yield* Effect.forever(Effect.sleep(FLUSH_INTERVAL_MS).pipe(Effect.andThen(flushWhenDue)), {
    disableYield: true,
  }).pipe(Effect.forkScoped);

  yield* Effect.addFinalizer(() =>
    flush.pipe(Effect.timeout(SHUTDOWN_FLUSH_TIMEOUT), Effect.ignore),
  );

  return AnalyticsService.of({ record, flush, status, recordOwners });
});

export const layer = Layer.effect(AnalyticsService, make);
