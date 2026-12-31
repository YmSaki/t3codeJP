import type { ConnectDeviceExchange } from "@t3tools/contracts/device";
import { AuthRelayReadScope, AuthRelayWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  EnvironmentHttpBadRequestError,
  EnvironmentHttpConflictError,
  EnvironmentHttpForbiddenError,
  EnvironmentHttpInternalServerError,
  EnvironmentHttpUnauthorizedError,
} from "@t3tools/contracts/environmentConnectHttp";
import {
  EnvironmentCloudEndpointUnavailableError,
  type EnvironmentCloudLinkStateResult,
  type DesktopConnectAction,
} from "@t3tools/contracts/environmentHttp";
import type { RelayManagedEndpointProviderKind } from "@t3tools/contracts/relay";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as HttpClient from "effect/http/HttpClient";
import * as Atom from "effect/reactivity/Atom";
import { type M, msg, type Msg } from "gt-i18n";

import * as EnvironmentRegistry from "./connection/registry.ts";
import { MarkedText, thrownErrorMessage, translatableMessage } from "./errors/index.ts";
import { ManagedRelay, relayFailureReason, relayRequestFailureDetail } from "./relay/index.ts";
import { request } from "./rpc/index.ts";
import { executeConnectedEnvironmentHttpRequest } from "./state/environmentHttpAuth.ts";
import {
  type AtomCommandResult,
  createAtomCommandScheduler,
  createRuntimeCommand,
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "./state/runtime.ts";
import {
  applyConnectedCloudLink,
  activeCloudLinkDestination,
  CloudLinkWorkflowError,
  isCloudLinkWorkflowError,
  type CloudLinkPlan,
} from "./relay/cloudLink.ts";
import { resolveCloudPublishPlan } from "./t3ConnectState.ts";

export class CloudEnvironmentLinkError extends Schema.TaggedError<CloudEnvironmentLinkError>()(
  "CloudEnvironmentLinkError",
  {
    message: Schema.String,
    i18nMessage: Schema.optionalKey(MarkedText),
    cause: Schema.optional(Schema.Defect()),
    traceId: Schema.optional(Schema.String),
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

function findEnvironmentCloudApiError(cause: unknown): { readonly message: string } | null {
  if (isEnvironmentCloudApiError(cause)) {
    return cause;
  }
  if (typeof cause !== "object" || cause === null) {
    return null;
  }
  return "cause" in cause ? findEnvironmentCloudApiError(cause.cause) : null;
}

/** `msg()` sentences: the failure alone, and the same failure followed by the server's `{detail}`. */
interface EnvironmentFailureCopy {
  readonly message: string;
  readonly withDetail: (values: { detail: string }) => string | Msg;
}

const environmentApiError = (copy: EnvironmentFailureCopy) => (cause: unknown) => {
  const environmentError = findEnvironmentCloudApiError(cause);
  return new CloudEnvironmentLinkError({
    ...translatableMessage(
      environmentError ? copy.withDetail({ detail: environmentError.message }) : copy.message,
    ),
    cause,
  });
};

export interface CloudLinkTarget {
  readonly environmentId: EnvironmentId;
}

// Linking can install the relay client and start a managed tunnel before it answers.
const CLOUD_LINK_REQUEST_TIMEOUT_MS = 60_000;
const TUNNEL_UNLINK_TIMEOUT_MS = 15_000;

type ConnectedEnvironmentHttpRequest<A, E, R> = Parameters<
  typeof executeConnectedEnvironmentHttpRequest<"connect", A, E, R>
>[0];

/** Runs on the target environment with this client's own credentials for it. */
const connectRequest = <A, E, R>(
  target: CloudLinkTarget,
  input: Omit<ConnectedEnvironmentHttpRequest<A, E, R>, "group" | "timeoutMs">,
  failure: EnvironmentFailureCopy,
  timeoutMs = CLOUD_LINK_REQUEST_TIMEOUT_MS,
) =>
  Effect.flatMap(EnvironmentRegistry.EnvironmentRegistry, (registry) =>
    registry.run(
      target.environmentId,
      executeConnectedEnvironmentHttpRequest({
        ...input,
        requestInit: { redirect: "error" },
        group: "connect",
        timeoutMs,
      }),
    ),
  ).pipe(Effect.mapError(environmentApiError(failure)));

const desktopDeviceControl = Effect.fn("linkEnvironment.desktopDeviceControl")(function* (input: {
  target: CloudLinkTarget;
  payload: ConnectDeviceExchange;
}) {
  return yield* connectRequest(
    input.target,
    {
      method: "POST",
      url: (urls) => urls.desktopDeviceControl(),
      request: ({ client, headers }) =>
        client.desktopDeviceControl({ headers, payload: input.payload }),
    },
    {
      message: msg("Could not read environment cloud link state."),
      withDetail: ({ detail }: { detail: string }) =>
        msg`Could not read environment cloud link state: ${{ detail }}`,
    },
  );
});

const desktopDeviceAccess = Effect.fn("linkEnvironment.desktopDeviceAccess")(function* (input: {
  readonly target: CloudLinkTarget;
  readonly action: DesktopConnectAction;
}) {
  return yield* connectRequest(
    input.target,
    {
      method: "POST",
      url: (urls) => urls.desktopDevice(),
      request: ({ client, headers }) =>
        client.desktopDevice({ headers, payload: { action: input.action } }),
    },
    {
      message: msg("Could not read environment cloud link state."),
      withDetail: ({ detail }: { detail: string }) =>
        msg`Could not read environment cloud link state: ${{ detail }}`,
    },
  );
});

export const readCloudLinkState = Effect.fn("cloudLink.readCloudLinkState")(function* (input: {
  readonly target: CloudLinkTarget;
}) {
  return yield* connectRequest(
    input.target,
    {
      method: "GET",
      url: (urls) => urls.linkState(),
      request: ({ client, headers }) => client.linkState({ headers }),
    },
    {
      message: msg("Could not read environment cloud link state."),
      withDetail: ({ detail }: { detail: string }) =>
        msg`Could not read environment cloud link state: ${{ detail }}`,
    },
  );
});

/** What each app brings to linking. */
export interface CloudLinkHost {
  readonly relayUrl: string | null;
  readonly m: M;
  /** Makes sure the environment can run a tunnel, before one is made for it. */
  readonly prepareTunnel: (
    environmentId: EnvironmentId,
  ) => Effect.Effect<void, CloudEnvironmentLinkError, EnvironmentRegistry.EnvironmentRegistry>;
}

function decodedRelayClientError(message: string, m: M) {
  return (cause: ManagedRelay.ManagedRelayClientError) => {
    const failed = cause._tag === "ManagedRelayRequestFailedError" ? cause : undefined;
    const traceId = "traceId" in cause ? cause.traceId : undefined;
    const detail = (failed && relayRequestFailureDetail(failed, m)) ?? cause.message;
    return new CloudEnvironmentLinkError({
      message: detail ? m(msg`${{ message }}: ${{ detail }}`) : message,
      cause,
      ...(traceId ? { traceId } : {}),
    });
  };
}

const checkCloudReachability = Effect.fn("linkEnvironment.checkCloudReachability")(
  function* (input: { readonly target: CloudLinkTarget }) {
    return yield* connectRequest(
      input.target,
      {
        method: "POST",
        url: (urls) => urls.checkReachability(),
        request: ({ client, headers }) => client.checkReachability({ headers }),
      },
      {
        message: msg("Could not check T3 Connect."),
        withDetail: ({ detail }: { detail: string }) =>
          msg`Could not check T3 Connect: ${{ detail }}`,
      },
    );
  },
);

export const unlinkEnvironmentFromCloud = Effect.fn("linkEnvironment.unlinkEnvironmentFromCloud")(
  function* (
    host: CloudLinkHost,
    input: {
      readonly target: CloudLinkTarget;
      readonly clerkToken: string | null;
      /** This client reaches the environment through the tunnel that goes away. */
      readonly throughTunnel?: boolean;
    },
  ) {
    const { relayUrl, m } = host;
    const local = connectRequest(
      input.target,
      {
        method: "POST",
        url: (urls) => urls.unlink(),
        request: ({ client, headers }) => client.unlink({ headers }),
      },
      {
        message: msg("Could not unlink the environment from cloud."),
        withDetail: ({ detail }: { detail: string }) =>
          msg`Could not unlink the environment from cloud: ${{ detail }}`,
      },
      input.throughTunnel === true ? TUNNEL_UNLINK_TIMEOUT_MS : CLOUD_LINK_REQUEST_TIMEOUT_MS,
    );
    // The tunnel closes before the environment can answer through it. Removing the link from
    // T3 Connect below ends the tunnel either way, so only an answer counts as a refusal here.
    yield* input.throughTunnel === true && relayUrl && input.clerkToken
      ? local.pipe(
          Effect.catchIf(
            (error) => findEnvironmentCloudApiError(error.cause) === null,
            () => Effect.void,
          ),
        )
      : local;

    if (relayUrl && input.clerkToken) {
      const relayClient = yield* ManagedRelay.ManagedRelayClient;
      yield* relayClient
        .unlinkEnvironment({
          clerkToken: input.clerkToken,
          environmentId: input.target.environmentId,
        })
        .pipe(
          Effect.mapError(
            decodedRelayClientError(
              m(
                msg(
                  "Disconnected locally, but T3 Connect did not confirm it removed this environment",
                ),
              ),
              m,
            ),
          ),
        );
    }
  },
);

const applyCloudLink = Effect.fn("cloudLink.applyCloudLink")(function* (
  host: CloudLinkHost,
  input: {
    readonly target: CloudLinkTarget;
    readonly plan: CloudLinkPlan;
    readonly publishAgentActivity: boolean;
    readonly holdWebhooksWhileOffline?: boolean;
  },
) {
  const { plan, target, ...preferences } = input;
  if ("link" in plan) {
    if (plan.link.relayUrl !== host.relayUrl)
      return yield* new CloudLinkWorkflowError({ stage: "relay-destination" });
    if (plan.link.mode === "managed") yield* host.prepareTunnel(target.environmentId);
  }
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  yield* registry.run(target.environmentId, applyConnectedCloudLink({ plan, preferences }));
});

type CloudLinkRuntime<R, E> = Atom.AtomRuntime<
  | EnvironmentRegistry.EnvironmentRegistry
  | ManagedRelay.ManagedRelayClient
  | HttpClient.HttpClient
  | R,
  E
>;

/** An environment's T3 Connect link, which only a session that may read the relay gets. */
export const createCloudLinkStateAtom = <R, E>(runtime: CloudLinkRuntime<R, E>) =>
  Atom.family((environmentId: EnvironmentId) =>
    runtime
      .atom(readCloudLinkState({ target: { environmentId } }))
      .pipe(
        Atom.swr({ staleTime: 5_000, revalidateOnMount: true }),
        Atom.setIdleTTL(5 * 60_000),
        Atom.withLabel(`cloud-link:${environmentId}`),
      ),
  );

/** The writes behind the T3 Connect settings, one at a time per environment. */
export function createCloudLinkCommands<R, E>(
  runtime: CloudLinkRuntime<R, E>,
  client: string,
  host: Effect.Effect<CloudLinkHost>,
) {
  const scheduler = createAtomCommandScheduler();
  const concurrency = {
    mode: "serial" as const,
    key: (input: { readonly target: CloudLinkTarget }) => input.target.environmentId,
  };
  return {
    unlink: createRuntimeCommand(runtime, {
      label: `${client}:cloud:unlink-environment`,
      scheduler,
      concurrency,
      execute: (input: Parameters<typeof unlinkEnvironmentFromCloud>[1]) =>
        Effect.flatMap(host, (value) => unlinkEnvironmentFromCloud(value, input)),
    }),
    exchangeDeviceControl: createRuntimeCommand(runtime, {
      label: `${client}:cloud:device-control`,
      execute: desktopDeviceControl,
    }),
    desktopDevice: createRuntimeCommand(runtime, {
      label: `${client}:cloud:desktop-device`,
      scheduler,
      concurrency,
      execute: Effect.fn("CloudLink.desktopDevice")(function* (
        input: Parameters<typeof desktopDeviceAccess>[0],
      ) {
        if (input.action === "start")
          yield* (yield* host).prepareTunnel(input.target.environmentId);
        return yield* desktopDeviceAccess(input);
      }),
    }),
    apply: createRuntimeCommand(runtime, {
      label: `${client}:cloud:update-environment-preferences`,
      scheduler,
      concurrency,
      execute: (input: Parameters<typeof applyCloudLink>[1]) =>
        Effect.flatMap(host, (value) => applyCloudLink(value, input)),
    }),
    checkReachability: createRuntimeCommand(runtime, {
      label: `${client}:cloud:check-reachability`,
      execute: (input: { readonly target: CloudLinkTarget }) => checkCloudReachability(input),
    }),
    readLinkState: createRuntimeCommand(runtime, {
      label: `${client}:cloud:read-link-state`,
      execute: (input: { readonly target: CloudLinkTarget }) => readCloudLinkState(input),
    }),
  };
}

export interface CloudLinkDesiredState {
  readonly managedTunnel: boolean;
  readonly publish: boolean;
  readonly holdWebhooksWhileOffline?: boolean;
}

export type CloudLinkChange =
  | { readonly kind: "saved" | "interrupted" }
  /** The account has no tunnel left. */
  | { readonly kind: "tunnel-limit"; readonly maxTunnels: number }
  | {
      readonly kind: "failed";
      readonly cause: unknown;
      /** Says more than the cause does. */
      readonly reason?: string | Msg;
    };

const isCloudEnvironmentLinkError = Schema.is(CloudEnvironmentLinkError);
const isManagedRelayRequestFailedError = Schema.is(ManagedRelay.ManagedRelayRequestFailedError);
const isManagedRelayClientError = Schema.is(ManagedRelay.ManagedRelayClientError);

/** The account's tunnel cap when the relay refused a new tunnel for being at it. */
function tunnelLimitFromLinkFailure(cause: unknown): number | null {
  if (!isCloudEnvironmentLinkError(cause) && !isCloudLinkWorkflowError(cause)) return null;
  const relayCause = cause.cause;
  if (!isManagedRelayRequestFailedError(relayCause)) return null;
  return relayCause.relayError?._tag === "RelayEnvironmentLinkLimitExceededError"
    ? relayCause.relayError.maxTunnels
    : null;
}

type CloudLinkCommands = ReturnType<typeof createCloudLinkCommands>;
type CommandRun<Command extends keyof CloudLinkCommands> = (
  input: Parameters<CloudLinkCommands[Command]["run"]>[1],
) => Promise<AtomCommandResult<unknown, unknown>>;

/**
 * Links, unlinks or updates an environment until it matches `desired`. Permissions and the link
 * state are read again after each wait, because both can change while a request is out.
 */
export async function reconcileCloudLink(
  input: {
    readonly environmentId: EnvironmentId;
    readonly desired: CloudLinkDesiredState;
    readonly expectedRelayUrl?: string;
    readonly relayProviderKind: RelayManagedEndpointProviderKind | undefined;
    readonly throughTunnel?: boolean;
  },
  client: {
    readonly resolve: M;
    readonly hasScope: (scope: typeof AuthRelayReadScope | typeof AuthRelayWriteScope) => boolean;
    readonly canConfigureRelay: () => boolean;
    /** Null until the environment has answered. */
    readonly readState: () => EnvironmentCloudLinkStateResult | null;
    readonly refreshState: () => void;
    readonly readAccountId: () => string | null;
    readonly readClerkToken: () => Promise<string | null>;
    readonly configuredRelayUrl: () => string | null;
    readonly confirmPublish: (relayUrl: string, accountId: string) => Promise<boolean>;
    readonly unlink: CommandRun<"unlink">;
    readonly apply: CommandRun<"apply">;
    readonly refreshRelayEnvironments: () => Promise<AtomCommandResult<unknown, unknown>>;
    /** The account's tunnels may have changed. */
    readonly onTunnelsChanged: () => void;
  },
): Promise<CloudLinkChange> {
  const { environmentId, desired, relayProviderKind } = input;
  const target = { environmentId };
  const refused = (message: string | Msg): CloudLinkChange => ({
    kind: "failed",
    cause: new Error(client.resolve(message)),
  });
  const failure = (
    result: AtomCommandResult<unknown, unknown>,
    reason?: (cause: unknown) => string | Msg | undefined,
  ): CloudLinkChange => {
    if (isAtomCommandInterrupted(result) || result._tag === "Success") {
      return { kind: "interrupted" };
    }
    const cause = squashAtomCommandFailure(result);
    const detail = reason?.(cause);
    return { kind: "failed", cause, ...(detail === undefined ? {} : { reason: detail }) };
  };
  const canManageLink = () =>
    client.hasScope(AuthRelayReadScope) && client.hasScope(AuthRelayWriteScope);
  const noPermission = msg(
    "This connection needs permission to view and manage T3 Connect settings.",
  );
  const unread = msg("Wait until the current T3 Connect settings can be read.");
  const wantsLink = desired.managedTunnel || desired.publish;

  if (!canManageLink()) return refused(noPermission);
  if (wantsLink && client.readState() === null) return refused(unread);
  const accountId = client.readAccountId();
  const token = await settlePromise(client.readClerkToken);
  if (client.readAccountId() !== accountId) return { kind: "interrupted" };
  if (!canManageLink()) return refused(noPermission);

  // A failed mutation may have partially applied, so refresh server state on every exit.
  if (!wantsLink) {
    // Unlink needs no relay token; failed token reads must still allow it.
    const unlinked = await client.unlink({
      target,
      clerkToken: token._tag === "Success" ? (token.value ?? null) : null,
      ...(input.throughTunnel === true ? { throughTunnel: true } : {}),
    });
    client.onTunnelsChanged();
    if (unlinked._tag === "Failure") {
      client.refreshState();
      await client.refreshRelayEnvironments();
      // Only the relay delete fails with a relay error, and it runs after the local unlink.
      return failure(unlinked, (cause) =>
        isCloudEnvironmentLinkError(cause) && isManagedRelayClientError(cause.cause)
          ? msg("Disconnected here, but T3 Connect still lists it. Remove it in Account.")
          : undefined,
      );
    }
  } else {
    const state = client.readState();
    if (state === null) return refused(unread);
    if (token._tag === "Failure") return failure(token);
    if (accountId === null || !token.value)
      return refused(msg("Sign in to T3 Connect before enabling this."));
    if (state.scopedActivityPublishing !== true)
      return refused(msg("Update T3 Code on the host before changing its T3 Connect settings."));
    const resolved = resolveCloudPublishPlan(
      state,
      relayProviderKind,
      desired,
      client.configuredRelayUrl(),
      accountId,
    );
    if (!resolved) return refused(msg("The T3 Connect relay destination is unavailable."));
    const { relayUrl, replacesLink } = resolved;
    if (input.expectedRelayUrl !== undefined && input.expectedRelayUrl !== relayUrl)
      return refused(msg("The T3 Connect relay destination changed. Review it and try again."));
    const destination = activeCloudLinkDestination(state);
    if (replacesLink && !client.canConfigureRelay())
      return refused(
        msg("This connection needs the relay configuration permission to configure T3 Connect."),
      );
    if (desired.publish && (!state.publishAgentActivity || replacesLink)) {
      if (!(await client.confirmPublish(relayUrl, accountId))) return { kind: "interrupted" };
      if (
        client.readAccountId() !== accountId ||
        !canManageLink() ||
        (replacesLink && !client.canConfigureRelay())
      )
        return { kind: "interrupted" };
    }
    let plan: CloudLinkPlan;
    if (replacesLink) {
      plan = {
        previous: state,
        link: {
          clerkToken: token.value,
          relayUrl,
          cloudUserId: accountId,
          mode: desired.managedTunnel ? "managed" : "publish_only",
          liveActivitiesEnabled: true,
        },
      };
    } else {
      if (
        !destination ||
        destination.relayUrl !== relayUrl ||
        destination.cloudUserId !== accountId
      )
        return refused(msg("The T3 Connect relay destination changed. Review it and try again."));
      plan = { destination };
    }
    const saved = await client.apply({
      target,
      plan,
      publishAgentActivity: desired.publish,
      ...(desired.holdWebhooksWhileOffline === undefined
        ? {}
        : { holdWebhooksWhileOffline: desired.holdWebhooksWhileOffline }),
    });
    if (replacesLink) client.onTunnelsChanged();
    if (saved._tag === "Failure") {
      client.refreshState();
      const limit = isAtomCommandInterrupted(saved)
        ? null
        : tunnelLimitFromLinkFailure(squashAtomCommandFailure(saved));
      return limit === null ? failure(saved) : { kind: "tunnel-limit", maxTunnels: limit };
    }
  }

  client.refreshState();
  const refreshed = await client.refreshRelayEnvironments();
  return refreshed._tag === "Failure" && !isAtomCommandInterrupted(refreshed)
    ? failure(refreshed)
    : { kind: "saved" };
}

/** Why a change didn't happen, or null when it did. */
export function cloudLinkChangeFailure(change: CloudLinkChange, resolve: M): string | null {
  switch (change.kind) {
    case "saved":
      return null;
    case "interrupted":
      return resolve(msg("The connection dropped before this finished."));
    case "tunnel-limit":
      return resolve(msg("Your T3 Connect account is out of tunnels."));
    case "failed":
      return (
        (change.reason === undefined ? null : resolve(change.reason)) ??
        relayFailureReason(change.cause, resolve) ??
        thrownErrorMessage(change.cause, resolve) ??
        resolve(msg("Could not update T3 Connect access."))
      );
  }
}

/** Lets a client turn a tunnel on only where the environment is ready to run one. */
export const requireRelayClient =
  (m: M): CloudLinkHost["prepareTunnel"] =>
  (environmentId) =>
    Effect.flatMap(EnvironmentRegistry.EnvironmentRegistry, (registry) =>
      registry.run(environmentId, request(WS_METHODS.cloudGetRelayClientStatus, {})),
    ).pipe(
      Effect.mapError(
        (cause) =>
          new CloudEnvironmentLinkError({
            message: m(msg("Could not check relay client availability.")),
            cause,
          }),
      ),
      Effect.flatMap(({ status }) =>
        status === "available"
          ? Effect.void
          : Effect.fail(
              new CloudEnvironmentLinkError({
                message: m(
                  msg("Turn the tunnel on once on that computer, so it can install what it needs."),
                ),
              }),
            ),
      ),
    );
