import type { ManagedPolicyOrigin } from "@t3tools/contracts/managedPolicy";
import {
  managedInheritedFeedRefusal,
  managedNightlyDeniedMessage,
  managedUpdatesMessage,
  type ManagedPolicyDocument,
} from "@t3tools/contracts/managedPolicy";
import type { CliReleaseChannel } from "@t3tools/shared/cliRelease";

type Policy = {
  readonly origin: ManagedPolicyOrigin;
  readonly document: ManagedPolicyDocument | undefined;
};

/**
 * The update mirror the policy sends updates to, or `undefined` for the public releases. It wins
 * over the environment, which a user can set.
 */
export function managedUpdateMirror(policy: Policy) {
  const { document } = policy;
  const feedUrl = document?.limits?.updates?.feedUrl;
  return feedUrl === undefined ||
    document === undefined ||
    managedInheritedFeedRefusal(policy) !== undefined
    ? undefined
    : { organization: document.organization, feedUrl };
}

/**
 * Why the managed policy refuses an update a user or maintainer asked for, or `undefined` when it
 * allows it. Background downloads follow the same limits as explicit requests.
 * Pass `targetChannel` when the caller picks the release; the desktop app gates its own channel.
 */
export function managedUpdateRefusal(
  policy: Policy,
  targetChannel?: CliReleaseChannel,
): string | undefined {
  const { document } = policy;
  const updates = document?.limits?.updates;
  if (document === undefined || updates === undefined) return undefined;
  const inherited = managedInheritedFeedRefusal(policy);
  if (inherited !== undefined) return inherited;
  if (updates.mode === "off") return managedUpdatesMessage(document.organization);
  if (updates.allowNightly === false && targetChannel !== undefined && targetChannel !== "stable") {
    return managedNightlyDeniedMessage(document.organization);
  }
  return undefined;
}
