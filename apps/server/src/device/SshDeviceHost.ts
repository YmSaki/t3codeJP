import {
  type DeviceHostSummary,
  type SshDeviceHostConfig,
  DevicePlatformAvailability,
  DeviceToolVersions,
  deviceToolInstallMessage,
  SshRegistrationBlockReason,
  type SshRegistrationResolution,
} from "@t3tools/contracts/device";
import { runSshCommand, baseSshArgs, resolveSshCommand } from "@t3tools/ssh/command";
import { SshCommandError } from "@t3tools/ssh/errors";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as NetService from "@t3tools/shared/Net";
import * as DateTime from "effect/DateTime";
import { waitForHttpReady } from "@t3tools/shared/httpReadiness";
import * as Digest from "effect/crypto/Digest";
import * as Exit from "effect/Exit";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Hex from "effect/encoding/Hex";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as ServerConfig from "../config.ts";
import { releaseAgentDeviceSession } from "./AgentDeviceTarget.ts";
import * as DeviceHost from "./DeviceHost.ts";
import { makeDeviceHubOperations } from "./DeviceHubOperations.ts";
import {
  activateRegistration,
  canForgetRegistrations,
  markRegistrationStopped,
  planLaunch,
  canResolveRegistrationBlock,
  resolveRegistrations,
  reportedFailure,
  retirementBlock,
  type SshRegistration,
  SshRegistrationLedger,
  type SshRegistrationTarget,
  SshStopReport,
} from "./sshDeviceRegistrations.core.ts";
import {
  SSH_DEVICE_ROOT,
  quoteRemoteArg,
  remoteDeviceEnvironment,
  remoteDeviceScript,
} from "./sshDeviceScript.ts";

const UNHEALTHY_PROBE_LIMIT = 3;
const FORWARDS_HELD = "t3-device-forwards-held";
// A silently lost link delivers no EOF to the host, and sshd keeps a connection whose command has
// exited until the client closes it. So the host counts 10-second ticks since the last heartbeat
// line and, after ssh here has given up (ServerAlive*), ends its own sshd connection ($PPID).
const TUNNEL_HEARTBEAT = Stream.tick("10 seconds").pipe(
  Stream.map(() => "\n"),
  Stream.encodeText,
);
const HOLD_TUNNEL =
  `trap n=0 USR1; n=0; echo ${FORWARDS_HELD}; exec 3<&0 >/dev/null 2>&1; ` +
  "(while read -r _ <&3; do kill -USR1 $$; done; kill $$) & " +
  "while [ $n -lt 6 ]; do sleep 10; n=$((n+1)); done; kill $!; kill $PPID";

/** The host bootstrap failed on a host identified as Windows. */
export class SshWindowsHostError extends Schema.TaggedError<SshWindowsHostError>()(
  "SshWindowsHostError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Connected over SSH, but this host runs Windows, and SSH device hosts currently need macOS or Linux. To use this machine's devices, run T3 Code on it and connect to that environment.";
  }
}
export const isSshWindowsHostError = Schema.is(SshWindowsHostError);

/** ssh itself refused the connection before the host bootstrap ran. */
export class SshConnectError extends Schema.TaggedError<SshConnectError>()("SshConnectError", {
  reason: Schema.Literals(["host_key_unknown", "host_key_changed", "auth", "resolve", "connect"]),
  target: Schema.String,
  /** The ssh diagnostic line that identified the reason. */
  detail: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    const here = "the machine running this T3 Code server";
    const detail = this.detail.replace(/\.$/u, "");
    switch (this.reason) {
      case "host_key_unknown":
        return `SSH encountered an untrusted host key while connecting to ${this.target} from ${here}. Connect once with ssh from there to identify the host and verify its key before accepting it.`;
      case "host_key_changed":
        return `SSH encountered a changed host key while connecting to ${this.target} from ${here}. Connect once with ssh from there to identify the affected host. If the change is expected, remove that host's old key with \`ssh-keygen -R\`, then verify and accept its new key.`;
      case "auth":
        return `SSH login failed while connecting to ${this.target}: ${detail}. SSH from ${here} must log in without a prompt.`;
      case "resolve":
        return `Could not resolve the host name ${this.target} from ${here}: ${detail}.`;
      case "connect":
        return `Could not reach ${this.target} from ${here}: ${detail}. Check that the host is on, its SSH server is running, and the address and port are right.`;
    }
  }
}
export const isSshConnectError = Schema.is(SshConnectError);

