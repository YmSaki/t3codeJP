import type { EnvironmentCloudLinkSuspension } from "@t3tools/contracts/environmentHttp";
import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";
import * as Schema from "effect/Schema";

/** The public identifiers a T3 Connect credential was issued for. */
export const ConnectAuthority = Schema.Struct({
  /** Clerk Frontend API origin that issued and refreshes the token. */
  issuer: Schema.String,
  clientId: Schema.String,
  /** Relay origin that receives the token as a bearer credential. */
  relayOrigin: Schema.String,
});
export type ConnectAuthority = typeof ConnectAuthority.Type;

export const ConnectAuthorityMismatch = Schema.Literals(["unbound", "issuer", "client", "relay"]);
export type ConnectAuthorityMismatch = typeof ConnectAuthorityMismatch.Type;

/** `null` when a credential bound to `stored` may be sent to `current`. */
export function connectAuthorityMismatch(
  stored: ConnectAuthority | undefined,
  current: ConnectAuthority,
): ConnectAuthorityMismatch | null {
  if (stored === undefined) return "unbound";
  if (stored.issuer !== current.issuer) return "issuer";
  if (stored.clientId !== current.clientId) return "client";
  if (stored.relayOrigin !== current.relayOrigin) return "relay";
  return null;
}

/** `null` when an environment link made through `storedRelayUrl` may send to the configured relay. */
export function relayLinkSuspension(
  storedRelayUrl: string,
  configuredRelayOrigin: string | null,
): EnvironmentCloudLinkSuspension | null {
  if (configuredRelayOrigin === null) return "relay_unconfigured";
  return normalizeSecureRelayUrl(storedRelayUrl) === configuredRelayOrigin ? null : "relay_changed";
}
