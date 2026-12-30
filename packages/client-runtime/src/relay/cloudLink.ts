import type {
  EnvironmentCloudActivityDestination,
  EnvironmentCloudLinkStateResult,
  EnvironmentCloudPreferencesRequest,
} from "@t3tools/contracts/environmentHttp";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { msg } from "gt-i18n";
import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { type MarkedText, markedTextEnglish } from "../errors/translatable.ts";
import { executeConnectedEnvironmentHttpRequest } from "../state/environmentHttpAuth.ts";
import * as ManagedRelay from "./managedRelay.ts";

const stages = [
  "read-link",
  "unsupported-host",
  "link-changed",
  "relay-destination",
  "challenge",
  "proof",
  "relay-registration",
  "invalid-registration",
  "configure-host",
  "save-preferences",
] as const;
const stageMessages: Record<(typeof stages)[number], string> = {
  "read-link": msg("Could not read environment cloud link state."),
  "unsupported-host": msg("Update T3 Code on the host before changing its T3 Connect settings."),
  "link-changed": msg("The T3 Connect link changed. Review it and try again."),
  "relay-destination": msg("The T3 Connect relay destination changed. Review it and try again."),
  challenge: msg("Could not create relay environment link challenge."),
  proof: msg("Could not obtain environment link proof."),
  "relay-registration": msg("Could not link relay environment."),
  "invalid-registration": msg(
    "Relay returned credentials for a different environment, account, or endpoint provider.",
  ),
  "configure-host": msg(
    "T3 Connect registered this environment, but the host did not confirm the link.",
  ),
  "save-preferences": msg(
    "The host confirmed the link but did not confirm the activity settings. Try again.",
  ),
};

export class CloudLinkWorkflowError extends Schema.TaggedError<CloudLinkWorkflowError>()(
  "CloudLinkWorkflowError",
  {
    stage: Schema.Literals(stages),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  get i18nMessage(): MarkedText {
    return [stageMessages[this.stage]];
  }

  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }
}

export const isCloudLinkWorkflowError = Schema.is(CloudLinkWorkflowError);

// Tunnel configuration may start a connector before responding.
const timeoutMs = 60_000;

export const readConnectedCloudLinkState = Effect.fn("clientRuntime.cloudLink.readState")(
  function* () {
    return yield* executeConnectedEnvironmentHttpRequest({
      group: "connect",
      method: "GET",
      url: (urls) => urls.linkState(),
      timeoutMs,
      requestInit: { redirect: "error" },
      request: ({ client, headers }) => client.linkState({ headers }),
    }).pipe(Effect.mapError((cause) => new CloudLinkWorkflowError({ stage: "read-link", cause })));
  },
);

type CloudLinkMode = "managed" | "publish_only";

type NewCloudLink = {
  readonly mode: CloudLinkMode;
  readonly relayUrl: string;
  readonly clerkToken: string;
  readonly cloudUserId: string;
  readonly deviceId?: string;
  readonly liveActivitiesEnabled: boolean;
};

export type CloudLinkPlan =
  | { readonly link: NewCloudLink; readonly previous: EnvironmentCloudLinkStateResult }
  | { readonly destination: EnvironmentCloudActivityDestination };

export function activeCloudLinkDestination(
  state: EnvironmentCloudLinkStateResult,
): EnvironmentCloudActivityDestination | null {
  return state.linked && state.linkRevoked !== true && state.cloudUserId && state.relayUrl
    ? { relayUrl: state.relayUrl, cloudUserId: state.cloudUserId }
    : null;
}

export const applyConnectedCloudLink = Effect.fn("clientRuntime.cloudLink.apply")(
  function* (input: {
    readonly plan: CloudLinkPlan;
    readonly preferences: Pick<
      EnvironmentCloudPreferencesRequest,
      "publishAgentActivity" | "holdWebhooksWhileOffline"
    >;
  }) {
    const state = yield* readConnectedCloudLinkState();
    if (state.scopedActivityPublishing !== true) {
      return yield* new CloudLinkWorkflowError({ stage: "unsupported-host" });
    }
    const { plan } = input;
    if (
      "link" in plan &&
      (state.linked !== plan.previous.linked ||
        state.linkRevoked !== plan.previous.linkRevoked ||
        state.cloudUserId !== plan.previous.cloudUserId ||
        state.relayUrl !== plan.previous.relayUrl ||
        state.managedTunnelActive !== plan.previous.managedTunnelActive)
    ) {
      return yield* new CloudLinkWorkflowError({ stage: "link-changed" });
    }
    if ("destination" in plan) {
      const current = activeCloudLinkDestination(state);
      if (
        current?.relayUrl !== plan.destination.relayUrl ||
        current.cloudUserId !== plan.destination.cloudUserId
      ) {
        return yield* new CloudLinkWorkflowError({ stage: "link-changed" });
      }
      if (
        state.publishAgentActivity === input.preferences.publishAgentActivity &&
        (input.preferences.holdWebhooksWhileOffline === undefined ||
          state.holdWebhooksWhileOffline === input.preferences.holdWebhooksWhileOffline)
      ) {
        return;
      }
    }
    const destination = "destination" in plan ? plan.destination : yield* establishLink(plan.link);
    yield* executeConnectedEnvironmentHttpRequest({
      group: "connect",
      method: "POST",
      url: (urls) => urls.preferences(),
      timeoutMs,
      requestInit: { redirect: "error" },
      request: ({ client, headers }) =>
        client.preferences({
          headers,
          payload: { ...input.preferences, expectedActivityDestination: destination },
        }),
    }).pipe(
      Effect.mapError((cause) => new CloudLinkWorkflowError({ stage: "save-preferences", cause })),
    );
  },
);

