import type { ServerProvider } from "@t3tools/contracts";
import { canonicalJsonDigest } from "./canonicalDigest.ts";

// Workspace rescans also carry checkedAt, but must still invalidate the catalog.
export function providerCheckBase(providers: ReadonlyArray<ServerProvider>) {
  return providers.map(({ checkedAt: _checkedAt, usageLimits, versionAdvisory, ...provider }) => ({
    ...provider,
    usageLimits: usageLimits && { ...usageLimits, checkedAt: undefined },
    versionAdvisory: versionAdvisory && { ...versionAdvisory, checkedAt: undefined },
  }));
}

export function providerCheckDigest(providers: ReadonlyArray<ServerProvider>) {
  return canonicalJsonDigest(providerCheckBase(providers));
}

export function uniqueProviderIds(providers: ReadonlyArray<ServerProvider>) {
  return new Set(providers.map((provider) => provider.instanceId)).size === providers.length;
}
