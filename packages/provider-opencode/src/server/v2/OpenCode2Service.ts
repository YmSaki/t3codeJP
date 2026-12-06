import { Service } from "@opencode/client/effect/service";
import { withoutReservedProviderEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { resolveSelfInvocation, selfInvocationArgs } from "@t3tools/shared/nodeRuntime";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { OpenCodeRuntimeError } from "../OpenCodeRuntime.ts";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath, resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Layer from "effect/Layer";

import { probeOpenCodeBinary } from "../versionProbe.ts";

const decodeServiceConfig = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ env: Schema.optional(Schema.Record(Schema.String, Schema.String)) }),
  ),
);

function isRegisteredService(registeredUrl: string, serverUrl: string): boolean {
  const registered = URL.parse(registeredUrl);
  const configured = URL.parse(serverUrl);
  if (
    registered === null ||
    configured === null ||
    registered.protocol !== configured.protocol ||
    registered.port !== configured.port
  ) {
    return false;
  }
  // A wildcard listener covers only its own address family's loopback; `localhost` could be either.
  return (
    registered.hostname === configured.hostname ||
    (registered.hostname === "0.0.0.0" && configured.hostname === "127.0.0.1") ||
    (registered.hostname === "[::]" && configured.hostname === "[::1]")
  );
}

export async function runOpenCodeServiceReplacement(
  args: ReadonlyArray<string>,
  platformLayer: Layer.Layer<FileSystem.FileSystem>,
): Promise<void> {
  const [file, serverUrl, version, command, ...commandArgs] = args;
  if (!file || !serverUrl || !version || !command) {
    throw new Error("Incomplete OpenCode service launch.");
  }
  await Effect.runPromise(
    Effect.gen(function* () {
      const service = yield* Service.discover({ file });
      if (service === undefined || !isRegisteredService(service.url, serverUrl)) return;
      if ((yield* Service.discover({ file, version })) !== undefined) return;

      // An exact version constraint would kill new services whose version differs from the probe.
      yield* Service.stop({ file, pty: "handoff" });
      yield* Service.ensure({ file, command: [command, ...commandArgs] });
    }).pipe(Effect.provide(platformLayer)),
  );
}

/**
 * Replaces the way the TUI's restart does, which hands persistent terminals to the new process.
 * `opencode service restart` shuts them down instead.
 */
export const replaceOutdatedService = Effect.fn("OpenCode2Service.replaceOutdatedService")(
  function* (input: {
    readonly binaryPath: string;
    readonly serverUrl: string;
    readonly environment: NodeJS.ProcessEnv;
  }) {
    const { generation, version } = yield* probeOpenCodeBinary(input.binaryPath, input.environment);
    if (generation !== "v2") return;

    const path = yield* Path.Path;
    const fileSystem = yield* FileSystem.FileSystem;
    const home = input.environment.HOME ?? (yield* HostProcess.HomeDirectory);
    const file = path.join(
      input.environment.XDG_STATE_HOME ?? path.join(home, ".local", "state"),
      "opencode",
      "service.json",
    );
    // `Service.incumbent` would send the local service's password to the configured URL, which may
    // be another machine. `discover` only contacts the address in the local registration.
    const serverOrigin = URL.parse(input.serverUrl)?.origin;
    const service = yield* Service.discover({ file });
    if (
      serverOrigin === undefined ||
      service === undefined ||
      !isRegisteredService(service.url, serverOrigin)
    )
      return;

    // Configured variables below can change PATH, which a bare name would then resolve against.
    const executable = yield* resolveCommandPath(input.binaryPath, { env: input.environment });
    if (executable === null) return;
    const config = yield* fileSystem
      .readFileString(
        path.join(
          input.environment.OPENCODE_CONFIG_DIR ??
            path.join(input.environment.XDG_CONFIG_HOME ?? path.join(home, ".config"), "opencode"),
          "service.json",
        ),
      )
      .pipe(Effect.option, Effect.map(Option.flatMap(decodeServiceConfig)));
    // The CLI passes configured variables but never lets them move the registration file.
    const { XDG_STATE_HOME: _state, ...configured } = Option.getOrUndefined(config)?.env ?? {};
    const env = withoutReservedProviderEnvironment({ ...input.environment, ...configured });

    // A scope of its own keeps the service alive when T3 Code's systemd unit stops.
    const launch = yield* (yield* AgentScope).wrap({
      command: executable,
      args: ["serve", "--service"],
      name: "opencode-service",
      env,
      shared: true,
      survivesRestart: true,
    });
    const command = yield* resolveSpawnCommand(launch.command, launch.args, {
      env,
      extendEnv: false,
      bypassNpmShim: true,
    });
    // The service spawns without a shell; stopping it first would leave nothing running.
    if (command.shell) {
      return yield* Effect.logWarning("OpenCode service cannot be replaced through a shell shim");
    }

    if ((yield* Service.discover({ file, version })) !== undefined) return;

    // The SDK merges process.env at spawn. Run it in a process whose environment is already exact.
    const invocation = yield* resolveSelfInvocation();
    if (!(yield* HostProcess.IsExecutable) && invocation.entrypoint === undefined) {
      return yield* new OpenCodeRuntimeError({
        operation: "replaceOutdatedService",
        detail: "The OpenCode service launcher entrypoint is unavailable.",
      });
    }
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const exitCode = yield* spawner
      .exitCode(
        ChildProcess.make(
          invocation.command,
          selfInvocationArgs(invocation, [
            "__opencode-service-replace",
            file,
            serverOrigin,
            version,
            command.command,
            ...command.args,
          ]),
          {
            env: { ...env, ELECTRON_RUN_AS_NODE: "1" },
            extendEnv: false,
            stdout: "ignore",
            stderr: "ignore",
          },
        ),
      )
      .pipe(Effect.uninterruptible);
    if (Number(exitCode) !== 0) {
      return yield* new OpenCodeRuntimeError({
        operation: "replaceOutdatedService",
        detail: "The OpenCode service launcher exited unsuccessfully.",
      });
    }
  },
);