/** The host cannot tell which registrations it started, or could not stop an earlier one. */
export class SshRegistrationError extends Schema.TaggedError<SshRegistrationError>()(
  "SshRegistrationError",
  {
    reason: Schema.Union([
      SshRegistrationBlockReason,
      Schema.Literals(["environment_id_unreadable", "ledger_unreadable", "ledger_unwritable"]),
    ]),
    host: Schema.String,
    /** The local file for record failures; the remote state directory for an earlier registration. */
    path: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    const state = `~/${this.path}`;
    switch (this.reason) {
      case "environment_id_unreadable":
        return `Could not read this environment's ID at ${this.path}, so SSH device hosts cannot tell which devices they started. Restart T3 Code so it can recreate the ID.`;
      case "ledger_unreadable":
        return `The record of what this environment started on ${this.host}, at ${this.path}, could not be read. Fix or remove it.`;
      case "ledger_unwritable":
        return `The record of what this environment started on ${this.host}, at ${this.path}, could not be written.`;
      case "state_dir_changed":
        return `This environment's data folder moved since it last started devices on ${this.host}. In Settings, take over the earlier devices to stop them, or start separately to leave them running.`;
      case "unmatched":
        return `Earlier devices on ${this.host} in ${state} record another environment's hub, so they were left running. Check them, then discard them in Settings.`;
      case "missing_executable":
        return `An earlier agent-device daemon on ${this.host} is still running, but its CLI is no longer installed, so it cannot be stopped safely. Stop it on the host (state in ${state}), or discard it in Settings.`;
      case "untrusted_executable":
        return `An earlier agent-device daemon on ${this.host} records a CLI outside T3 Code's tools folder, so it was not run. Stop the daemon on the host (state in ${state}), or discard it in Settings.`;
      case "stop_failed":
        return `An earlier device hub or agent-device daemon on ${this.host} did not stop. Retry, stop it on the host (state in ${state}), or discard it in Settings.`;
      case "locked":
        return `Another operation holds the earlier devices on ${this.host} in ${state}. Retry when it finishes.`;
    }
  }
}
export const isSshRegistrationError = Schema.is(SshRegistrationError);

const Probe = Schema.Struct({
  nodePath: Schema.String,
  tools: Schema.optional(DeviceToolVersions),
  platforms: Schema.Array(DevicePlatformAvailability),
});
const Started = Schema.Struct({
  ...Probe.fields,
  hubPort: Schema.Int,
  hubToken: Schema.String,
  daemonPort: Schema.optionalKey(Schema.Int),
  token: Schema.optionalKey(Schema.String),
  entryPath: Schema.optionalKey(Schema.String),
  helpers: Schema.Struct({
    serveSimAxSettings: Schema.NullOr(Schema.String),
    serveSimCli: Schema.NullOr(Schema.String),
  }),
});
type SshHostSummary = Extract<DeviceHostSummary, { readonly kind: "local" | "ssh" }>;
const decodeProbe = Schema.decodeUnknownEffect(Schema.fromJsonString(Probe));
const decodeStarted = Schema.decodeUnknownEffect(Schema.fromJsonString(Started));
const decodeStopReport = Schema.decodeUnknownEffect(Schema.fromJsonString(SshStopReport));
const decodeLedger = Schema.decodeUnknownEffect(Schema.fromJsonString(SshRegistrationLedger));
const encodeLedger = Schema.encodeSync(Schema.fromJsonString(SshRegistrationLedger));
const targetFor = (config: SshDeviceHostConfig) => ({
  alias: config.target,
  hostname: config.target,
  username: null,
  port: config.port ?? null,
});
const identityArgs = (config: SshDeviceHostConfig) =>
  config.identityFile ? ["-i", config.identityFile] : [];
const commandArgs = (script: string) => [
  "sh",
  "-c",
  quoteRemoteArg(remoteDeviceEnvironment + script),
];
const isSshCommandError = Schema.is(SshCommandError);

// Match the bootstrap's full diagnostic, but only publish the reason from its structured probe.
const unavailablePlatformReason = (cause: unknown, platforms: DeviceHostSummary["platforms"]) => {
  if (!isSshCommandError(cause) || cause.exitCode !== 1 || platforms.some((p) => p.available))
    return undefined;
  const expected = platforms.map((p) => p.reason).join(" ");
  return cause.stderr.split(/\r?\n/u).includes(expected)
    ? platforms.find((p) => p.platform === "android")?.reason
    : undefined;
};

const bootstrap = (
  config: SshDeviceHostConfig,
  owner: string,
  mode: "probe" | "start" | "agent-start" | "stop-agent" | "stop",
  root = SSH_DEVICE_ROOT,
  platforms?: DeviceHostSummary["platforms"],
) =>
  runSshCommand(targetFor(config), {
    preHostArgs: identityArgs(config),
    remoteCommandArgs: commandArgs(
      'command -v node >/dev/null 2>&1 || { echo "Node is missing from the non-interactive SSH PATH" >&2; exit 1; }; exec node',
    ),
    stdin: remoteDeviceScript(root, owner, mode),
    timeoutMs: mode === "start" || mode === "agent-start" ? 1_300_000 : 45_000,
  }).pipe(
    Effect.mapError(
      (cause) =>
        new DeviceHost.DeviceHostError({
          hostId: config.id,
          step: mode,
          cause,
          platformReason: platforms && unavailablePlatformReason(cause, platforms),
        }),
    ),
  );

