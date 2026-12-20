import type { EnvironmentCloudLinkSuspension } from "@t3tools/contracts";
import type { EnvironmentCloudActivityDestination } from "@t3tools/contracts";
import {
  RelayManagedEndpointOrigin,
  RelayManagedEndpointRuntimeConfig,
} from "@t3tools/contracts/relay";
import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { relayLinkSuspension } from "./connectAuthority.core.ts";

export const CLOUD_MINT_PUBLIC_KEY = "cloud-mint-ed25519-public-key";
export const CLOUD_ENDPOINT_RUNTIME_CONFIG = "cloud-endpoint-runtime-config";
export const CLOUD_ENDPOINT_CONFIRMED_ORIGIN = "cloud-endpoint-confirmed-origin";
export const CLOUD_LINKED_USER_ID = "cloud-linked-user-id";
export const RELAY_URL_SECRET = "cloud-relay-url";
export const RELAY_ISSUER_SECRET = "cloud-relay-issuer";
export const RELAY_ENVIRONMENT_CREDENTIAL_SECRET = "cloud-relay-environment-credential";
export const PUBLISH_AGENT_ACTIVITY_SECRET = "cloud-publish-agent-activity";
export const HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET = "cloud-hold-webhooks-while-offline";
export const CLOUD_LINK_REVOKED = "cloud-link-revoked";

export const encodeEndpointRuntimeConfigJson = Schema.encodeEffect(
  Schema.fromJsonString(RelayManagedEndpointRuntimeConfig),
);

export const decodeRuntimeConfig = Schema.decodeUnknownOption(
  Schema.fromJsonString(RelayManagedEndpointRuntimeConfig),
);

export const ManagedEndpointConfirmedOrigin = Schema.Struct({
  config: RelayManagedEndpointRuntimeConfig,
  origin: RelayManagedEndpointOrigin,
});

export const encodeConfirmedOriginJson = Schema.encodeEffect(
  Schema.fromJsonString(ManagedEndpointConfirmedOrigin),
);

export const decodeConfirmedOrigin = Schema.decodeUnknownOption(
  Schema.fromJsonString(ManagedEndpointConfirmedOrigin),
);

export function encodeActivityDestination(
  destination: EnvironmentCloudActivityDestination,
): string {
  return JSON.stringify([
    normalizeSecureRelayUrl(destination.relayUrl) ?? destination.relayUrl,
    destination.cloudUserId,
  ]);
}

const readNonEmptySecretString = (name: string) =>
  ServerSecretStore.ServerSecretStore.pipe(
    Effect.flatMap((secrets) => secrets.get(name)),
    Effect.map((bytes) =>
      Option.isSome(bytes) && bytes.value.length > 0 ? new TextDecoder().decode(bytes.value) : null,
    ),
  );

const readSecretString = (name: string) =>
  readNonEmptySecretString(name).pipe(Effect.orElseSucceed(() => null));

export interface RelayConnection {
  readonly url: string;
  readonly issuer: string;
  readonly environmentCredential: string;
}

export type RelayLink =
  | { readonly status: "unlinked" }
  | { readonly status: "suspended"; readonly reason: EnvironmentCloudLinkSuspension }
  | { readonly status: "active"; readonly connection: RelayConnection };

/** Every reader of the stored link goes through here, so its credential reaches only its own relay. */
export const readRelayLink = (configuredRelayOrigin: string | null) =>
  Effect.all([
    readNonEmptySecretString(RELAY_URL_SECRET),
    readNonEmptySecretString(RELAY_ISSUER_SECRET),
    readNonEmptySecretString(RELAY_ENVIRONMENT_CREDENTIAL_SECRET),
  ]).pipe(
    Effect.map(([url, issuer, environmentCredential]): RelayLink => {
      if (url === null || environmentCredential === null) return { status: "unlinked" };
      const reason = relayLinkSuspension(url, configuredRelayOrigin);
      return reason === null
        ? { status: "active", connection: { url, issuer: issuer ?? url, environmentCredential } }
        : { status: "suspended", reason };
    }),
  );

/** The connection to send through, or `null` when there is none or it cannot be read. */
export const readRelayConnection = (configuredRelayOrigin: string | null) =>
  readRelayLink(configuredRelayOrigin).pipe(
    Effect.map((link) => (link.status === "active" ? link.connection : null)),
    Effect.orElseSucceed(() => null),
  );

export const readActivityPublication = Effect.fn("config.readActivityPublication")(function* (
  secrets: ServerSecretStore.ServerSecretStore["Service"],
) {
  const read = (name: string) =>
    secrets.get(name).pipe(
      Effect.map(
        Option.match({
          onNone: () => null,
          onSome: (bytes) => new TextDecoder().decode(bytes),
        }),
      ),
    );
  const environmentCredential = yield* read(RELAY_ENVIRONMENT_CREDENTIAL_SECRET);
  if (!environmentCredential) return null;
  const [relayUrl, cloudUserId, issuer, revoked, preference, currentCredential] = yield* Effect.all(
    [
      read(RELAY_URL_SECRET),
      read(CLOUD_LINKED_USER_ID),
      read(RELAY_ISSUER_SECRET),
      secrets.get(CLOUD_LINK_REVOKED),
      read(PUBLISH_AGENT_ACTIVITY_SECRET),
      read(RELAY_ENVIRONMENT_CREDENTIAL_SECRET),
    ],
  );
  if (
    !relayUrl ||
    !cloudUserId ||
    currentCredential !== environmentCredential ||
    Option.isSome(revoked)
  ) {
    return null;
  }
  const destination = { relayUrl, cloudUserId };
  return {
    destination,
    url: relayUrl,
    issuer: issuer ?? relayUrl,
    environmentCredential,
    enabled: preference === "true" || preference === encodeActivityDestination(destination),
  };
});

export const readAgentActivityPublishingActive = Effect.fn(
  "config.readAgentActivityPublishingActive",
)(
  function* (
    secrets: ServerSecretStore.ServerSecretStore["Service"],
    configuredRelayOrigin: string | null,
  ) {
    const publication = yield* readActivityPublication(secrets);
    return (
      publication?.enabled === true &&
      relayLinkSuspension(publication.url, configuredRelayOrigin) === null
    );
  },
  Effect.orElseSucceed(() => false),
);

export const readHoldWebhooksWhileOffline = readSecretString(
  HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET,
).pipe(Effect.map((value) => value === "true"));
