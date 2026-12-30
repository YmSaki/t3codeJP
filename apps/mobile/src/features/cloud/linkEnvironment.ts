import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Schema from "effect/Schema";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";
import {
  EnvironmentHttpBadRequestError,
  EnvironmentHttpConflictError,
  EnvironmentHttpForbiddenError,
  EnvironmentHttpInternalServerError,
  EnvironmentHttpUnauthorizedError,
} from "@t3tools/contracts/environmentConnectHttp";
import { EnvironmentCloudEndpointUnavailableError } from "@t3tools/contracts/environmentHttp";
import { RelayOkResponse } from "@t3tools/contracts/relay";
import { EnvironmentSupervisor } from "@t3tools/client-runtime/connection";
import { errorDisplayMessage, findErrorTraceId } from "@t3tools/client-runtime/errors";
import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";
import {
  activeCloudLinkDestination,
  applyConnectedCloudLink,
  type CloudLinkPlan,
  readConnectedCloudLinkState,
} from "@t3tools/client-runtime/relay";
import { executeConnectedEnvironmentHttpRequest } from "@t3tools/client-runtime/state/environmentHttpAuth";
import { getMessages, msg } from "gt-react-native";

import * as MobileStorage from "../../persistence/mobile-storage";
import { resolveCloudPublicConfig } from "./publicConfig";

function readRelayUrl(): string | null {
  return resolveCloudPublicConfig().relay.url;
}

export class CloudEnvironmentLinkError extends Schema.TaggedError<CloudEnvironmentLinkError>()(
  "CloudEnvironmentLinkError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
    traceId: Schema.optional(Schema.String),
    linkProgress: Schema.optionalKey(Schema.Literals(["relay-registered", "host-linked"])),
  },
) {}

const isEnvironmentCloudApiError = Schema.is(
  Schema.Union([
    EnvironmentHttpBadRequestError,
    EnvironmentHttpUnauthorizedError,
    EnvironmentHttpForbiddenError,
    EnvironmentHttpConflictError,
    EnvironmentHttpInternalServerError,
    EnvironmentCloudEndpointUnavailableError,
  ]),
);

function cloudEnvironmentLinkError(message: string, withDetail: (detail: string) => string) {
  return (cause: unknown) => {
    const environmentError = findEnvironmentCloudApiError(cause);
    const traceId = findErrorTraceId(cause);
    const detail = environmentError
      ? withDetail(environmentError.message)
      : withDevCause(message, cause);
    return new CloudEnvironmentLinkError({
      message: detail,
      cause,
      ...(traceId === null ? {} : { traceId }),
    });
  };
}

function isDevRuntime(): boolean {
  return typeof __DEV__ !== "undefined" && __DEV__;
}

function causeMessage(cause: unknown): string | null {
  if (cause instanceof Error && cause.message) {
    return cause.message;
  }
  if (typeof cause === "object" && cause !== null) {
    const record = cause as { readonly message?: unknown; readonly cause?: unknown };
    if (typeof record.message === "string" && record.message.length > 0) {
      const nested = causeMessage(record.cause);
      return nested ? `${record.message}: ${nested}` : record.message;
    }
  }
  return null;
}

function withDevCause(message: string, cause: unknown): string {
  if (!isDevRuntime()) {
    return message;
  }
  const detail = causeMessage(cause);
  return detail ? `${message} (${detail})` : message;
}

function findEnvironmentCloudApiError(cause: unknown): { readonly message: string } | null {
  if (isEnvironmentCloudApiError(cause)) {
    return cause;
  }
  if (typeof cause !== "object" || cause === null) {
    return null;
  }
  return "cause" in cause ? findEnvironmentCloudApiError(cause.cause) : null;
}

const decodeRelayOkResponse = Schema.decodeUnknownEffect(RelayOkResponse);