// ssh exits 255 for its own failures; the remote bootstrap never does.
const SSH_CONNECT_FAILURES: ReadonlyArray<readonly [SshConnectError["reason"], RegExp]> = [
  ["host_key_changed", /REMOTE HOST IDENTIFICATION HAS CHANGED/u],
  ["host_key_unknown", /^Host key verification failed\.$/u],
  [
    "auth",
    /^\S+: (?:Permission denied \(|No supported authentication methods)|: Too many authentication failures$/u,
  ],
  ["resolve", /^ssh: Could not resolve hostname /u],
  ["connect", /^ssh: connect to host /u],
];
const explainSshConnectFailure = (
  config: SshDeviceHostConfig,
  error: DeviceHost.DeviceHostError,
): DeviceHost.DeviceHostError => {
  const cause = error.cause;
  if (!isSshCommandError(cause) || cause.exitCode !== 255) return error;
  const lines = cause.stderr.split(/\r?\n/u).map((line) => line.trim());
  for (const [reason, pattern] of SSH_CONNECT_FAILURES) {
    const detail = lines.find((line) => pattern.test(line));
    if (detail === undefined) continue;
    return new DeviceHost.DeviceHostError({
      hostId: config.id,
      step: error.step,
      cause: new SshConnectError({
        reason,
        target: config.target,
        detail,
        cause,
      }),
    });
  }
  return error;
};

// cmd expands only %OS% and PowerShell only $env:OS; POSIX shells expand neither to Windows_NT.
const explainWindowsHost = Effect.fn("SshDeviceHost.explainWindowsHost")(function* (
  config: SshDeviceHostConfig,
  error: DeviceHost.DeviceHostError,
) {
  const cause = error.cause;
  // Windows ssh.exe preserves full remote exit statuses such as 9009.
  if (
    !isSshCommandError(cause) ||
    cause.exitCode === null ||
    cause.exitCode < 1 ||
    (cause.exitCode > 254 && cause.exitCode !== 9009)
  )
    return yield* error;
  let windows = yield* runSshCommand(targetFor(config), {
    preHostArgs: identityArgs(config),
    remoteCommandArgs: ["echo %OS% $env:OS"],
    timeoutMs: 15_000,
  }).pipe(
    Effect.map(({ stdout }) => /(?:^|\s)Windows_NT(?:\s|$)/u.test(stdout)),
    Effect.orElseSucceed(() => false),
  );
  if (!windows) {
    // Git Bash does not expand Windows shell variables, but its Node still reports win32.
    windows = yield* runSshCommand(targetFor(config), {
      preHostArgs: identityArgs(config),
      remoteCommandArgs: ["node", "-p", "process.platform"],
      timeoutMs: 15_000,
    }).pipe(
      Effect.map(({ stdout }) => stdout.trim() === "win32"),
      Effect.orElseSucceed(() => false),
    );
  }
  if (!windows) return yield* error;
  return yield* new DeviceHost.DeviceHostError({
    hostId: config.id,
    step: error.step,
    cause: new SshWindowsHostError({ cause }),
  });
});

export const ownerFor = Effect.fn("SshDeviceHost.ownerFor")(function* (hostId: string) {
  const fs = yield* FileSystem.FileSystem;
  const server = yield* ServerConfig.ServerConfig;
  const environmentId = yield* fs.readFileString(server.environmentIdPath).pipe(
    Effect.mapError(
      (cause) =>
        new DeviceHost.DeviceHostError({
          hostId,
          step: "reading environment id",
          cause: new SshRegistrationError({
            reason: "environment_id_unreadable",
            host: hostId,
            path: server.environmentIdPath,
            cause,
          }),
        }),
    ),
  );
  const digest = yield* Digest.Digest;
  const owner = yield* digest
    .digest(
      Digest.sha256,
      new TextEncoder().encode(`${environmentId}\0${server.stateDir}\0${hostId}`),
    )
    .pipe(Effect.map(Hex.encode), Effect.orDie);
  return owner.slice(0, 24);
});

const ledgerPathFor = Effect.fn("SshDeviceHost.ledgerPathFor")(function* (hostId: string) {
  const path = yield* Path.Path;
  const server = yield* ServerConfig.ServerConfig;
  return path.join(server.stateDir, "device", "ssh", `${hostId}.json`);
});

/** A missing ledger is empty; an unreadable one is an error, never an empty list. */
const readLedger = Effect.fn("SshDeviceHost.readLedger")(function* (hostId: string, host: string) {
  const fs = yield* FileSystem.FileSystem;
  const ledgerPath = yield* ledgerPathFor(hostId);
  const unreadable = (cause: unknown) =>
    new DeviceHost.DeviceHostError({
      hostId,
      step: "reading registrations",
      cause: new SshRegistrationError({
        reason: "ledger_unreadable",
        host,
        path: ledgerPath,
        cause,
      }),
    });
  const text = yield* fs.readFileString(ledgerPath).pipe(
    Effect.asSome,
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeedNone,
    ),
    Effect.mapError(unreadable),
  );
  if (Option.isNone(text)) return [] satisfies ReadonlyArray<SshRegistration>;
  const ledger = yield* decodeLedger(text.value).pipe(Effect.mapError(unreadable));
  return ledger.registrations;
});