const establishLink = Effect.fn("clientRuntime.cloudLink.establish")(function* (
  input: NewCloudLink,
) {
  const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
  const prepared = yield* SubscriptionRef.get(supervisor.prepared);
  if (Option.isNone(prepared)) {
    return yield* new CloudLinkWorkflowError({ stage: "read-link" });
  }
  const { environmentId, httpBaseUrl, target } = prepared.value;
  const wsBaseUrl =
    target._tag === "PrimaryConnectionTarget"
      ? target.wsBaseUrl
      : httpBaseUrl.replace(/^http/, "ws");
  const managedTunnelsEnabled = input.mode === "managed";
  const providerKind = managedTunnelsEnabled ? "cloudflare_tunnel" : "manual";
  const relay = yield* ManagedRelay.ManagedRelayClient;
  if (normalizeSecureRelayUrl(input.relayUrl) !== relay.relayUrl) {
    return yield* new CloudLinkWorkflowError({ stage: "relay-destination" });
  }
  const relayPreferences = {
    notificationsEnabled: true,
    liveActivitiesEnabled: input.liveActivitiesEnabled,
    managedTunnelsEnabled,
  };
  const challenge = yield* relay
    .createEnvironmentLinkChallenge({ clerkToken: input.clerkToken, payload: relayPreferences })
    .pipe(Effect.mapError((cause) => new CloudLinkWorkflowError({ stage: "challenge", cause })));
  const url = new URL(httpBaseUrl);
  const proof = yield* executeConnectedEnvironmentHttpRequest({
    group: "connect",
    method: "POST",
    url: (urls) => urls.linkProof(),
    timeoutMs,
    requestInit: { redirect: "error" },
    request: ({ client, headers }) =>
      client.linkProof({
        headers,
        payload: {
          challenge: challenge.challenge,
          relayIssuer: input.relayUrl,
          endpoint: { httpBaseUrl, wsBaseUrl, providerKind },
          origin: {
            localHttpHost: "127.0.0.1",
            localHttpPort: Number(url.port || (url.protocol === "https:" ? 443 : 80)),
          },
        },
      }),
  }).pipe(Effect.mapError((cause) => new CloudLinkWorkflowError({ stage: "proof", cause })));
  const link = yield* relay
    .linkEnvironment({
      clerkToken: input.clerkToken,
      payload: {
        ...relayPreferences,
        proof,
        ...(input.deviceId === undefined ? {} : { deviceId: input.deviceId }),
      },
    })
    .pipe(
      Effect.mapError(
        (cause) => new CloudLinkWorkflowError({ stage: "relay-registration", cause }),
      ),
    );
  if (
    !link.ok ||
    link.environmentId !== environmentId ||
    link.endpoint.providerKind !== providerKind ||
    link.cloudUserId !== input.cloudUserId
  ) {
    return yield* new CloudLinkWorkflowError({ stage: "invalid-registration" });
  }
  const configured = yield* executeConnectedEnvironmentHttpRequest({
    group: "connect",
    method: "POST",
    url: (urls) => urls.relayConfig(),
    timeoutMs,
    requestInit: { redirect: "error" },
    request: ({ client, headers }) =>
      client.relayConfig({
        headers,
        payload: {
          relayUrl: input.relayUrl,
          relayIssuer: link.relayIssuer,
          cloudUserId: link.cloudUserId,
          environmentCredential: link.environmentCredential,
          cloudMintPublicKey: link.cloudMintPublicKey,
          endpointRuntime: link.endpointRuntime,
        },
      }),
  }).pipe(
    Effect.mapError((cause) => new CloudLinkWorkflowError({ stage: "configure-host", cause })),
  );
  if (!configured.ok) return yield* new CloudLinkWorkflowError({ stage: "configure-host" });
  return { relayUrl: input.relayUrl, cloudUserId: link.cloudUserId };
});
