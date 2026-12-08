// @effect-diagnostics nodeBuiltinImport:off -- fixtures compute the digest the release pins.
import * as NodeCrypto from "node:crypto";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopWslRuntimeArchive from "./DesktopWslRuntimeArchive.ts";

const VERSION = "1.2.3";
const FILE_NAME = `t3-${VERSION}-linux-x64.tar.gz`;
const RELEASE_URL = `https://github.com/YmSaki/t3codeJP/releases/download/v${VERSION}/${FILE_NAME}`;
const ARCHIVE = new TextEncoder().encode("the exact linux cli archive bytes");
const sha256 = (bytes: Uint8Array) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");
const MANIFEST = {
  version: VERSION,
  arch: "x64",
  sha256: sha256(ARCHIVE),
  size: ARCHIVE.byteLength,
};

type Respond = (
  request: HttpClientRequest.HttpClientRequest,
) => Effect.Effect<HttpClientResponse.HttpClientResponse, HttpClientError.HttpClientError>;

const ok = (request: HttpClientRequest.HttpClientRequest, body: BodyInit) =>
  Effect.succeed(HttpClientResponse.fromWeb(request, new Response(body, { status: 200 })));

interface Harness {
  readonly cacheDir: string;
  readonly archivePath: string;
  readonly requests: Ref.Ref<ReadonlyArray<string>>;
}