const updateLedger = Effect.fn("SshDeviceHost.updateLedger")(function* (
  hostId: string,
  host: string,
  update: (registrations: ReadonlyArray<SshRegistration>) => ReadonlyArray<SshRegistration>,
) {
  const registrations = yield* readLedger(hostId, host);
  const next = update(registrations);
  if (next === registrations) return;
  const ledgerPath = yield* ledgerPathFor(hostId);
  yield* writeFileStringAtomically({
    filePath: ledgerPath,
    contents: encodeLedger({ registrations: next }),
  }).pipe(
    Effect.mapError(
      (cause) =>
        new DeviceHost.DeviceHostError({
          hostId,
          step: "recording registrations",
          cause: new SshRegistrationError({
            reason: "ledger_unwritable",
            host,
            path: ledgerPath,
            cause,
          }),
        }),
    ),
  );
});

/** Drops a removed host's ledger once nothing it recorded may still run. */
export const forgetRegistrations = Effect.fn("SshDeviceHost.forgetRegistrations")(function* (
  hostId: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const registrations = yield* readLedger(hostId, hostId);
  if (!canForgetRegistrations(registrations)) {
    return yield* Effect.logWarning(
      "Kept the record of an SSH device host whose devices may still run",
      { hostId },
    );
  }
  yield* fs.remove(yield* ledgerPathFor(hostId), { force: true });
});

export const probe = Effect.fn("SshDeviceHost.probe")(function* (
  config: SshDeviceHostConfig,
  owner?: string,
) {
  const result = yield* bootstrap(config, owner ?? (yield* ownerFor(config.id)), "probe").pipe(
    Effect.catchTags({
      DeviceHostError: (error) =>
        explainWindowsHost(config, explainSshConnectFailure(config, error)),
    }),
  );
  const value = yield* decodeProbe(result.stdout.trim()).pipe(
    Effect.mapError(
      (cause) =>
        new DeviceHost.DeviceHostError({ hostId: config.id, step: "reading probe result", cause }),
    ),
  );
  return {
    id: config.id,
    label: config.label,
    kind: "ssh",
    tools: value.tools,
    hubInstalled:
      value.tools?.hub.installedVersions.includes(value.tools.hub.requiredVersion) ?? false,
    agentDeviceInstalled:
      value.tools?.agent.installedVersions.includes(value.tools.agent.requiredVersion) ?? false,
    platforms: value.platforms,
  } satisfies SshHostSummary;
});

