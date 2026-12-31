import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { currentDesktopBootstrapToken } from "@t3tools/shared/desktopBootstrapToken";
import {
  DESKTOP_READINESS_CHALLENGE_PARAM,
  DESKTOP_READINESS_PROOF_PATH,
  desktopReadinessProof,
} from "@t3tools/shared/desktopReadinessProof";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopManagedPolicy from "../app/DesktopManagedPolicy.ts";
import * as DesktopBackendConfiguration from "./DesktopBackendConfiguration.ts";
import * as DesktopShellEnvironment from "../shell/DesktopShellEnvironment.ts";
import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopServerExposure from "./DesktopServerExposure.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopWslEnvironment from "../wsl/DesktopWslEnvironment.ts";
import * as DesktopWslRuntimeArchive from "../wsl/DesktopWslRuntimeArchive.ts";
import * as DesktopWslServerTree from "../wsl/DesktopWslServerTree.ts";

const layerShellEnvironment = (prepared = true, awaitDiscovery = Effect.succeed(prepared)) =>
  Layer.succeed(DesktopShellEnvironment.DesktopShellEnvironment, {
    installIntoProcess: Effect.succeed(prepared),
    awaitDiscovery,
    awaitUserShellDiscovery: Effect.succeed(prepared),
    discoveryFinished: Effect.succeed(prepared),
    updates: Stream.empty,
  });

const layerBackendConfiguration = <EArchive = never, RArchive = never>(
  shell = layerShellEnvironment(),
  layerArchive: Layer.Layer<
    DesktopWslRuntimeArchive.DesktopWslRuntimeArchive,
    EArchive,
    RArchive
  > = DesktopWslRuntimeArchive.layerTest(),
) =>
  DesktopBackendConfiguration.layer.pipe(
    Layer.provide(shell),
    Layer.provide(DesktopState.layer),
    Layer.provide(layerArchive),
  );

// A pre-staged release archive the real archive service verifies against its manifest.
const STAGED_ARCHIVE = "linux cli archive 1.2.3";
const STAGED_ARCHIVE_SHA256 = "7fde894a47dc5dce40e36c6acc8724238cb45cbd96e951512745a04b8205ad2a";

const layerServerExposure = Layer.succeed(DesktopServerExposure.DesktopServerExposure, {
  getState: Effect.die("unexpected getState"),
  backendConfig: Effect.succeed({
    port: 4888,
    bindHost: "0.0.0.0",
    httpBaseUrl: new URL("http://127.0.0.1:4888"),
    tailscaleServeEnabled: true,
    tailscaleServePort: 8443,
  }),
  configureFromSettings: () => Effect.die("unexpected configureFromSettings"),
  setMode: () => Effect.die("unexpected setMode"),
  setTailscaleServeEnabled: () => Effect.die("unexpected setTailscaleServeEnabled"),
  disableRetiredTailscaleServe: Effect.void,
  getAdvertisedEndpoints: Effect.succeed([]),
} satisfies DesktopServerExposure.DesktopServerExposure["Service"]);

function layerEnvironment(
  baseDir: string,
  options?: {
    readonly appPath?: string;
    readonly dirname?: string;
    readonly isPackaged?: boolean;
    readonly devServerUrl?: string;
    readonly platform?: NodeJS.Platform;
    readonly resourcesPath?: string;
    readonly appVersion?: string;
    readonly processArch?: NodeJS.Architecture;
    readonly otlpTracesUrl?: string;
    readonly otlpMetricsUrl?: string;
    readonly otlpLogsUrl?: string;
  },
) {
  return DesktopEnvironment.layer({
    dirname: options?.dirname ?? "/repo/apps/desktop/src",
    homeDirectory: baseDir,
    platform: options?.platform ?? "darwin",
    processArch: options?.processArch ?? "x64",
    appVersion: options?.appVersion ?? "1.2.3",
    appPath: options?.appPath ?? "/repo",
    isPackaged: options?.isPackaged ?? true,
    resourcesPath: options?.resourcesPath ?? "/missing/resources",
    runningUnderArm64Translation: false,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        DesktopConfig.layerTest({
          T3CODE_HOME: baseDir,
          T3CODE_PORT: "9999",
          T3CODE_MODE: "desktop",
          T3CODE_DESKTOP_LAN_HOST: "192.168.1.50",
          VITE_DEV_SERVER_URL: options?.devServerUrl,
          T3CODE_OTLP_TRACES_URL: options?.otlpTracesUrl,
          T3CODE_OTLP_METRICS_URL: options?.otlpMetricsUrl,
          T3CODE_OTLP_LOGS_URL: options?.otlpLogsUrl,
        }),
      ),
    ),
  );
}

