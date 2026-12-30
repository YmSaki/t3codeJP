import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  CLI_RELEASE_CHECKSUMS_FILE,
  CLI_RELEASE_REPOSITORY,
  cliArchiveFileName,
  cliReleaseIndexPageUrl,
  type CliArchivePlatformKey,
  newestCliReleaseVersion,
  type CliReleaseChannel,
  type ReleaseUpdateTarget,
} from "@t3tools/shared/cliRelease";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

class CliReleaseIndexError extends Schema.TaggedError<
  CliReleaseIndexError,
  { readonly brand: unique symbol }
>()("CliReleaseIndexError", { reason: Schema.String, cause: Schema.optional(Schema.Defect()) }) {}

const ReleaseIndex = Schema.Array(
  Schema.Struct({
    tag_name: Schema.String,
    draft: Schema.optional(Schema.Boolean),
    assets: Schema.optional(
      Schema.Array(Schema.Struct({ name: Schema.String, id: Schema.optional(Schema.Int) })),
    ),
  }),
);
const decodeReleaseIndex = Schema.decodeUnknownEffect(Schema.fromJsonString(ReleaseIndex));

const RELEASE_INDEX_TIMEOUT = Duration.seconds(30);
const RELEASE_INDEX_MAX_PAGES = 10;

export const githubReleaseToken = (environment: Readonly<Record<string, string | undefined>>) =>
  environment.GH_TOKEN?.trim() || environment.GITHUB_TOKEN?.trim() || undefined;

const searchCliReleases = Effect.fn("cloud.cli_release_index.search")(function* <A>(
  githubToken: string | undefined,
  select: (releases: typeof ReleaseIndex.Type) => A | undefined,
) {
  const httpClient = yield* HttpClient.HttpClient;
  for (let page = 1; page <= RELEASE_INDEX_MAX_PAGES; page += 1) {
    const request = HttpClientRequest.get(cliReleaseIndexPageUrl(page)).pipe(
      HttpClientRequest.setHeader("Accept", "application/vnd.github+json"),
    );
    const authenticatedRequest =
      githubToken === undefined
        ? request
        : HttpClientRequest.setHeader(request, "Authorization", `Bearer ${githubToken}`);
    const body = yield* httpClient.execute(authenticatedRequest).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.text),
      Effect.mapError(
        (cause) => new CliReleaseIndexError({ cause, reason: "Could not list t3 releases." }),
      ),
      Effect.timeoutOrElse({
        duration: RELEASE_INDEX_TIMEOUT,
        orElse: () =>
          Effect.fail(new CliReleaseIndexError({ reason: "Timed out listing t3 releases." })),
      }),
    );
    const releases = yield* decodeReleaseIndex(body).pipe(
      Effect.mapError(
        (cause) =>
          new CliReleaseIndexError({
            cause,
            reason: "The t3 release index had an unexpected shape.",
          }),
      ),
    );
    const match = select(releases);
    if (match !== undefined) return match;
    if (releases.length === 0) break;
  }
  return undefined;
});

export const findNewestCliReleaseVersion = Effect.fn("cloud.cli_release_index.find_newest")(
  function* (channel: CliReleaseChannel, target?: ReleaseUpdateTarget) {
    return yield* searchCliReleases(
      githubReleaseToken(yield* HostProcess.Environment),
      (releases) => newestCliReleaseVersion(releases, channel, target),
    );
  },
);

export interface CliPreview {
  readonly version: string;
  readonly checksums: HttpClientRequest.HttpClientRequest;
  readonly archive: HttpClientRequest.HttpClientRequest;
}

// Drafts are for explicit local updates only. Never forward a credential to a URL from the index.
export const findCliPreview = Effect.fn("cloud.cli_release_index.find_preview")(function* (
  platform: CliArchivePlatformKey,
  requested: string | undefined,
  token: string,
) {
  const assetRequest = (id: number) =>
    HttpClientRequest.get(
      `https://api.github.com/repos/${CLI_RELEASE_REPOSITORY}/releases/assets/${id}`,
    ).pipe(
      HttpClientRequest.setHeader("Accept", "application/octet-stream"),
      HttpClientRequest.setHeader("Authorization", `Bearer ${token}`),
    );
  const preview = yield* searchCliReleases(token, (releases): CliPreview | undefined => {
    for (const release of releases) {
      const version = /^v(\d+\.\d+\.\d+-preview\.\d{8}\.\d+)$/.exec(release.tag_name)?.[1];
      if (version === undefined || (requested !== undefined && version !== requested)) continue;
      const file = cliArchiveFileName(version, platform);
      const archive = release.assets?.find((asset) => asset.name === file)?.id;
      const checksums = release.assets?.find(
        (asset) => asset.name === CLI_RELEASE_CHECKSUMS_FILE,
      )?.id;
      if (archive !== undefined && archive > 0 && checksums !== undefined && checksums > 0) {
        return { version, archive: assetRequest(archive), checksums: assetRequest(checksums) };
      }
    }
    return undefined;
  });
  if (preview === undefined) {
    return yield* new CliReleaseIndexError({
      reason: `No matching preview archive for ${platform} was found. Check access to ${CLI_RELEASE_REPOSITORY}.`,
    });
  }
  return preview;
});