export const updateLinkedEnvironmentLiveActivityPreference = Effect.fn(
  "linkEnvironment.updateLinkedEnvironmentLiveActivityPreference",
)(function* (liveActivitiesEnabled: boolean) {
  const m = yield* Effect.promise(() => getMessages());
  const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
  if (Option.isNone(yield* SubscriptionRef.get(supervisor.prepared))) {
    return "disconnected" as const;
  }

  return yield* executeConnectedEnvironmentHttpRequest<
    "connect",
    HttpClientResponse.HttpClientResponse,
    unknown,
    never
  >({
    group: "connect",
    method: "POST",
    url: (urls) => urls.liveActivityPreference(),
    timeoutMs: 8_000,
    requestInit: { redirect: "error" },
    isUnauthorizedResponse: (response) => response.status === 401,
    request: ({ client, headers }) =>
      client.liveActivityPreference({
        headers,
        payload: { liveActivitiesEnabled },
        responseMode: "response-only",
      }),
  }).pipe(
    Effect.flatMap((response) =>
      Effect.gen(function* () {
        const m = yield* Effect.promise(() => getMessages());
        if (response.status === 404) return "unsupported" as const;
        if (response.status === 200) {
          const json = yield* response.json;
          const result = yield* decodeRelayOkResponse(json);
          return result.ok ? ("updated" as const) : ("unlinked" as const);
        }
        return yield* new CloudEnvironmentLinkError({
          message: m(msg`Environment returned HTTP ${{ status: response.status }}.`),
        });
      }),
    ),
    Effect.mapError(
      cloudEnvironmentLinkError(
        m(msg("Could not update the environment's Live Activity preference.")),
        (detail) =>
          m(msg`Could not update the environment's Live Activity preference: ${{ detail }}`),
      ),
    ),
  );
});

export const linkEnvironmentToCloudWithPreference = Effect.fn(
  "linkEnvironment.linkEnvironmentToCloudWithPreference",
)(function* (input: {
  readonly clerkToken: string;
  readonly cloudUserId: string;
  readonly confirmPublishing: (relayHost: string) => Promise<boolean>;
}) {
  const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
  if (Option.isNone(yield* SubscriptionRef.get(supervisor.prepared))) return "skipped" as const;

  const m = yield* Effect.promise(() => getMessages());
  const state = yield* readConnectedCloudLinkState().pipe(
    Effect.mapError(
      (cause) =>
        new CloudEnvironmentLinkError({
          message: errorDisplayMessage(cause, m) ?? cause.message,
          cause,
        }),
    ),
  );
  if (state.scopedActivityPublishing !== true) return "skipped" as const;
  const destination = activeCloudLinkDestination(state);
  const configuredRelayUrl = readRelayUrl();
  const relayUrl = configuredRelayUrl && normalizeSecureRelayUrl(configuredRelayUrl);
  if (!relayUrl) return "skipped" as const;
  if (
    destination &&
    (state.publishAgentActivity ||
      destination.cloudUserId !== input.cloudUserId ||
      normalizeSecureRelayUrl(destination.relayUrl) !== relayUrl)
  ) {
    return "skipped" as const;
  }
  if (!(yield* Effect.promise(() => input.confirmPublishing(new URL(relayUrl).host)))) {
    return "skipped" as const;
  }

  let plan: CloudLinkPlan;
  if (destination) {
    plan = { destination };
  } else {
    const storage = yield* MobileStorage.MobileStorage;
    const deviceId = yield* storage.loadOrCreateAgentAwarenessDeviceId.pipe(
      Effect.mapError(
        cloudEnvironmentLinkError(m(msg("Could not load the mobile device id.")), (detail) =>
          m(msg`Could not load the mobile device id: ${{ detail }}`),
        ),
      ),
    );
    plan = {
      previous: state,
      link: {
        mode: "publish_only",
        relayUrl,
        clerkToken: input.clerkToken,
        cloudUserId: input.cloudUserId,
        deviceId,
        liveActivitiesEnabled: true,
      },
    };
  }
  yield* applyConnectedCloudLink({ plan, preferences: { publishAgentActivity: true } }).pipe(
    Effect.mapError((cause) => {
      const traceId = findErrorTraceId(cause);
      return new CloudEnvironmentLinkError({
        message: errorDisplayMessage(cause, m) ?? cause.message,
        cause,
        ...(traceId === null ? {} : { traceId }),
        ...(cause.stage === "configure-host" ? { linkProgress: "relay-registered" as const } : {}),
        ...(cause.stage === "save-preferences" ? { linkProgress: "host-linked" as const } : {}),
      });
    }),
  );
  return destination ? ("existing" as const) : ("linked" as const);
});