export const make = Effect.fn("SshDeviceHost.make")(function* (
  config: SshDeviceHostConfig,
  onReady: (
    ready: DeviceHost.DeviceHostAgentReady,
  ) => Effect.Effect<void, DeviceHost.DeviceHostError> = () => Effect.void,
  onStatus: (
    status: "starting" | "ready" | "failed",
    detail?: string,
  ) => Effect.Effect<void> = () => Effect.void,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const server = yield* ServerConfig.ServerConfig;
  const net = yield* NetService.NetService;
  const http = yield* HttpClient.HttpClient;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const digest = yield* Digest.Digest;
  const parentScope = yield* Scope.Scope;
  const ssh = yield* resolveSshCommand;
  const provide = <A, E>(
    effect: Effect.Effect<
      A,
      E,
      | FileSystem.FileSystem
      | Path.Path
      | ChildProcessSpawner.ChildProcessSpawner
      | Digest.Digest
      | ServerConfig.ServerConfig
    >,
  ) =>
    effect.pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.provideService(ServerConfig.ServerConfig, server),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(Digest.Digest, digest),
    );
  const lock = yield* Semaphore.make(1);
  let stopped = false;
  /** The registration this instance started, once its launch gate passed. */
  let registered: SshRegistrationTarget | null = null;
  let block: SshRegistrationBlockReason | undefined;
  let wantsAgent = false;
  let ready:
    | (DeviceHost.DeviceHostReady & {
        agentDevice?: DeviceHost.DeviceHostAgentReady["agentDevice"];
      })
    | null = null;
  let connectionScope: Scope.Closeable | null = null;
  let reconnectScope: Scope.Closeable | null = null;
  let summary: SshHostSummary = {
    id: config.id,
    label: config.label,
    kind: "ssh",
    hubInstalled: false,
    agentDeviceInstalled: false,
    platforms: [],
  };

  const withBlock = (value: SshHostSummary): SshHostSummary =>
    block === undefined ? value : { ...value, registrationBlock: block };
  const registrationTarget = provide(ownerFor(config.id)).pipe(
    Effect.map((owner): SshRegistrationTarget => ({
      target: config.target,
      port: config.port ?? null,
      root: SSH_DEVICE_ROOT,
      owner,
      stateDir: server.stateDir,
    })),
  );
  const blocked = (reason: SshRegistrationBlockReason, registration: SshRegistrationTarget) => {
    block = reason;
    return new DeviceHost.DeviceHostError({
      hostId: config.id,
      step: "stopping earlier devices",
      cause: new SshRegistrationError({
        reason,
        host: config.target,
        path: `${registration.root}/hosts/${registration.owner}`,
      }),
    });
  };
  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
  const stopRegistration = (registration: SshRegistrationTarget) =>
    provide(bootstrap(config, registration.owner, "stop", registration.root)).pipe(
      Effect.flatMap((result) => decodeStopReport(result.stdout.trim())),
      Effect.mapError((cause) =>
        cause._tag === "DeviceHostError"
          ? cause
          : new DeviceHost.DeviceHostError({
              hostId: config.id,
              step: "reading stop result",
              cause,
            }),
      ),
    );
  /**
   * Nothing new starts while an earlier registration of this environment on the same host may
   * still run: each is stopped and verified first, and any doubt refuses the launch.
   */
  const launchGate = Effect.fn("SshDeviceHost.launchGate")(function* () {
    block = undefined;
    const target = yield* registrationTarget;
    const plan = planLaunch(yield* provide(readLedger(config.id, config.target)), target);
    if (plan._tag === "Blocked") return yield* blocked(plan.reason, target);
    // Every registration gets its stop attempt, so a discard only forgets the ones that failed.
    const failures: Array<{
      reason: SshRegistrationBlockReason;
      registration: SshRegistrationTarget;
    }> = [];
    for (const registration of plan.registrations) {
      const reason = yield* stopRegistration(registration).pipe(
        Effect.map(retirementBlock),
        Effect.catchTags({
          DeviceHostError: (error) =>
            Effect.logWarning("Earlier SSH devices did not report a stop", {
              hostId: config.id,
              error,
            }).pipe(Effect.as("stop_failed" as const)),
        }),
      );
      if (reason !== null) {
        yield* Effect.logWarning("Could not stop earlier SSH devices", {
          hostId: config.id,
          root: registration.root,
          owner: registration.owner,
          reason,
        });
        failures.push({ reason, registration });
        continue;
      }
      const now = yield* nowIso;
      yield* provide(
        updateLedger(config.id, config.target, (registrations) =>
          markRegistrationStopped(registrations, registration, now),
        ),
      );
    }
    const failure = reportedFailure(failures);
    if (failure) return yield* blocked(failure.reason, failure.registration);
    const now = yield* nowIso;
    yield* provide(
      updateLedger(config.id, config.target, (registrations) =>
        activateRegistration(registrations, target, now),
      ),
    );
    return target;
  });

  const runIn =
    (registration: SshRegistrationTarget): DeviceHost.DeviceHostReady["run"] =>
    (command, args, options) =>
      provide(
        runSshCommand(targetFor(config), {
          preHostArgs: identityArgs(config),
          // Match the hub cwd so relative executables and PATH entries resolve identically.
          remoteCommandArgs: commandArgs(
            `cd "$HOME/${registration.root}/hosts/${registration.owner}" && exec ${[command, ...args].map(quoteRemoteArg).join(" ")}`,
          ),
          keepErrorOutputTail: true,
          ...(options?.stdin === undefined ? {} : { stdin: options.stdin }),
          ...(options?.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        }),
      ).pipe(
        Effect.map((result) => ({ ...result, code: 0 })),
        Effect.catch((error) =>
          Effect.succeed({
            stdout: "stdout" in error ? (error.stdout ?? "") : "",
            stderr: error.message,
            code: "exitCode" in error ? (error.exitCode ?? 127) : 127,
          }),
        ),
      );

  const platformAvailability: DeviceHost.DeviceHost["Service"]["platformAvailability"] = (
    platform,
  ) =>
    provide(probe(config)).pipe(
      Effect.map((value) => {
        summary = { ...summary, platforms: value.platforms };
        return value.platforms.find((p) => p.platform === platform)!;
      }),
      Effect.orElseSucceed(() => ({
        platform,
        available: false,
        reason: "Cannot reach device host. Test its SSH connection in Settings.",
      })),
    );

  const connectOnce = Effect.fn("SshDeviceHost.connectOnce")(function* (): Effect.fn.Return<
    DeviceHost.DeviceHostReady & { agentDevice?: DeviceHost.DeviceHostAgentReady["agentDevice"] },
    DeviceHost.DeviceHostError
  > {
    // A reconnect restarts the registration this instance already cleared to run.
    const registration = registered ?? (yield* launchGate());
    registered = registration;
    const run = runIn(registration);
    const result = yield* provide(
      bootstrap(
        config,
        registration.owner,
        wantsAgent ? "agent-start" : "start",
        registration.root,
        summary.platforms,
      ),
    );
    yield* onStatus("starting");
    const remote = yield* decodeStarted(result.stdout.trim()).pipe(
      Effect.mapError(
        (cause) =>
          new DeviceHost.DeviceHostError({
            hostId: config.id,
            step: "reading host endpoints",
            cause,
          }),
      ),
    );
    summary = {
      ...summary,
      platforms: remote.platforms,
      tools: remote.tools,
      hubInstalled: true,
      agentDeviceInstalled: wantsAgent || summary.agentDeviceInstalled,
    };
    const hubPort = yield* net.reserveLoopbackPort("127.0.0.1").pipe(
      Effect.mapError(
        (cause) =>
          new DeviceHost.DeviceHostError({
            hostId: config.id,
            step: "reserving hub port",
            cause,
          }),
      ),
    );
    const daemonPort = yield* net.reserveLoopbackPort("127.0.0.1").pipe(
      Effect.mapError(
        (cause) =>
          new DeviceHost.DeviceHostError({
            hostId: config.id,
            step: "reserving daemon port",
            cause,
          }),
      ),
    );
    const scope = yield* Scope.make();
    connectionScope = scope;
    const child = yield* spawner
      .spawn(
        ChildProcess.make(
          ssh,
          [
            ...baseSshArgs(targetFor(config), { batchMode: "yes" }),
            ...identityArgs(config),
            "-o",
            "ExitOnForwardFailure=yes",
            // A user's config could clear the -L forwards, which ssh would then never bind
            // while still running the command that prints the marker.
            "-o",
            "ClearAllForwardings=no",
            // Multiplexed clients exit after handing forwards to the master; own this connection.
            "-o",
            "ControlMaster=no",
            "-o",
            "ControlPath=none",
            "-o",
            "ControlPersist=no",
            "-o",
            "ServerAliveInterval=10",
            "-o",
            "ServerAliveCountMax=3",
            "-T",
            "-L",
            `127.0.0.1:${hubPort}:127.0.0.1:${remote.hubPort}`,
            ...(remote.daemonPort === undefined
              ? []
              : ["-L", `127.0.0.1:${daemonPort}:127.0.0.1:${remote.daemonPort}`]),
            config.target,
            // The server holds the only write end of this stdin, so when it exits for any
            // reason the remote command sees EOF and ssh exits once its forwarded connections
            // close, instead of being orphaned. `exec` makes sshd, not a login shell, its parent.
            "exec",
            "sh",
            "-c",
            quoteRemoteArg(HOLD_TUNNEL),
          ],
          { stdin: TUNNEL_HEARTBEAT, stdout: "pipe", stderr: "pipe" },
        ),
      )
      .pipe(
        Effect.provideService(Scope.Scope, scope),
        Effect.mapError(
          (cause) =>
            new DeviceHost.DeviceHostError({ hostId: config.id, step: "forwarding ports", cause }),
        ),
      );
    let stderr = "";
    yield* child.stderr.pipe(
      Stream.decodeText(),
      Stream.runForEach((chunk) =>
        Effect.sync(() => {
          stderr = (stderr + chunk).slice(-2000);
        }),
      ),
      Effect.forkIn(scope),
    );
    // The reserved ports were free only for a moment, and another OS account may listen on one
    // now. OpenSSH binds every -L listener before it starts the remote command, and with
    // ExitOnForwardFailure it exits instead when one cannot bind. So nothing, not even a
    // readiness probe, reaches the ports until the remote command reports in.
    const forwardsHeld = yield* child.stdout.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.filter((line) => line === FORWARDS_HELD),
      Stream.runHead,
      Effect.timeoutOption("15 seconds"),
      Effect.map(Option.flatten),
      Effect.orElseSucceed(Option.none),
    );
    if (Option.isNone(forwardsHeld)) {
      return yield* new DeviceHost.DeviceHostError({
        hostId: config.id,
        step: "forwarding ports",
        cause: new Error(stderr || "SSH did not confirm its forwarded ports."),
      });
    }
    const forwardLost = () =>
      new DeviceHost.DeviceHostError({
        hostId: config.id,
        step: "waiting for SSH forward",
        cause: new Error(stderr || "SSH exited and released its forwarded ports."),
      });
    const hubOrigin = `http://127.0.0.1:${hubPort}`;
    const next = {
      nodePath: remote.nodePath,
      // The forward and the remote hub both require the hub's token.
      hub: { origin: hubOrigin, token: remote.hubToken },
      devices: makeDeviceHubOperations({
        hostId: config.id,
        origin: hubOrigin,
        token: remote.hubToken,
        http,
        run,
        // Keep probing negative reports so tooling installed after connecting is still found.
        platformAvailable: (platform) =>
          Effect.suspend(() =>
            summary.platforms.some((p) => p.platform === platform && p.available)
              ? Effect.succeed(true)
              : platformAvailability(platform).pipe(
                  Effect.map((availability) => availability.available),
                ),
          ),
      }),
      ...(remote.daemonPort !== undefined &&
      remote.token !== undefined &&
      remote.entryPath !== undefined
        ? {
            agentDevice: {
              baseUrl: `http://127.0.0.1:${daemonPort}`,
              token: remote.token,
              entryPath: remote.entryPath,
            },
          }
        : {}),
      helpers: remote.helpers,
      run,
    };
    for (const [baseUrl, route] of [
      [next.hub.origin, "/readyz"],
      ...(next.agentDevice ? [[next.agentDevice.baseUrl, "/health"]] : []),
    ]) {
      yield* waitForHttpReady({
        baseUrl: baseUrl!,
        path: route!,
        timeoutMs: 15000,
        makeError: () =>
          new DeviceHost.DeviceHostError({
            hostId: config.id,
            step: "waiting for SSH forward",
            cause: new Error(stderr || "Forwarded endpoint did not answer."),
          }),
      }).pipe(
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.raceFirst(
          child.exitCode.pipe(Effect.ignore, Effect.andThen(Effect.fail(forwardLost()))),
        ),
      );
    }
    // The marker vouches for the ports only while ssh holds them. Once it exits, whoever binds
    // them next would receive the tokens that onReady and later requests send.
    if (!(yield* child.isRunning.pipe(Effect.orElseSucceed(() => false)))) {
      return yield* forwardLost();
    }
    if (next.agentDevice) yield* onReady({ ...next, agentDevice: next.agentDevice });
    ready = next.agentDevice
      ? { ...next, releaseAgentSession: releaseAgentDeviceSession(http, next.agentDevice) }
      : next;
    yield* onStatus("ready");
    reconnectScope = scope;
    // Reconnect also repairs helpers that died while SSH itself stayed connected.
    // A loaded host can miss a probe or two while still working, and reconnecting
    // then drops the forward in use, so only consecutive misses count.
    const unhealthy = Effect.gen(function* () {
      let misses = 0;
      while (true) {
        yield* Effect.sleep("10 seconds");
        const alive = yield* http.get(`${next.hub.origin}/readyz`).pipe(
          Effect.timeout("5 seconds"),
          Effect.map((r) => r.status === 200),
          Effect.orElseSucceed(() => false),
        );
        const daemonAlive = next.agentDevice
          ? yield* http.get(`${next.agentDevice!.baseUrl}/health`).pipe(
              Effect.timeout("5 seconds"),
              Effect.map((r) => r.status === 200),
              Effect.orElseSucceed(() => false),
            )
          : true;
        misses = alive && daemonAlive ? 0 : misses + 1;
        if (misses >= UNHEALTHY_PROBE_LIMIT) return;
      }
    });
    yield* Effect.gen(function* () {
      yield* Effect.raceFirst(child.exitCode.pipe(Effect.ignore), unhealthy);
      if (stopped || connectionScope !== scope) return;
      ready = null;
      yield* onStatus("starting", "Reconnecting to device host…");
      yield* Scope.close(scope, Exit.void);
      let delay = 1000;
      while (true) {
        if (stopped || reconnectScope !== scope) return;
        yield* Effect.sleep(delay);
        const failed = yield* lock.withPermit(
          Effect.gen(function* () {
            if (stopped || ready !== null || reconnectScope !== scope) return false;
            const result = yield* connect().pipe(Effect.asVoid, Effect.result);
            if (result._tag === "Success") return false;
            if (stopped || ready !== null || reconnectScope !== scope) return false;
            yield* onStatus("failed", result.failure.message);
            return true;
          }),
        );
        if (!failed) return;
        delay = Math.min(delay * 2, 30000);
      }
    }).pipe(Effect.forkIn(parentScope));
    return next;
  });

  const closeConnection = Effect.suspend(() => {
    const failedScope = connectionScope;
    connectionScope = null;
    ready = null;
    return failedScope ? Scope.close(failedScope, Exit.void) : Effect.void;
  });

  const connect = Effect.fn("SshDeviceHost.connect")(function* () {
    for (let attempt = 0; ; attempt++) {
      const result = yield* connectOnce().pipe(
        Effect.onInterrupt(() => closeConnection),
        Effect.result,
      );
      if (result._tag === "Success") return result.success;
      yield* closeConnection;
      // SSH binds after the reservation is released, so a competing bind needs fresh ports.
      if (
        attempt >= 2 ||
        !["forwarding ports", "waiting for SSH forward"].includes(result.failure.step)
      )
        return yield* result.failure;
    }
  });

  const ensureReady: DeviceHost.DeviceHost["Service"]["ensureReady"] = (onPhase) =>
    lock.withPermit(
      Effect.gen(function* () {
        stopped = false;
        if (ready) return ready;
        summary = yield* provide(probe(config));
        yield* onPhase(
          summary.hubInstalled ? "starting" : "installing",
          summary.hubInstalled
            ? undefined
            : deviceToolInstallMessage("device hub", summary.tools?.hub),
        );
        return yield* connect().pipe(
          Effect.tapError(() =>
            connectionScope ? Scope.close(connectionScope, Exit.void) : Effect.void,
          ),
        );
      }),
    );
  const stop = lock.withPermit(
    Effect.gen(function* () {
      stopped = true;
      ready = null;
      reconnectScope = null;
      if (connectionScope) yield* Scope.close(connectionScope, Exit.void);
      connectionScope = null;
      const registration = registered;
      registered = null;
      wantsAgent = false;
      if (!registration) return;
      // Only a verified stop retires the record; otherwise the next launch stops it again.
      yield* stopRegistration(registration).pipe(
        Effect.flatMap((report) =>
          retirementBlock(report) === null
            ? Effect.flatMap(nowIso, (now) =>
                provide(
                  updateLedger(config.id, config.target, (registrations) =>
                    markRegistrationStopped(registrations, registration, now),
                  ),
                ),
              )
            : Effect.logWarning("SSH devices did not stop", { hostId: config.id, report }),
        ),
        Effect.catch((cause) =>
          Effect.logWarning("Could not stop SSH devices", { hostId: config.id, cause }),
        ),
      );
    }),
  );
  const resolveRegistrationsOf = (resolution: SshRegistrationResolution) =>
    lock.withPermit(
      Effect.gen(function* () {
        if (!canResolveRegistrationBlock(block, resolution)) {
          return yield* new DeviceHost.DeviceHostError({
            hostId: config.id,
            step: "resolving earlier devices",
            cause: new Error("The registration state has changed. Refresh and try again."),
          });
        }
        const target = yield* registrationTarget;
        const now = yield* nowIso;
        yield* provide(
          updateLedger(config.id, config.target, (registrations) =>
            resolveRegistrations(registrations, target, resolution, now),
          ),
        );
        yield* Effect.logInfo("Resolved earlier SSH devices", { hostId: config.id, resolution });
        block = undefined;
      }),
    );
  const stopAgentProcess = registrationTarget.pipe(
    Effect.flatMap((target) =>
      provide(bootstrap(config, (registered ?? target).owner, "stop-agent")),
    ),
  );
  const changeAgent = (enabled: boolean) =>
    lock.withPermit(
      Effect.gen(function* () {
        wantsAgent = enabled;
        if (enabled && ready?.agentDevice) return { ...ready, agentDevice: ready.agentDevice };
        if (!enabled && !ready?.agentDevice) return null;
        ready = null;
        reconnectScope = null;
        const previousScope = connectionScope;
        connectionScope = null;
        if (previousScope) yield* Scope.close(previousScope, Exit.void);
        if (!enabled) yield* stopAgentProcess;
        return yield* connect().pipe(
          Effect.onError(() =>
            Effect.gen(function* () {
              const failedScope = connectionScope;
              connectionScope = null;
              if (failedScope) yield* Scope.close(failedScope, Exit.void);
              if (enabled) yield* stopAgentProcess.pipe(Effect.ignore);
            }),
          ),
        );
      }),
    );
  yield* Effect.addFinalizer(() => stop);
  return {
    id: config.id,
    label: config.label,
    summary: Effect.sync(() => withBlock(summary)),
    inspect: provide(probe(config)).pipe(
      Effect.map((value) => {
        summary = value;
        return withBlock(value);
      }),
    ),
    current: Effect.sync(() => ready),
    ensureReady,
    ensureAgentReady: (onPhase) =>
      ensureReady(onPhase).pipe(
        Effect.flatMap(() =>
          onPhase(
            summary.agentDeviceInstalled ? "starting" : "installing",
            summary.agentDeviceInstalled
              ? undefined
              : deviceToolInstallMessage("agent tools", summary.tools?.agent),
          ),
        ),
        Effect.flatMap(() => changeAgent(true)),
        Effect.flatMap((value) =>
          value?.agentDevice
            ? Effect.succeed({ ...value, agentDevice: value.agentDevice })
            : Effect.fail(
                new DeviceHost.DeviceHostError({
                  hostId: config.id,
                  step: "starting agent tools",
                  cause: new Error("Daemon endpoint missing"),
                }),
              ),
        ),
      ),
    stopAgent: changeAgent(false).pipe(Effect.asVoid, Effect.ignore),
    stop,
    platformAvailability,
    resolveRegistrations: resolveRegistrationsOf,
  } satisfies DeviceHost.DeviceHost["Service"] & {
    readonly resolveRegistrations: (
      resolution: SshRegistrationResolution,
    ) => Effect.Effect<void, DeviceHost.DeviceHostError>;
  };
});
