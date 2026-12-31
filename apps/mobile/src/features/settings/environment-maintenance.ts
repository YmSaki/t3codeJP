import type { ExecutionEnvironmentPlatform } from "@t3tools/contracts/environment";
import {
  AuthEnvironmentMaintainScope,
  sessionGrantsScope,
  type AuthSessionState,
} from "@t3tools/contracts/auth";
import type { ExecutionEnvironmentCapabilities } from "@t3tools/contracts/environment";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  CLI_RELEASES_PAGE_URL,
  cliArchivePlatformKey,
  cliReleaseChannelOf,
  cliReleaseIndexPageUrl,
  desktopUpdateChannelOf,
  newestCliReleaseVersion,
  releaseUpdateInstaller,
  type ReleaseUpdateTarget,
} from "@t3tools/shared/cliRelease";
import { compareSemverVersions } from "@t3tools/shared/semver";
import { getMessages, msg } from "gt-react-native";
import * as Schema from "effect/Schema";

export function canMaintainEnvironment(session: AuthSessionState | null, connected: boolean) {
  return (
    connected &&
    session?.authenticated === true &&
    sessionGrantsScope(session, AuthEnvironmentMaintainScope)
  );
}

export function supportsEnvironmentUpdate(
  capabilities: Pick<ExecutionEnvironmentCapabilities, "serverSelfUpdate" | "desktopAppUpdate">,
) {
  return (
    capabilities.serverSelfUpdate !== undefined &&
    (capabilities.serverSelfUpdate !== "desktop-managed" || capabilities.desktopAppUpdate === true)
  );
}

export function canUpdateEnvironmentProvider(provider: ServerProvider) {
  const compatibility = provider.compatibilityAdvisory?.latestVersionStatus;
  return (
    provider.installed &&
    provider.availability !== "unavailable" &&
    provider.versionAdvisory?.status === "behind_latest" &&
    provider.versionAdvisory.canUpdate &&
    provider.versionAdvisory.latestVersion !== null &&
    compatibility !== "broken" &&
    compatibility !== "unsupported" &&
    provider.updateState?.status !== "running" &&
    provider.updateState?.status !== "queued"
  );
}

const Release = Schema.Struct({
  tag_name: Schema.String,
  draft: Schema.optionalKey(Schema.Boolean),
  assets: Schema.optionalKey(Schema.Array(Schema.Struct({ name: Schema.String }))),
});
const decodeRelease = Schema.decodeUnknownSync(Release);
const decodeReleases = Schema.decodeUnknownSync(Schema.Array(Release));

async function fetchReleases(url: string, accept: string, signal: AbortSignal) {
  const response = await fetch(url, { signal, headers: { Accept: accept } });
  if (!response.ok) {
    throw new Error(
      (await getMessages())(
        msg`Could not check releases (${{ status: response.status }}). Try again.`,
      ),
    );
  }
  return response;
}

/** Only a release listing what the environment installs from counts: a Windows-only release has no
 * macOS archive and no Linux desktop feed. A platform without archives is refused rather than
 * offered unfiltered releases. */
export async function findEnvironmentUpdate(
  currentVersion: string,
  { os, arch }: Pick<ExecutionEnvironmentPlatform, "os" | "arch">,
  capabilities: Pick<ExecutionEnvironmentCapabilities, "serverSelfUpdate" | "desktopAppUpdate">,
  signal: AbortSignal,
) {
  const platform = os === "windows" ? "win32" : os;
  const archive = platform === "unknown" ? undefined : cliArchivePlatformKey(platform, arch);
  if (archive === undefined) {
    throw new Error(
      (await getMessages())(msg("Updates are not published for this machine's platform.")),
    );
  }
  const installer = releaseUpdateInstaller(capabilities);
  if (installer === "disabled") return null;
  const target: ReleaseUpdateTarget =
    installer === "desktop"
      ? { installer: "desktop", platform, arch }
      : { installer: "cli", archive };
  // A desktop app follows its update track, which takes a preview build to Stable.
  const channel =
    target.installer === "cli"
      ? cliReleaseChannelOf(currentVersion)
      : desktopUpdateChannelOf(currentVersion) === "nightly"
        ? "nightly"
        : "stable";
  // Public release pages avoid the anonymous API quota shared by devices on the same network.
  const response = await fetchReleases(
    channel === "stable" ? `${CLI_RELEASES_PAGE_URL}/latest` : `${CLI_RELEASES_PAGE_URL}.atom`,
    channel === "stable" ? "application/json" : "application/atom+xml",
    signal,
  );
  const releases =
    channel === "stable"
      ? [decodeRelease(await response.json())]
      : Array.from(
          (await response.text()).matchAll(
            /<id>tag:github\.com,2008:Repository\/\d+\/([^<]+)<\/id>/g,
          ),
          ([, tag_name = ""]) => ({ tag_name }),
        );
  const feedVersion = newestCliReleaseVersion(releases, channel);
  if (feedVersion !== undefined && compareSemverVersions(feedVersion, currentVersion) <= 0) {
    return null;
  }
  // Neither public page lists assets, so the API confirms a newer release has this archive.
  // Paging also finds a published preview that later nightlies pushed out of the ten-entry feed.
  let version: string | undefined;
  for (let page = 1; version === undefined; page++) {
    const response = await fetchReleases(
      cliReleaseIndexPageUrl(page),
      "application/vnd.github+json",
      signal,
    );
    const releases = decodeReleases(await response.json());
    version = newestCliReleaseVersion(releases, channel, target);
    if (releases.length < 100) break;
  }

  if (version === undefined)
    throw new Error((await getMessages())(msg`No ${{ channel }} release was found.`));
  return compareSemverVersions(version, currentVersion) > 0 ? version : null;
}
