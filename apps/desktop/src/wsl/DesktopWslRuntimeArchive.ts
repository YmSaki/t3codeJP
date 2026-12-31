// oxlint-disable effecttsgo/node-builtin-import -- Effect's Digest hashes whole buffers; the ~180 MB archive is hashed as it streams.
import * as NodeCrypto from "node:crypto";

import { CLI_RELEASES_PAGE_URL, cliReleaseAssetUrl } from "@t3tools/shared/cliRelease";
import {
  WSL_RUNTIME_MANIFEST_FILE,
  WslRuntimeManifestJson,
  wslRuntimeArchiveFileName,
  wslRuntimeId,
} from "@t3tools/shared/wslRuntimeManifest";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";

// A ~180 MB archive over a slow link; a stalled transfer must still end so WSL can be retried.
const DOWNLOAD_TIMEOUT = Duration.minutes(20);
const CACHE_DIRECTORY_NAME = "wsl-runtime";
// Archives of other versions, and downloads a crash left behind, can never match this build's pin.
const STALE_ENTRY_PATTERN = /^t3-.+-linux-(?:x64|arm64)\.tar\.gz(?:\.partial)?$/;
const decodeManifest = Schema.decodeOption(WslRuntimeManifestJson);

export class DesktopWslRuntimeArchiveError extends Schema.TaggedError<DesktopWslRuntimeArchiveError>()(
  "DesktopWslRuntimeArchiveError",
  {
    reason: Schema.Literals(["download-failed", "digest-mismatch", "cache-unwritable"]),
    fileName: Schema.String,
    version: Schema.String,
    cacheDirectory: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    const problem =
      this.reason === "download-failed"
        ? `Could not download ${this.fileName} from the T3CodeJP v${this.version} release`
        : this.reason === "digest-mismatch"
          ? `The downloaded ${this.fileName} does not match the SHA-256 this build expects`
          : `Could not save ${this.fileName} in ${this.cacheDirectory}`;
    return `${problem}. To install it offline, download ${this.fileName} from ${CLI_RELEASES_PAGE_URL}/tag/v${this.version}, place it in ${this.cacheDirectory}, and retry.`;
  }
}

export interface PinnedWslRuntime {
  readonly runtimeId: string;
  readonly sha256: string;
  readonly arch: "x64" | "arm64";
  // A Windows path to the pinned archive, verified against its digest.
  readonly acquire: Effect.Effect<string, DesktopWslRuntimeArchiveError>;
  // Removes other versions' archives and leftover partials; call once this version is deployed.
  readonly pruneOtherVersions: Effect.Effect<void>;
}

export class DesktopWslRuntimeArchive extends Context.Service<
  DesktopWslRuntimeArchive,
  {
    // None for development and for packages built without a WSL runtime: they never download one.
    readonly pinned: Option.Option<PinnedWslRuntime>;
  }
>()("@t3tools/desktop/wsl/DesktopWslRuntimeArchive") {}