const withArchiveService = <A, E>(
  input: {
    readonly manifest?: unknown;
    readonly appVersion?: string;
    readonly isPackaged?: boolean;
    readonly releaseBaseUrl?: string;
    readonly prepare?: (
      harness: Harness,
    ) => Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem>;
    readonly respond?: Respond;
  },
  body: (
    harness: Harness,
  ) => Effect.Effect<
    A,
    E,
    DesktopWslRuntimeArchive.DesktopWslRuntimeArchive | FileSystem.FileSystem | Path.Path
  >,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-wsl-archive-test-" });
    const resourcesDir = path.join(baseDir, "resources");
    yield* fileSystem.makeDirectory(resourcesDir, { recursive: true });
    if (input.manifest !== null) {
      yield* fileSystem.writeFileString(
        path.join(resourcesDir, "wsl-runtime.json"),
        typeof input.manifest === "string"
          ? input.manifest
          : JSON.stringify(input.manifest ?? MANIFEST),
      );
    }
    const t3Home = path.join(baseDir, "home");
    const cacheDir = path.join(t3Home, "wsl-runtime");
    const harness: Harness = {
      cacheDir,
      archivePath: path.join(cacheDir, FILE_NAME),
      requests: yield* Ref.make<ReadonlyArray<string>>([]),
    };
    yield* input.prepare?.(harness) ?? Effect.void;

    const respond: Respond =
      input.respond ?? ((request) => Effect.die(`unexpected request to ${request.url}`));
    const client = HttpClient.make((request) =>
      Ref.update(harness.requests, (urls) => [...urls, request.url]).pipe(
        Effect.andThen(respond(request)),
      ),
    );

    return yield* body(harness).pipe(
      Effect.provide(
        DesktopWslRuntimeArchive.layer.pipe(
          Layer.provideMerge(
            DesktopEnvironment.layer({
              dirname: "/repo/apps/desktop/src",
              homeDirectory: baseDir,
              platform: "win32",
              processArch: "x64",
              appVersion: input.appVersion ?? VERSION,
              appPath: "/repo",
              isPackaged: input.isPackaged ?? true,
              resourcesPath: resourcesDir,
              runningUnderArm64Translation: false,
            }).pipe(Layer.provide(NodeServices.layer)),
          ),
          Layer.provideMerge(Layer.succeed(HttpClient.HttpClient, client)),
          Layer.provideMerge(
            DesktopConfig.layerTest({
              T3CODE_HOME: t3Home,
              T3CODE_RELEASE_BASE_URL: input.releaseBaseUrl,
            }),
          ),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const pinnedRuntime = Effect.gen(function* () {
  const service = yield* DesktopWslRuntimeArchive.DesktopWslRuntimeArchive;
  return Option.getOrThrow(service.pinned);
});

const assertNoArchive = (harness: Harness) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const entries = yield* fileSystem
      .readDirectory(harness.cacheDir)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    assert.deepEqual(entries, []);
  });

describe("DesktopWslRuntimeArchive", () => {
  it.effect("pins the runtime from the installer manifest", () =>
    withArchiveService({}, () =>
      Effect.gen(function* () {
        const runtime = yield* pinnedRuntime;
        assert.equal(runtime.runtimeId, `sha256-${MANIFEST.sha256}`);
        assert.equal(runtime.sha256, MANIFEST.sha256);
        assert.equal(runtime.arch, "x64");
      }),
    ),
  );

  it.effect("pins nothing for a manifest of another version or a malformed manifest", () =>
    Effect.gen(function* () {
      for (const input of [
        { appVersion: "1.2.4" },
        { manifest: "{not json" },
        { manifest: { ...MANIFEST, sha256: "A".repeat(64) } },
        { manifest: null },
        { isPackaged: false },
      ]) {
        yield* withArchiveService(input, () =>
          Effect.gen(function* () {
            const service = yield* DesktopWslRuntimeArchive.DesktopWslRuntimeArchive;
            assert.isTrue(Option.isNone(service.pinned), JSON.stringify(input));
          }),
        );
      }
    }),
  );

  it.effect("downloads the pinned archive from the fork release, following redirects", () =>
    withArchiveService(
      {
        respond: (request) =>
          request.url === RELEASE_URL
            ? Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  new Response(null, {
                    status: 302,
                    headers: { location: "https://objects.example.test/archive" },
                  }),
                ),
              )
            : ok(request, ARCHIVE),
      },
      (harness) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const archivePath = yield* (yield* pinnedRuntime).acquire;

          assert.equal(archivePath, harness.archivePath);
          assert.deepEqual(yield* fileSystem.readFile(archivePath), ARCHIVE);
          assert.deepEqual(yield* Ref.get(harness.requests), [
            RELEASE_URL,
            "https://objects.example.test/archive",
          ]);
          assert.deepEqual(yield* fileSystem.readDirectory(harness.cacheDir), [FILE_NAME]);
        }),
    ),
  );

  it.effect("downloads from an explicitly configured release mirror", () =>
    withArchiveService(
      {
        releaseBaseUrl: "https://mirror.example.test/t3/releases/download?token=secret",
        respond: (request) => ok(request, ARCHIVE),
      },
      (harness) =>
        Effect.gen(function* () {
          yield* (yield* pinnedRuntime).acquire;
          assert.deepEqual(yield* Ref.get(harness.requests), [
            `https://mirror.example.test/t3/releases/download/v${VERSION}/${FILE_NAME}?token=secret`,
          ]);
        }),
    ),
  );

  it.effect("uses a pre-staged archive without touching the network", () =>
    withArchiveService(
      {
        prepare: (harness) =>
          Effect.gen(function* () {
            const fileSystem = yield* FileSystem.FileSystem;
            yield* fileSystem.makeDirectory(harness.cacheDir, { recursive: true });
            yield* fileSystem.writeFile(harness.archivePath, ARCHIVE);
          }),
      },
      (harness) =>
        Effect.gen(function* () {
          assert.equal(yield* (yield* pinnedRuntime).acquire, harness.archivePath);
          assert.deepEqual(yield* Ref.get(harness.requests), []);
        }),
    ),
  );

  it.effect("replaces a tampered pre-staged archive and removes stale downloads", () =>
    withArchiveService(
      {
        prepare: (harness) =>
          Effect.gen(function* () {
            const fileSystem = yield* FileSystem.FileSystem;
            yield* fileSystem.makeDirectory(harness.cacheDir, { recursive: true });
            yield* fileSystem.writeFileString(harness.archivePath, "tampered");
            yield* fileSystem.writeFileString(`${harness.archivePath}.partial`, "interrupted");
            yield* fileSystem.writeFileString(
              `${harness.cacheDir}/t3-1.2.2-linux-x64.tar.gz`,
              "previous version",
            );
          }),
        respond: (request) => ok(request, ARCHIVE),
      },
      (harness) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          yield* (yield* pinnedRuntime).acquire;

          assert.deepEqual(yield* fileSystem.readFile(harness.archivePath), ARCHIVE);
          assert.deepEqual(yield* fileSystem.readDirectory(harness.cacheDir), [FILE_NAME]);
          assert.equal((yield* Ref.get(harness.requests)).length, 1);
        }),
    ),
  );

  it.effect("never keeps an archive that fails download or verification", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<{
        readonly name: string;
        readonly reason: DesktopWslRuntimeArchive.DesktopWslRuntimeArchiveError["reason"];
        readonly respond: Respond;
        readonly releaseBaseUrl?: string;
      }> = [
        {
          name: "malformed release mirror",
          reason: "download-failed",
          releaseBaseUrl: "not a url",
          respond: (request) => ok(request, ARCHIVE),
        },
        {
          name: "missing release asset",
          reason: "download-failed",
          respond: (request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(request, new Response("Not Found", { status: 404 })),
            ),
        },
        {
          name: "network failure",
          reason: "download-failed",
          respond: (request) =>
            Effect.fail(
              new HttpClientError.HttpClientError({
                reason: new HttpClientError.TransportError({ request }),
              }),
            ),
        },
        {
          name: "tampered bytes",
          reason: "digest-mismatch",
          respond: (request) => ok(request, new TextEncoder().encode("tampered linux archive")),
        },
        {
          name: "wrong version's bytes of the same size",
          reason: "digest-mismatch",
          respond: (request) =>
            ok(
              request,
              ARCHIVE.map((byte) => byte ^ 1),
            ),
        },
        {
          name: "interrupted body",
          reason: "download-failed",
          respond: (request) =>
            ok(
              request,
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(ARCHIVE.slice(0, 4));
                  controller.error(new Error("connection reset"));
                },
              }),
            ),
        },
      ];
      for (const testCase of cases) {
        yield* withArchiveService(
          {
            respond: testCase.respond,
            ...(testCase.releaseBaseUrl === undefined
              ? {}
              : { releaseBaseUrl: testCase.releaseBaseUrl }),
          },
          (harness) =>
            Effect.gen(function* () {
              const exit = yield* Effect.exit((yield* pinnedRuntime).acquire);
              assert.isTrue(Exit.isFailure(exit), testCase.name);
              const error = Option.getOrThrow(Exit.findErrorOption(exit));
              assert.equal(error.reason, testCase.reason, testCase.name);
              assert.include(error.message, harness.cacheDir, testCase.name);
              assert.include(error.message, FILE_NAME, testCase.name);
              yield* assertNoArchive(harness);
            }),
        );
      }
    }),
  );

  it.effect("keeps another version's archive when this version cannot be fetched", () =>
    withArchiveService(
      {
        prepare: (harness) =>
          Effect.gen(function* () {
            const fileSystem = yield* FileSystem.FileSystem;
            yield* fileSystem.makeDirectory(harness.cacheDir, { recursive: true });
            yield* fileSystem.writeFileString(
              `${harness.cacheDir}/t3-1.2.2-linux-x64.tar.gz`,
              "pre-staged rollback archive",
            );
          }),
        respond: (request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response("Not Found", { status: 404 })),
          ),
      },
      (harness) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const exit = yield* Effect.exit((yield* pinnedRuntime).acquire);

          assert.isTrue(Exit.isFailure(exit));
          assert.deepEqual(yield* fileSystem.readDirectory(harness.cacheDir), [
            "t3-1.2.2-linux-x64.tar.gz",
          ]);
        }),
    ),
  );

  it.effect("removes the partial download when acquisition is interrupted mid-transfer", () => {
    let signalSecondPull: () => void = () => undefined;
    const secondPull = new Promise<void>((resolve) => {
      signalSecondPull = resolve;
    });
    let pulls = 0;
    return withArchiveService(
      {
        respond: (request) =>
          ok(
            request,
            new ReadableStream<Uint8Array>({
              pull(controller) {
                pulls += 1;
                if (pulls === 1) {
                  controller.enqueue(ARCHIVE.slice(0, 4));
                  return;
                }
                signalSecondPull();
                return new Promise<void>(() => undefined);
              },
            }),
          ),
      },
      (harness) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const fiber = yield* Effect.forkChild((yield* pinnedRuntime).acquire);
          yield* Effect.promise(() => secondPull);
          assert.isTrue(yield* fileSystem.exists(`${harness.archivePath}.partial`));

          yield* Fiber.interrupt(fiber);

          assert.deepEqual(yield* fileSystem.readDirectory(harness.cacheDir), []);
        }),
    );
  });

  it.effect("serializes concurrent acquisitions into one download", () => {
    let requestStarted: Deferred.Deferred<void> | undefined;
    let releaseRequest: Deferred.Deferred<void> | undefined;
    return withArchiveService(
      {
        respond: (request) =>
          Effect.gen(function* () {
            yield* Deferred.succeed(requestStarted!, undefined);
            yield* Deferred.await(releaseRequest!);
            return yield* ok(request, ARCHIVE);
          }),
      },
      (harness) =>
        Effect.gen(function* () {
          requestStarted = yield* Deferred.make<void>();
          releaseRequest = yield* Deferred.make<void>();
          const runtime = yield* pinnedRuntime;
          const first = yield* Effect.forkChild(runtime.acquire);
          yield* Deferred.await(requestStarted);
          const second = yield* Effect.forkChild(runtime.acquire, { startImmediately: true });
          yield* Deferred.succeed(releaseRequest, undefined);

          assert.equal(yield* Fiber.join(first), harness.archivePath);
          assert.equal(yield* Fiber.join(second), harness.archivePath);
          assert.deepEqual(yield* Ref.get(harness.requests), [RELEASE_URL]);
        }),
    );
  });
});