const withHarness = <A, E, R>(
  effect: Effect.Effect<
    A,
    E,
    | R
    | DesktopEnvironment.DesktopEnvironment
    | DesktopAppSettings.DesktopAppSettings
    | FileSystem.FileSystem
    | DesktopBackendConfiguration.DesktopBackendConfiguration
  >,
  prepared = true,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const baseDir = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "t3-desktop-backend-config-test-",
    });

    return yield* effect.pipe(
      Effect.provide(
        layerBackendConfiguration(layerShellEnvironment(prepared)).pipe(
          Layer.provideMerge(layerServerExposure),
          Layer.provideMerge(DesktopAppSettings.layerTest()),
          Layer.provideMerge(DesktopWslEnvironment.layerTest()),
          Layer.provideMerge(DesktopWslServerTree.layerTest()),
          Layer.provideMerge(layerEnvironment(baseDir)),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

interface PackagedWslHarnessContext {
  readonly baseDir: string;
  readonly archivePath: string;
  readonly archiveHash: string;
  readonly mountedAppRoot: string;
  readonly mountedEntryPath: string;
}

const withPackagedWslHarness = <A, E, R>(
  input: {
    readonly archiveHash: string;
    // Replaces the default acquisition, which yields `archivePath`.
    readonly acquire?: Effect.Effect<
      string,
      DesktopWslRuntimeArchive.DesktopWslRuntimeArchiveError
    >;
    // Uses the real archive service over a manifest and a pre-staged `STAGED_ARCHIVE`.
    readonly stagedArchive?: boolean;
    readonly wsl: (
      context: PackagedWslHarnessContext,
    ) => DesktopWslEnvironment.DesktopWslEnvironmentTestStub;
    readonly forbidFallback?: string;
    readonly cleanupLegacy?: Effect.Effect<void>;
    readonly forbidCleanup?: string;
  },
  effect: (
    context: PackagedWslHarnessContext,
  ) => Effect.Effect<
    A,
    E,
    R | FileSystem.FileSystem | Path.Path | DesktopBackendConfiguration.DesktopBackendConfiguration
  >,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "t3-desktop-backend-config-test-",
    });
    const archivePath = path.join(baseDir, "wsl-runtime", "t3-1.2.3-linux-x64.tar.gz");
    const mountedAppRoot = "/mnt/c/app.asar.unpacked";
    const mountedEntryPath = path.join(baseDir, "app.asar.unpacked/apps/server/dist/bin.mjs");
    yield* fileSystem.makeDirectory(path.dirname(mountedEntryPath), { recursive: true });
    yield* fileSystem.writeFileString(mountedEntryPath, "");

    const context = {
      baseDir,
      archivePath,
      archiveHash: input.archiveHash,
      mountedAppRoot,
      mountedEntryPath,
    } satisfies PackagedWslHarnessContext;
    const layerServerTree = input.forbidFallback
      ? Layer.succeed(
          DesktopWslServerTree.DesktopWslServerTree,
          DesktopWslServerTree.DesktopWslServerTree.of({
            ensure: Effect.die(input.forbidFallback),
            cleanupLegacy: input.forbidCleanup
              ? Effect.die(input.forbidCleanup)
              : (input.cleanupLegacy ?? Effect.void),
          }),
        )
      : DesktopWslServerTree.layerTest({
          result: { ok: true, root: path.join(baseDir, "app.asar.unpacked") },
          cleanupLegacy: input.cleanupLegacy ?? Effect.void,
        });

    if (input.stagedArchive) {
      yield* fileSystem.writeFileString(
        path.join(baseDir, "wsl-runtime.json"),
        JSON.stringify({
          version: "1.2.3",
          arch: "x64",
          sha256: STAGED_ARCHIVE_SHA256,
          size: STAGED_ARCHIVE.length,
        }),
      );
      yield* fileSystem.makeDirectory(path.dirname(archivePath), { recursive: true });
      yield* fileSystem.writeFileString(archivePath, STAGED_ARCHIVE);
    }
    const layerArchive = input.stagedArchive
      ? DesktopWslRuntimeArchive.layer.pipe(
          Layer.provide(
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make(() => Effect.die("a pre-staged archive must not be downloaded")),
            ),
          ),
          Layer.provide(DesktopConfig.layerTest({})),
        )
      : DesktopWslRuntimeArchive.layerTest(
          Option.some({
            runtimeId: `sha256-${input.archiveHash}`,
            sha256: input.archiveHash,
            arch: "x64",
            acquire: input.acquire ?? Effect.succeed(archivePath),
            pruneOtherVersions: Effect.void,
          }),
        );

    return yield* effect(context).pipe(
      Effect.provide(
        layerBackendConfiguration(layerShellEnvironment(), layerArchive).pipe(
          Layer.provideMerge(layerServerExposure),
          Layer.provideMerge(DesktopAppSettings.layerTest()),
          Layer.provideMerge(layerServerTree),
          Layer.provideMerge(
            DesktopWslEnvironment.layerTest({
              isAvailable: true,
              distros: [{ name: "Ubuntu", isDefault: true, version: 2 }],
              windowsToWslPath: () => Option.some(mountedAppRoot),
              getDistroIp: () => Option.some("172.27.0.99"),
              ...input.wsl(context),
            }),
          ),
          Layer.provideMerge(
            layerEnvironment(baseDir, {
              appPath: baseDir,
              platform: "win32",
              resourcesPath: baseDir,
            }),
          ),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

describe("DesktopBackendConfiguration", () => {
  it.effect("resolvePrimary produces a stable scoped bootstrap token", () =>
    withHarness(
      Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const configuration = yield* DesktopBackendConfiguration.DesktopBackendConfiguration;

        const first = yield* configuration.resolvePrimary;
        assert.isUndefined(first.bootstrap.officialConnectEnabled);
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        yield* settings.setOfficialConnectEnabled(true);
        const second = yield* configuration.resolvePrimary;
        assert.isTrue(second.bootstrap.officialConnectEnabled);

        assert.equal(first.executablePath, process.execPath);
        assert.deepEqual(first.args.slice(0, 3), [
          "--require",
          environment.compileCachePath,
          environment.backendEntryPath,
        ]);
        assert.equal(first.entryPath, environment.backendEntryPath);
        assert.equal(first.cwd, environment.backendCwd);
        assert.equal(first.captureOutput, true);
        assert.equal(first.env.ELECTRON_RUN_AS_NODE, "1");
        assert.equal(first.env.T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING, "1");
        assert.isUndefined(first.env.T3CODE_PORT);
        assert.isUndefined(first.env.T3CODE_MODE);
        assert.isUndefined(first.env.T3CODE_DESKTOP_LAN_HOST);

        assert.equal(first.bootstrap.mode, "desktop");
        assert.equal(first.bootstrap.noBrowser, true);
        assert.equal(first.bootstrap.port, 4888);
        assert.equal(first.bootstrap.host, "0.0.0.0");
        assert.equal(first.bootstrap.t3Home, environment.baseDir);
        assert.equal(first.bootstrap.tailscaleServeEnabled, true);
        assert.equal(first.bootstrap.tailscaleServePort, 8443);
        assert.match(first.bootstrap.desktopBootstrapSecret ?? "", /^[0-9a-f]{64}$/i);
        assert.equal(
          second.bootstrap.desktopBootstrapSecret,
          first.bootstrap.desktopBootstrapSecret,
        );
        assert.equal(
          first.bootstrap.desktopBootstrapToken,
          yield* currentDesktopBootstrapToken(
            first.bootstrap.desktopBootstrapSecret ?? "",
            yield* Clock.currentTimeMillis,
          ).pipe(Effect.provide(NodeCrypto.layerMac)),
        );
        assert.equal(
          yield* configuration.currentBootstrapToken,
          first.bootstrap.desktopBootstrapToken,
        );
      }),
    ),
  );

  it.effect("resolvePrimary keeps the app's Windows health detector out of the backend", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-desktop-backend-config-test-",
      });
      const hostEnv = { __COMPAT_LAYER: "DetectorsAppHealth" };

      const config = yield* Effect.gen(function* () {
        const configuration = yield* DesktopBackendConfiguration.DesktopBackendConfiguration;
        return yield* configuration.resolvePrimary;
      }).pipe(
        Effect.provide(
          layerBackendConfiguration().pipe(
            Layer.provideMerge(layerServerExposure),
            Layer.provideMerge(DesktopAppSettings.layerTest()),
            Layer.provideMerge(DesktopWslEnvironment.layerTest()),
            Layer.provideMerge(DesktopWslServerTree.layerTest()),
            Layer.provideMerge(layerEnvironment(baseDir, { platform: "win32" })),
          ),
        ),
        Effect.provideService(HostProcess.Environment, hostEnv),
        Effect.provideService(HostProcess.Platform, "win32"),
      );

      const backendEnv: Record<string, string | undefined> = {
        ...(config.extendEnv ? hostEnv : {}),
        ...config.env,
      };
      assert.isUndefined(backendEnv.__COMPAT_LAYER);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("resolveWsl pins a default-tracking run to the concrete default distro", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-desktop-backend-config-test-",
      });
      const entryPath = path.join(baseDir, "apps/server/dist/bin.mjs");
      yield* fileSystem.makeDirectory(path.dirname(entryPath), { recursive: true });
      yield* fileSystem.writeFileString(entryPath, "");

      const observedDistros: Array<string | null> = [];
      const config = yield* Effect.gen(function* () {
        const configuration = yield* DesktopBackendConfiguration.DesktopBackendConfiguration;
        return yield* configuration.resolveWsl({ port: 5000, distro: null });
      }).pipe(
        Effect.provide(
          layerBackendConfiguration().pipe(
            Layer.provideMerge(layerServerExposure),
            Layer.provideMerge(DesktopAppSettings.layerTest()),
            Layer.provideMerge(DesktopWslServerTree.layerTest()),
            Layer.provideMerge(
              DesktopWslEnvironment.layerTest({
                isAvailable: true,
                distros: [
                  { name: "Debian", isDefault: false, version: 2 },
                  { name: "Ubuntu", isDefault: true, version: 2 },
                ],
                windowsToWslPath: (distro) => {
                  observedDistros.push(distro);
                  return Option.some("/repo");
                },
                ensureNodePty: (distro) => {
                  observedDistros.push(distro);
                  return {
                    ok: true,
                    nodePath: "/usr/bin/node",
                    resolvedPath: "/usr/bin:/bin",
                    t3Home: null,
                  };
                },
                getDistroIp: (distro) => {
                  observedDistros.push(distro);
                  return Option.some("172.27.0.99");
                },
              }),
            ),
            Layer.provideMerge(
              layerEnvironment(baseDir, {
                appPath: baseDir,
                platform: "win32",
                resourcesPath: baseDir,
              }),
            ),
          ),
        ),
      );

      assert.equal(config.runningDistro, "Ubuntu");
      assert.deepEqual(config.args.slice(0, 5), ["-d", "Ubuntu", "--cd", "~", "--exec"]);
      assert.deepEqual(observedDistros, ["Ubuntu", "Ubuntu", "Ubuntu"]);
      assert.isTrue(Option.isNone(config.preflightFailure));
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("resolveWsl launches a packaged backend from the WSL-local runtime cache", () => {
    const observedArchives: Array<{
      windowsArchivePath: string;
      runtimeId: string;
      sha256: string;
      t3Home: string | null;
    }> = [];
    let probeCount = 0;
    let legacyCleanupCount = 0;
    const t3Home = "/home/test/.config/t3";
    const linuxAppRoot = `${t3Home}/wsl-runtime/1.2.3-x64`;
    const resolvedPath = "/home/test/.local/bin:/usr/bin:/bin";

    return withPackagedWslHarness(
      {
        archiveHash: "a".repeat(64),
        forbidFallback: "A valid WSL archive must not extract the Windows fallback",
        cleanupLegacy: Effect.sync(() => {
          legacyCleanupCount += 1;
        }),
        wsl: () => ({
          prepareRuntime: (_distro, archive, archiveT3Home) => {
            observedArchives.push({
              windowsArchivePath: archive.windowsPath,
              runtimeId: archive.runtimeId,
              sha256: archive.sha256,
              t3Home: archiveT3Home,
            });
            return { ok: true, linuxAppRoot };
          },
          probeRuntime: () => {
            probeCount += 1;
            return { ok: true, resolvedPath, t3Home, arch: "x64" };
          },
          ensureNodePty: () => {
            throw new Error("the staged runtime must not probe for node-pty");
          },
        }),
      },
      ({ archiveHash, archivePath, baseDir }) =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const configuration = yield* DesktopBackendConfiguration.DesktopBackendConfiguration;
          const config = yield* configuration.resolveWsl({ port: 5000, distro: "Ubuntu" });

          assert.deepEqual(observedArchives, [
            {
              windowsArchivePath: archivePath,
              runtimeId: `sha256-${archiveHash}`,
              sha256: archiveHash,
              t3Home,
            },
          ]);
          assert.equal(probeCount, 1);
          assert.equal(
            config.entryPath,
            path.join(baseDir, "server.asar/apps/server/dist/bin.mjs"),
          );
          assert.deepEqual(config.args, [
            "-d",
            "Ubuntu",
            "--cd",
            "~",
            "--exec",
            "env",
            "-u",
            "SHELL",
            `PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:${resolvedPath}`,
            `T3CODE_HOME=${t3Home}`,
            `${linuxAppRoot}/t3`,
            "--bootstrap-fd",
            "0",
          ]);
          assert.notInclude(config.args, "/usr/bin/node");
          assert.equal(config.wslRuntimeId, `sha256-${archiveHash}`);
          assert.equal(config.wslT3Home, t3Home);
          assert.equal(legacyCleanupCount, 1);
          assert.isTrue(Option.isNone(config.preflightFailure));
        }),
    );
  });

  it.effect("resolveWsl reuses a ready distro cache without acquiring an archive", () => {
    // A runtime installed from a bundled-era archive has the same digest-named cache.
    const archiveHash = "d".repeat(64);
    const cachedRoot = `/home/test/.t3codejp/wsl-runtime/sha256-${archiveHash}`;
    const observedLookups: string[] = [];
    return withPackagedWslHarness(
      {
        archiveHash,
        acquire: Effect.die("a ready cache must not download the archive"),
        forbidFallback: "a ready cache must not extract the Windows fallback",
        wsl: () => ({
          findRuntime: (_distro, runtimeId) => {
            observedLookups.push(runtimeId);
            return { _tag: "Ready", linuxAppRoot: cachedRoot };
          },
          prepareRuntime: () => {
            throw new Error("a ready cache must not be reinstalled");
          },
        }),
      },
      () =>
        Effect.gen(function* () {
          const configuration = yield* DesktopBackendConfiguration.DesktopBackendConfiguration;
          const config = yield* configuration.resolveWsl({ port: 5000, distro: "Ubuntu" });

          assert.deepEqual(observedLookups, [`sha256-${archiveHash}`]);
          assert.include(config.args, `${cachedRoot}/t3`);
          assert.equal(config.wslRuntimeId, `sha256-${archiveHash}`);
          assert.isTrue(Option.isNone(config.preflightFailure));
        }),
    );
  });

  it.effect("resolveWsl never downloads or installs a runtime it cannot use", () =>
    Effect.gen(function* () {
      const cases = [
        {
          name: "distro of another architecture",
          probeArch: "arm64" as const,
          acquire: Effect.die("another architecture must not download the archive"),
          expected: "installs the x64 Linux runtime, but the WSL distro runs on arm64",
        },
        {
          name: "failed download",
          probeArch: "x64" as const,
          acquire: Effect.fail(
            new DesktopWslRuntimeArchive.DesktopWslRuntimeArchiveError({
              reason: "download-failed",
              fileName: "t3-1.2.3-linux-x64.tar.gz",
              version: "1.2.3",
              cacheDirectory: "C:\\Users\\test\\.t3codejp\\wsl-runtime",
            }),
          ),
          expected: "To install it offline",
        },
      ];
      for (const testCase of cases) {
        yield* withPackagedWslHarness(
          {
            archiveHash: "e".repeat(64),
            acquire: testCase.acquire,
            wsl: () => ({
              probeRuntime: () => ({
                ok: true,
                resolvedPath: "/usr/bin:/bin",
                t3Home: null,
                arch: testCase.probeArch,
              }),
              prepareRuntime: () => {
                throw new Error(`${testCase.name} must not install a runtime`);
              },
              ensureNodePty: () => ({
                ok: false,
                reason: "the packaged Linux node-pty binary was not included",
                fatal: true,
              }),
            }),
          },
          () =>
            Effect.gen(function* () {
              const configuration = yield* DesktopBackendConfiguration.DesktopBackendConfiguration;
              const config = yield* configuration.resolveWsl({ port: 5000, distro: "Ubuntu" });
              const failure = Option.getOrThrow(config.preflightFailure);

              assert.include(failure.reason, testCase.expected, testCase.name);
              assert.isTrue(failure.fatal, testCase.name);
              assert.isUndefined(config.wslRuntimeId, testCase.name);
            }),
        );
      }
    }),
  );

  it.effect("resolveWsl falls back to the mounted runtime when archive staging fails", () => {
    const observedNodePtyRoots: string[] = [];
    return withPackagedWslHarness(
      {
        archiveHash: "b".repeat(64),
        wsl: () => ({
          prepareRuntime: () => ({ ok: false, reason: "archive is corrupt" }),
          ensureNodePty: (_distro, root) => {
            observedNodePtyRoots.push(root);
            return {
              ok: true,
              nodePath: "/usr/bin/node",
              resolvedPath: "/usr/bin:/bin",
              t3Home: null,
            };
          },
        }),
      },
      ({ mountedAppRoot, mountedEntryPath }) =>
        Effect.gen(function* () {
          const configuration = yield* DesktopBackendConfiguration.DesktopBackendConfiguration;
          const config = yield* configuration.resolveWsl({ port: 5000, distro: "Ubuntu" });

          assert.deepEqual(observedNodePtyRoots, [mountedAppRoot]);
          assert.equal(config.entryPath, mountedEntryPath);
          assert.include(config.args, "/usr/bin/node");
          assert.include(config.args, `${mountedAppRoot}/apps/server/dist/bin.mjs`);
          assert.isUndefined(config.wslRuntimeId);
          assert.isTrue(Option.isNone(config.preflightFailure));
        }),
    );
  });

  it.effect("resolveWsl keeps an older offline archive until the new runtime is deployed", () =>
    Effect.gen(function* () {
      for (const deployed of [false, true]) {
        yield* withPackagedWslHarness(
          {
            archiveHash: STAGED_ARCHIVE_SHA256,
            stagedArchive: true,
            wsl: () => ({
              prepareRuntime: () =>
                deployed
                  ? { ok: true, linuxAppRoot: "/home/test/.t3/wsl-runtime/new" }
                  : { ok: false, reason: "No space left on device" },
              ensureNodePty: () => ({ ok: false, reason: "no mounted fallback", fatal: true }),
            }),
          },
          ({ archivePath }) =>
            Effect.gen(function* () {
              const fileSystem = yield* FileSystem.FileSystem;
              const path = yield* Path.Path;
              const rollbackPath = path.join(
                path.dirname(archivePath),
                "t3-1.2.2-linux-x64.tar.gz",
              );
              yield* fileSystem.writeFileString(rollbackPath, "pre-staged rollback archive");
              const configuration = yield* DesktopBackendConfiguration.DesktopBackendConfiguration;

              yield* configuration.resolveWsl({ port: 5000, distro: "Ubuntu" });

              assert.equal(
                yield* fileSystem.exists(rollbackPath),
                !deployed,
                `deployed=${deployed}`,
              );
              assert.isTrue(yield* fileSystem.exists(archivePath), `deployed=${deployed}`);
            }),
        );
      }
    }),
  );

  it.effect("resolveWsl does not stage a runtime when the login-shell probe fails", () => {
    const archiveHash = "c".repeat(64);
    const stagedAppRoot = `/home/test/.t3/wsl-runtime/sha256-${archiveHash}`;
    let probeCount = 0;
    const observedNodePtyRoots: string[] = [];
    return withPackagedWslHarness(
      {
        archiveHash,
        wsl: () => ({
          prepareRuntime: () => {
            throw new Error("a failed probe must not stage the runtime");
          },
          probeRuntime: () => {
            probeCount += 1;
            return { ok: false, reason: "WSL login-shell PATH could not be resolved" };
          },
          ensureNodePty: (_distro, root) => {
            observedNodePtyRoots.push(root);
            return {
              ok: true,
              nodePath: "/usr/bin/node",
              resolvedPath: "/usr/bin:/bin",
              t3Home: null,
            };
          },
        }),
      },
      ({ mountedAppRoot, mountedEntryPath }) =>
        Effect.gen(function* () {
          const configuration = yield* DesktopBackendConfiguration.DesktopBackendConfiguration;
          const config = yield* configuration.resolveWsl({ port: 5000, distro: "Ubuntu" });

          assert.equal(probeCount, 1);
          assert.deepEqual(observedNodePtyRoots, [mountedAppRoot]);
          assert.include(config.args, "/usr/bin/node");
          assert.include(config.args, `${mountedAppRoot}/apps/server/dist/bin.mjs`);
          assert.notInclude(config.args, `${stagedAppRoot}/t3`);
          assert.equal(config.entryPath, mountedEntryPath);
          assert.isUndefined(config.wslRuntimeId);
          assert.isTrue(Option.isNone(config.preflightFailure));
        }),
    );
  });

  it.effect("resolveWsl runs no wsl.exe once WSL is uninstalled while Desktop is open", () => {
    const wslLaunches: Array<string> = [];
    return withPackagedWslHarness(
      {
        archiveHash: "c".repeat(64),
        wsl: () => ({
          recheckAvailability: () => false,
          windowsToWslPath: () => {
            wslLaunches.push("wslpath");
            return Option.some("/mnt/c/app");
          },
          getDistroIp: () => {
            wslLaunches.push("hostname -I");
            return Option.some("172.27.0.99");
          },
        }),
      },
      () =>
        Effect.gen(function* () {
          const configuration = yield* DesktopBackendConfiguration.DesktopBackendConfiguration;
          const config = yield* configuration.resolveWsl({ port: 5000, distro: null });
          assert.isTrue(Option.isSome(config.preflightFailure));
          assert.deepEqual(wslLaunches, []);
        }),
    );
  });

  it.effect("resolvePrimary and resolveWsl share one token under concurrent resolution", () =>
    withHarness(
      Effect.gen(function* () {
        const configuration = yield* DesktopBackendConfiguration.DesktopBackendConfiguration;

        const [primary, wsl] = yield* Effect.all(
          [configuration.resolvePrimary, configuration.resolveWsl({ port: 5000, distro: null })],
          { concurrency: "unbounded" },
        );

        assert.equal(wsl.bootstrap.desktopBootstrapToken, primary.bootstrap.desktopBootstrapToken);
      }),
    ),
  );

  it.effect("resolveWsl gives each launch a readiness probe only its own backend passes", () =>
    withHarness(
      Effect.gen(function* () {
        const configuration = yield* DesktopBackendConfiguration.DesktopBackendConfiguration;

        const primary = yield* configuration.resolvePrimary;
        const first = yield* configuration.resolveWsl({ port: 5000, distro: null });
        const second = yield* configuration.resolveWsl({ port: 5000, distro: null });
        const firstSecret = first.bootstrap.desktopReadinessSecret;
        const secondSecret = second.bootstrap.desktopReadinessSecret;
        assert.isDefined(firstSecret);
        assert.isDefined(secondSecret);
        assert.notEqual(firstSecret, secondSecret);
        assert.notEqual(firstSecret, first.bootstrap.desktopBootstrapSecret);
        assert.isUndefined(first.bootstrap.desktopTelemetryControlFd);
        assert.isUndefined(primary.readinessProbe);
        assert.isDefined(first.readinessProbe);

        const probe = yield* first.readinessProbe!;
        const laterProbe = yield* first.readinessProbe!;
        assert.notEqual(probe.path, laterProbe.path);
        const url = new URL(probe.path, first.httpBaseUrl);
        assert.equal(url.pathname, DESKTOP_READINESS_PROOF_PATH);
        const challenge = url.searchParams.get(DESKTOP_READINESS_CHALLENGE_PARAM)!;
        const answerWith = (secret: string) =>
          desktopReadinessProof(secret, challenge).pipe(Effect.provide(NodeCrypto.layerMac));

        assert.isTrue(yield* probe.accept(yield* answerWith(firstSecret!)));
        assert.isFalse(yield* probe.accept(yield* answerWith(secondSecret!)));
        assert.isFalse(
          yield* probe.accept(yield* answerWith(first.bootstrap.desktopBootstrapSecret!)),
        );
        assert.isFalse(yield* laterProbe.accept(yield* answerWith(firstSecret!)));
        assert.isFalse(yield* probe.accept("{}"));
      }),
    ),
  );

  it.effect("gives the Windows and WSL backends one host scope that survives a restart", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-desktop-backend-config-test-",
      });
      const launch = Effect.gen(function* () {
        const configuration = yield* DesktopBackendConfiguration.DesktopBackendConfiguration;
        const primary = yield* configuration.resolvePrimary;
        const wsl = yield* configuration.resolveWsl({ port: 5050, distro: null });
        assert.equal(wsl.env.T3CODE_DESKTOP_HOST_SCOPE, primary.env.T3CODE_DESKTOP_HOST_SCOPE);
        assert.include((wsl.env.WSLENV ?? "").split(":"), "T3CODE_DESKTOP_HOST_SCOPE");
        return primary.env.T3CODE_DESKTOP_HOST_SCOPE;
      }).pipe(
        Effect.provide(
          layerBackendConfiguration().pipe(
            Layer.provideMerge(layerServerExposure),
            Layer.provideMerge(DesktopAppSettings.layerTest()),
            Layer.provideMerge(DesktopWslServerTree.layerTest()),
            Layer.provideMerge(
              DesktopWslEnvironment.layerTest({
                isAvailable: true,
                windowsToWslPath: () => Option.some("/mnt/c/repo/apps/server/src/index.ts"),
                getDistroIp: () => Option.some("172.27.0.99"),
              }),
            ),
            Layer.provideMerge(layerEnvironment(baseDir, { platform: "win32" })),
          ),
        ),
      );

      const first = yield* launch;
      assert.match(first ?? "", /^[0-9a-f]{32}$/);
      assert.equal(yield* launch, first);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect.each(["opt-out", "unavailable", "explicit-off"])(
    "resolveWsl forwards the discovered profile and resource attributes (%s)",
    (scenario) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-desktop-backend-config-test-",
        });

        const preference = scenario === "explicit-off" ? "false" : "true";
        const env: NodeJS.ProcessEnv = {
          OTEL_SDK_DISABLED: "true",
          T3CODE_TELEMETRY_ENABLED: preference,
          ...(scenario === "opt-out" ? { WSLENV: "DO_NOT_TRACK/w" } : {}),
          OTEL_RESOURCE_ATTRIBUTES: "deployment.environment.name=staging",
        };
        const shell = layerShellEnvironment(
          scenario !== "unavailable",
          Effect.sync(() => {
            if (scenario === "opt-out") env.DO_NOT_TRACK = "1";
            return scenario !== "unavailable";
          }),
        );
        yield* Effect.gen(function* () {
          const configuration = yield* DesktopBackendConfiguration.DesktopBackendConfiguration;
          const config = yield* configuration.resolveWsl({ port: 5050, distro: null });

          if (scenario === "explicit-off") {
            assert.isUndefined(config.env.DO_NOT_TRACK);
          } else {
            assert.equal(config.env.DO_NOT_TRACK, "1");
            assert.include((config.env.WSLENV ?? "").split(":"), "DO_NOT_TRACK");
          }
          assert.equal(config.env.OTEL_SDK_DISABLED, "true");
          assert.include((config.env.WSLENV ?? "").split(":"), "OTEL_SDK_DISABLED");
          assert.equal(config.env.T3CODE_TELEMETRY_ENABLED, preference);
          assert.include((config.env.WSLENV ?? "").split(":"), "T3CODE_TELEMETRY_ENABLED");
          assert.equal(config.env.OTEL_RESOURCE_ATTRIBUTES, "deployment.environment.name=staging");
          assert.include((config.env.WSLENV ?? "").split(":"), "OTEL_RESOURCE_ATTRIBUTES");
        }).pipe(
          Effect.provide(
            layerBackendConfiguration(shell).pipe(
              Layer.provideMerge(layerServerExposure),
              Layer.provideMerge(DesktopAppSettings.layerTest()),
              Layer.provideMerge(DesktopWslServerTree.layerTest()),
              Layer.provideMerge(
                DesktopWslEnvironment.layerTest({
                  isAvailable: true,
                  windowsToWslPath: () => Option.some("/mnt/c/repo/apps/server/src/index.ts"),
                  getDistroIp: () => Option.some("172.27.0.99"),
                }),
              ),
              Layer.provideMerge(layerEnvironment(baseDir, { platform: "win32" })),
            ),
          ),
          Effect.provideService(HostProcess.Environment, env),
        );
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("resolveWsl preserves existing WSLENV entries when forwarding backend secrets", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-desktop-backend-config-test-",
      });

      yield* Effect.gen(function* () {
        const configuration = yield* DesktopBackendConfiguration.DesktopBackendConfiguration;
        const config = yield* configuration.resolveWsl({ port: 5050, distro: null });

        assert.equal(config.executablePath, "wsl.exe");
        assert.equal(config.bootstrap.port, 5050);
        assert.equal(config.bootstrap.host, "0.0.0.0");
        assert.equal(config.bootstrap.tailscaleServeEnabled, false);
        assert.notProperty(config.bootstrap, "desktopTelemetryFd");
        assert.notProperty(config.bootstrap, "resourceMonitorPath");
        assert.equal(config.httpBaseUrl.href, "http://172.27.0.99:5050/");
        assert.equal(config.env.OPENAI_API_KEY, "openai-key");
        assert.equal(config.env.ANTHROPIC_API_KEY, "anthropic-key");
        assert.equal(config.env.T3CODE_OTLP_PROTOCOL, "http/protobuf");
        assert.equal(
          config.env.WSLENV,
          "GOPATH/p:OPENAI_API_KEY/u:EMPTY::AZURE_DEVOPS_EXT_PAT/u:T3CODE_DESKTOP_HOST_SCOPE:ANTHROPIC_API_KEY:T3CODE_OTLP_HEADERS:T3CODE_OTLP_PROTOCOL",
        );
      }).pipe(
        Effect.provide(
          layerBackendConfiguration().pipe(
            Layer.provideMerge(layerServerExposure),
            Layer.provideMerge(DesktopAppSettings.layerTest()),
            Layer.provideMerge(DesktopWslServerTree.layerTest()),
            Layer.provideMerge(
              DesktopWslEnvironment.layerTest({
                isAvailable: true,
                windowsToWslPath: () => Option.some("/mnt/c/repo/apps/server/src/index.ts"),
                getDistroIp: () => Option.some("172.27.0.99"),
              }),
            ),
            Layer.provideMerge(layerEnvironment(baseDir, { platform: "win32" })),
          ),
        ),
        Effect.provideService(HostProcess.Environment, {
          WSLENV: "GOPATH/p:OPENAI_API_KEY/u:EMPTY::AZURE_DEVOPS_EXT_PAT/u",
          OPENAI_API_KEY: "openai-key",
          ANTHROPIC_API_KEY: "anthropic-key",
          T3CODE_OTLP_HEADERS: 'authorization="Bearer%20my-token"',
          T3CODE_OTLP_PROTOCOL: "http/protobuf",
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it("resolvePrimaryLabel is runSync-safe against the real WSL availability probe", async () => {
    // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- This test intentionally replicates the sync IPC handler's runSync path to catch a regression to async-only resolution; it.effect would mask it.
    const runtime = ManagedRuntime.make(
      layerBackendConfiguration().pipe(
        Layer.provideMerge(layerServerExposure),
        Layer.provideMerge(
          DesktopAppSettings.layerTest({
            ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
            wslOnly: true,
            wslBackendEnabled: true,
          }),
        ),
        Layer.provideMerge(DesktopWslServerTree.layerTest()),
        Layer.provideMerge(DesktopWslEnvironment.layer),
        Layer.provideMerge(DesktopManagedPolicy.layerTest()),
        Layer.provideMerge(
          Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() =>
              Effect.die("spawner should not be used while probing WSL availability"),
            ),
          ),
        ),
        Layer.provideMerge(layerEnvironment("/tmp/t3-wsl-isavailable", { platform: "win32" })),
        // A WINDIR with no wsl.exe keeps the probe off the host's real System32 on Windows.
        Layer.provideMerge(
          Layer.succeed(HostProcess.Environment, { WINDIR: "/tmp/t3-wsl-isavailable/Windows" }),
        ),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    );
    try {
      const configuration = await runtime.runPromise(
        DesktopBackendConfiguration.DesktopBackendConfiguration,
      );
      // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- Same reason: this is the synchronous resolution the IPC handler performs.
      const label = Effect.runSync(configuration.resolvePrimaryLabel);
      assert.equal(label, "Windows");
    } finally {
      await runtime.dispose();
    }
  });
});