const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const httpClient = yield* HttpClient.HttpClient;
  const releaseBaseUrl = Option.getOrUndefined((yield* DesktopConfig.DesktopConfig).releaseBaseUrl);
  const none = DesktopWslRuntimeArchive.of({ pinned: Option.none() });
  if (!environment.isPackaged) return none;

  const manifestPath = environment.path.join(environment.resourcesPath, WSL_RUNTIME_MANIFEST_FILE);
  const manifestText = yield* fileSystem
    .readFileString(manifestPath)
    .pipe(Effect.option, Effect.map(Option.getOrUndefined));
  if (manifestText === undefined) return none;
  const decoded = decodeManifest(manifestText);
  if (Option.isNone(decoded) || decoded.value.version !== environment.appVersion) {
    yield* Effect.logWarning(
      "Ignoring the WSL runtime manifest because it is invalid or names another version.",
      { manifestPath },
    );
    return none;
  }
  const manifest = decoded.value;

  const fileName = wslRuntimeArchiveFileName(manifest);
  const cacheDirectory = environment.path.join(environment.baseDir, CACHE_DIRECTORY_NAME);
  const archivePath = environment.path.join(cacheDirectory, fileName);
  const partialPath = `${archivePath}.partial`;
  const client = httpClient.pipe(HttpClient.followRedirects(10), HttpClient.filterStatusOk);
  const fail = (reason: DesktopWslRuntimeArchiveError["reason"], cause?: unknown) =>
    new DesktopWslRuntimeArchiveError({
      reason,
      fileName,
      version: manifest.version,
      cacheDirectory,
      ...(cause === undefined ? {} : { cause }),
    });

  const matchesPin = <E>(bytes: Stream.Stream<Uint8Array, E>) =>
    bytes.pipe(
      Stream.runFold(
        () => ({ hash: NodeCrypto.createHash("sha256"), size: 0 }),
        (state, chunk) => {
          state.hash.update(chunk);
          state.size += chunk.byteLength;
          return state;
        },
      ),
      Effect.map(
        (state) => state.size === manifest.size && state.hash.digest("hex") === manifest.sha256,
      ),
    );

  const removeStaleEntries = Effect.gen(function* () {
    const entries = yield* fileSystem.readDirectory(cacheDirectory);
    yield* Effect.forEach(
      entries.filter((entry) => entry !== fileName && STALE_ENTRY_PATTERN.test(entry)),
      (entry) => fileSystem.remove(environment.path.join(cacheDirectory, entry), { force: true }),
      { discard: true },
    );
  });

  // Only a verified download is renamed to the final name; failure, timeout or interruption
  // removes just this attempt's partial file.
  const download = Effect.gen(function* () {
    // A malformed mirror must fail only the WSL install, not the app's startup.
    const url = yield* Effect.try({
      try: () => cliReleaseAssetUrl(manifest.version, fileName, releaseBaseUrl),
      catch: (cause) => fail("download-failed", cause),
    });
    const response = yield* client
      .get(url)
      .pipe(Effect.mapError((cause) => fail("download-failed", cause)));
    yield* response.stream.pipe(
      Stream.run(fileSystem.sink(partialPath)),
      Effect.mapError((cause) =>
        fail(cause._tag === "PlatformError" ? "cache-unwritable" : "download-failed", cause),
      ),
    );
    const verified = yield* matchesPin(fileSystem.stream(partialPath)).pipe(
      Effect.mapError((cause) => fail("cache-unwritable", cause)),
    );
    if (!verified) return yield* fail("digest-mismatch");
    yield* fileSystem
      .rename(partialPath, archivePath)
      .pipe(Effect.mapError((cause) => fail("cache-unwritable", cause)));
  }).pipe(
    Effect.timeoutOrElse({
      duration: DOWNLOAD_TIMEOUT,
      orElse: () => Effect.fail(fail("download-failed")),
    }),
    Effect.ensuring(fileSystem.remove(partialPath, { force: true }).pipe(Effect.ignore)),
  );

  const semaphore = yield* Semaphore.make(1);
  const acquire = semaphore
    .withPermits(1)(
      Effect.gen(function* () {
        yield* fileSystem
          .makeDirectory(cacheDirectory, { recursive: true })
          .pipe(Effect.mapError((cause) => fail("cache-unwritable", cause)));
        // A pre-staged or earlier download is reused only after the same verification.
        const cached = yield* matchesPin(fileSystem.stream(archivePath)).pipe(
          Effect.orElseSucceed(() => false),
        );
        // A rejected file stays until a verified download replaces it.
        if (!cached) yield* download;
        return archivePath;
      }),
    )
    .pipe(Effect.withSpan("desktop.wsl.runtimeArchive.acquire"));
  // Under the same permit, so it never removes the partial file of a running download.
  const pruneOtherVersions = semaphore
    .withPermits(1)(removeStaleEntries.pipe(Effect.ignore))
    .pipe(Effect.withSpan("desktop.wsl.runtimeArchive.pruneOtherVersions"));

  return DesktopWslRuntimeArchive.of({
    pinned: Option.some({
      runtimeId: wslRuntimeId(manifest),
      sha256: manifest.sha256,
      arch: manifest.arch,
      acquire,
      pruneOtherVersions,
    }),
  });
});

export const layer = Layer.effect(DesktopWslRuntimeArchive, make);

export const layerTest = (pinned: Option.Option<PinnedWslRuntime> = Option.none()) =>
  Layer.succeed(DesktopWslRuntimeArchive, DesktopWslRuntimeArchive.of({ pinned }));
