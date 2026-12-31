import type { EnvironmentCloudLinkSuspension } from "@t3tools/contracts/environmentHttp";
import type { EnvironmentCloudActivityDestination } from "@t3tools/contracts/environmentHttp";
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
export const CLOUD_MINT_KEY_MANIFEST = "cloud-mint-key-manifest";
export const CLOUD_ENDPOINT_RUNTIME_CONFIG = "cloud-endpoint-runtime-config";
export const CLOUD_ENDPOINT_CONFIRMED_ORIGIN = "cloud-endpoint-confirmed-origin";
export const CLOUD_LINKED_USER_ID = "cloud-linked-user-id";
export const RELAY_URL_SECRET = "cloud-relay-url";
export const RELAY_ISSUER_SECRET = "cloud-relay-issuer";
export const RELAY_ENVIRONMENT_CREDENTIAL_SECRET = "cloud-relay-environment-credential";
export const PUBLISH_AGENT_ACTIVITY_SECRET = "cloud-publish-agent-activity";
export const AGENT_ACTIVITY_PENDING_REMOVALS_SECRET = "cloud-agent-activity-pending-removals";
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

const connectionPrefix = "t3-link-v1:";
const decodeConnection = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      url: Schema.String,
      issuer: Schema.String,
      environmentCredential: Schema.String,
    }),
  ),
);

export const encodeRelayConnection = (connection: RelayConnection) =>
  connectionPrefix + JSON.stringify(connection);

// New writes commit the whole connection by one secret-store rename. A legacy reader
// spanning the upgrade must discard its snapshot when the credential slot changes.
export const readStoredRelayConnection = Effect.fn("config.readStoredRelayConnection")(function* (
  secrets: ServerSecretStore.ServerSecretStore["Service"],
) {
  const read = (name: string) =>
    secrets
      .get(name)
      .pipe(
        Effect.map((bytes) =>
          Option.isSome(bytes) ? new TextDecoder().decode(bytes.value) : null,
        ),
      );
  const value = yield* read(RELAY_ENVIRONMENT_CREDENTIAL_SECRET);
  if (!value) return null;
  if (value.startsWith(connectionPrefix))
    return Option.getOrNull(decodeConnection(value.slice(connectionPrefix.length)));
  const [url, issuer] = yield* Effect.all([read(RELAY_URL_SECRET), read(RELAY_ISSUER_SECRET)], {
    concurrency: 2,
  });
  if (!url || (yield* read(RELAY_ENVIRONMENT_CREDENTIAL_SECRET)) !== value) return null;
  return { url, issuer: issuer || url, environmentCredential: value };
});

export const readRelayLink = (configuredRelayOrigin: string | null) =>
  ServerSecretStore.ServerSecretStore.pipe(
    Effect.flatMap(readStoredRelayConnection),
    Effect.map((connection): RelayLink => {
      if (!connection) return { status: "unlinked" };
      const reason = relayLinkSuspension(connection.url, configuredRelayOrigin);
      return reason === null ? { status: "active", connection } : { status: "suspended", reason };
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
  const connection = yield* readStoredRelayConnection(secrets);
  if (!connection) return null;
  const cloudUserId = yield* read(CLOUD_LINKED_USER_ID);
  const revoked = yield* secrets.get(CLOUD_LINK_REVOKED);
  const preference = yield* read(PUBLISH_AGENT_ACTIVITY_SECRET);
  const current = yield* readStoredRelayConnection(secrets);
  if (
    !cloudUserId ||
    Option.isSome(revoked) ||
    current?.environmentCredential !== connection.environmentCredential ||
    current.url !== connection.url ||
    current.issuer !== connection.issuer
  )
    return null;
  const destination = { relayUrl: connection.url, cloudUserId };
  return {
    destination,
    ...connection,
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
