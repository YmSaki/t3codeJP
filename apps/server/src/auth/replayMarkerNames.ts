export const DPOP_REPLAY_MARKER_PREFIX = "dpop-proof-";

export const CLOUD_MINT_NONCE_PREFIX = "cloud-mint-nonce-";
export const CLOUD_MINT_JTI_PREFIX = "cloud-mint-jti-";
export const CLOUD_HEALTH_NONCE_PREFIX = "cloud-health-nonce-";
export const CLOUD_HEALTH_JTI_PREFIX = "cloud-health-jti-";

/** Single-use proof markers live in the secret store as plaintext `<prefix>*.bin` files, which
 * are created exclusively and pruned by name, so they stay outside encryption. */
export const REPLAY_MARKER_PREFIXES = [
  DPOP_REPLAY_MARKER_PREFIX,
  CLOUD_MINT_NONCE_PREFIX,
  CLOUD_MINT_JTI_PREFIX,
  CLOUD_HEALTH_NONCE_PREFIX,
  CLOUD_HEALTH_JTI_PREFIX,
] as const;

export const isReplayMarkerName = (name: string) =>
  REPLAY_MARKER_PREFIXES.some((prefix) => name.startsWith(prefix));
