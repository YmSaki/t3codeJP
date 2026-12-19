import { expect, it } from "@effect/vitest";
import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Net from "@t3tools/shared/Net";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import * as HostProcess from "@t3tools/shared/HostProcess";
// @effect-diagnostics-next-line nodeBuiltinImport:off - runs the generated script with real Node.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off - the expected owner is computed independently of Effect's Digest.
import * as NodeCrypto from "node:crypto";
import * as ServerConfig from "../config.ts";
import * as DeviceHost from "./DeviceHost.ts";
import { SSH_DEVICE_ROOT } from "./sshDeviceScript.ts";
import * as SshDeviceHost from "./SshDeviceHost.ts";

const writeEnvironmentId = (home: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const server = yield* ServerConfig.ServerConfig;
    yield* fs.writeFileString(server.environmentIdPath, "environment-fixture");
    return server;
  }).pipe(Effect.provide(ServerConfig.layerTest(home, home)));

const scriptOf = (command: ChildProcess.Command) =>
  Effect.gen(function* () {
    const stdin = command._tag === "StandardCommand" ? command.options.stdin : undefined;
    if (
      !stdin ||
      typeof stdin !== "object" ||
      !("stream" in stdin) ||
      !Stream.isStream(stdin.stream)
    )
      return yield* Effect.die("Missing script");
    return yield* stdin.stream.pipe(
      Stream.decodeText(),
      Stream.runFold(
        () => "",
        (a, b) => a + b,
      ),
    );
  });

it.effect("names the remote owner from the environment id, state directory, and host id", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped();
    const ownerFor = SshDeviceHost.ownerFor("host-1").pipe(
      Effect.provide(ServerConfig.layerTest(home, home)),
    );
    // Falling back to another value would move this environment's registrations silently.
    expect(yield* Effect.flip(ownerFor)).toMatchObject({
      _tag: "DeviceHostError",
      cause: { _tag: "SshRegistrationError", reason: "environment_id_unreadable" },
    });
    const server = yield* writeEnvironmentId(home);
    expect(yield* ownerFor).toBe(
      NodeCrypto.createHash("sha256")
        .update(`environment-fixture\0${server.stateDir}\0host-1`)
        .digest("hex")
        .slice(0, 24),
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer)),
  ),
);

it.effect("rejects a stale discard after a retry finds the earlier registration locked", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped();
    const server = yield* writeEnvironmentId(home);
    const ledgerPath = `${server.stateDir}/device/ssh/test.json`;
    const recorded = (owner: string) => ({
      target: "test.example",
      port: null,
      root: SSH_DEVICE_ROOT,
      owner,
      stateDir: server.stateDir,
      status: "active",
      updatedAt: "2026-12-01T00:00:00.000Z",
    });
    const original = JSON.stringify({ registrations: [recorded("previous-owner")] });
    yield* fs.makeDirectory(`${server.stateDir}/device/ssh`, { recursive: true });
    yield* fs.writeFileString(ledgerPath, original);
    let locked = false;
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        const script = yield* scriptOf(command);
        const output = script.includes('const mode = "probe"')
          ? { nodePath: "/node", platforms: [{ platform: "ios", available: true }] }
          : locked
            ? { locked: true }
            : { unmatched: true };
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(123),
          stdout: Stream.make(new TextEncoder().encode(JSON.stringify(output))),
          stderr: Stream.empty,
          all: Stream.empty,
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          stdin: Sink.drain,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        });
      }),
    );
    const host = yield* SshDeviceHost.make({
      kind: "ssh",
      id: "test",
      label: "Test",
      target: "test.example",
    }).pipe(
      Effect.provide(Layer.mergeAll(ServerConfig.layerTest(home, home), Net.layer)),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.die("No HTTP expected")),
      ),
    );
    const failedLaunch = Effect.flip(host.ensureReady(() => Effect.void));
    expect((yield* failedLaunch).cause).toMatchObject({ reason: "unmatched" });
    locked = true;
    expect((yield* failedLaunch).cause).toMatchObject({ reason: "locked" });
    expect(yield* Effect.isFailure(host.resolveRegistrations("discard"))).toBe(true);
    expect((yield* host.summary).registrationBlock).toBe("locked");
    expect(JSON.parse(yield* fs.readFileString(ledgerPath))).toEqual(JSON.parse(original));
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer)),
  ),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "starts only after earlier registrations on the host are stopped or discarded",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      const remote = yield* fs.makeTempDirectoryScoped();
      const server = yield* writeEnvironmentId(home);
      yield* fs.makeDirectory(`${remote}/bin`);
      yield* fs.writeFileString(`${remote}/bin/npm`, "#!/bin/sh\necho 10.0.0\n");
      yield* fs.chmod(`${remote}/bin/npm`, 0o755);
      const previousState = `${remote}/${SSH_DEVICE_ROOT}/hosts/previous-owner`;
      yield* fs.makeDirectory(previousState, { recursive: true });
      // This test process stands in for a daemon whose recorded CLI cannot be trusted.
      yield* fs.writeFileString(
        `${previousState}/daemon.json`,
        JSON.stringify({ pid: process.pid }),
      );
      yield* fs.writeFileString(
        `${previousState}/agent.json`,
        JSON.stringify({ entryPath: `${remote}/elsewhere.mjs` }),
      );
      const ledgerPath = `${server.stateDir}/device/ssh/test.json`;
      const recorded = (owner: string) => ({
        target: "test.example",
        port: null,
        root: SSH_DEVICE_ROOT,
        owner,
        stateDir: server.stateDir,
        status: "active",
        updatedAt: "2026-12-01T00:00:00.000Z",
      });
      const ledger = Effect.map(
        fs.readFileString(ledgerPath),
        (text) =>
          (JSON.parse(text) as { registrations: Array<{ owner: string; status: string }> })
            .registrations,
      );
      const modes: string[] = [];
      // Runs each bootstrap with real Node in the temporary remote HOME instead of over SSH.
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          const script = yield* scriptOf(command);
          modes.push(/const mode = "([^"]+)"/.exec(script)?.[1] ?? "");
          const result = NodeChildProcess.spawnSync(process.execPath, [], {
            input: script,
            env: { HOME: remote, PATH: `${remote}/bin` },
            encoding: "utf8",
          });
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(123),
            stdout: Stream.make(new TextEncoder().encode(result.stdout)),
            stderr: Stream.make(new TextEncoder().encode(result.stderr)),
            all: Stream.empty,
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(result.status ?? 1)),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            stdin: Sink.drain,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
            unref: Effect.succeed(Effect.void),
          });
        }),
      );
      const host = yield* SshDeviceHost.make({
        kind: "ssh",
        id: "test",
        label: "Test",
        target: "test.example",
      }).pipe(
        Effect.provide(Layer.mergeAll(ServerConfig.layerTest(home, home), Net.layer)),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die("No HTTP expected")),
        ),
      );
      const current = yield* SshDeviceHost.ownerFor("test").pipe(
        Effect.provide(ServerConfig.layerTest(home, home)),
      );
      const ensureReady = Effect.flip(host.ensureReady(() => Effect.void));

      yield* fs.makeDirectory(`${server.stateDir}/device/ssh`, { recursive: true });
      yield* fs.writeFileString(ledgerPath, "not json");
      expect((yield* ensureReady).cause).toMatchObject({ reason: "ledger_unreadable" });
      expect(modes).toEqual(["probe"]);

      yield* fs.writeFileString(
        ledgerPath,
        JSON.stringify({
          registrations: [recorded("previous-owner"), recorded("never-started-owner")],
        }),
      );
      modes.length = 0;
      expect((yield* ensureReady).cause).toMatchObject({
        _tag: "SshRegistrationError",
        reason: "untrusted_executable",
      });
      // A failed stop does not skip the rest, so the discard below forgets only the failed one.
      expect(modes).toEqual(["probe", "stop", "stop"]);
      expect((yield* host.summary).registrationBlock).toBe("untrusted_executable");
      expect((yield* ledger).map(({ owner, status }) => [owner, status])).toEqual([
        ["previous-owner", "active"],
        ["never-started-owner", "stopped"],
      ]);
      expect(yield* fs.readDirectory(`${remote}/${SSH_DEVICE_ROOT}/hosts`)).toEqual([
        "previous-owner",
      ]);

      // A stop that fails without a report still offers the way out.
      yield* fs.writeFileString(`${previousState}/runtime.lock`, "not a lock");
      modes.length = 0;
      expect((yield* ensureReady).cause).toMatchObject({ reason: "stop_failed" });
      expect(modes).toEqual(["probe", "stop"]);
      expect((yield* host.summary).registrationBlock).toBe("stop_failed");
      expect((yield* ledger).find(({ owner }) => owner === "previous-owner")?.status).toBe(
        "active",
      );
      yield* fs.remove(`${previousState}/runtime.lock`);

      yield* host.resolveRegistrations("discard");
      expect((yield* host.summary).registrationBlock).toBeUndefined();
      modes.length = 0;
      const started = yield* ensureReady;
      expect(modes).toEqual(["probe", "start"]);
      expect(started.cause).toMatchObject({ stderr: expect.stringContaining("Android SDK") });
      expect((yield* ledger).map(({ owner, status }) => [owner, status])).toEqual([
        ["previous-owner", "discarded"],
        ["never-started-owner", "stopped"],
        [current, "active"],
      ]);
      // Discarding forgets the registration without stopping it.
      yield* fs.access(`${previousState}/daemon.json`);

      // Removing the host keeps every record that was not verified stopped.
      const removeHost = Effect.andThen(
        host.stop,
        SshDeviceHost.forgetRegistrations("test").pipe(
          Effect.provide(ServerConfig.layerTest(home, home)),
        ),
      );
      yield* removeHost;
      expect((yield* ledger).map(({ owner, status }) => [owner, status])).toEqual([
        ["previous-owner", "discarded"],
        ["never-started-owner", "stopped"],
        [current, "stopped"],
      ]);

      yield* fs.writeFileString(
        ledgerPath,
        JSON.stringify({
          registrations: [{ ...recorded("moved-owner"), stateDir: `${home}/elsewhere` }],
        }),
      );
      modes.length = 0;
      expect((yield* ensureReady).cause).toMatchObject({ reason: "state_dir_changed" });
      expect(modes).toEqual(["probe"]);
      yield* host.resolveRegistrations("separate");
      yield* ensureReady;
      yield* removeHost;
      expect((yield* ledger).map(({ owner, status }) => [owner, status])).toEqual([
        ["moved-owner", "separated"],
        [current, "stopped"],
      ]);

      yield* fs.writeFileString(
        ledgerPath,
        JSON.stringify({ registrations: [{ ...recorded(current), status: "stopped" }] }),
      );
      yield* removeHost;
      expect(yield* fs.exists(ledgerPath)).toBe(false);
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer)),
    ),
);

it.effect("preserves installed status after probes and cleans failed agent activation", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped();
    yield* writeEnvironmentId(home);
    const modes: string[] = [];
    const owners: string[] = [];
    const tunnelArgs: string[][] = [];
    const tunnelStdins: unknown[] = [];
    const commandArgs: string[][] = [];
    let forwards = 0;
    let failForward = true;
    let rejectConfig = true;
    const releases: Array<string | undefined> = [];
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        if (command._tag !== "StandardCommand") return yield* Effect.die("Unexpected command");
        const forwarding = command.args.includes("-L");
        (forwarding ? tunnelArgs : commandArgs).push(command.args.map(String));
        if (forwarding) tunnelStdins.push(command.options.stdin);
        let output = "";
        let exitCode = 0;
        if (forwarding) {
          if (failForward) {
            failForward = false;
            return yield* PlatformError.systemError({
              _tag: "AlreadyExists",
              module: "ChildProcess",
              method: "spawn",
              description: "Port already bound",
            });
          }
          forwards++;
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              forwards--;
            }),
          );
        } else {
          const stdin = command.options.stdin;
          if (
            !stdin ||
            typeof stdin !== "object" ||
            !("stream" in stdin) ||
            !Stream.isStream(stdin.stream)
          )
            return yield* Effect.die("Missing script");
          const script = yield* stdin.stream.pipe(
            Stream.decodeText(),
            Stream.runFold(
              () => "",
              (a, b) => a + b,
            ),
          );
          const mode = /const mode = "([^"]+)"/.exec(script)?.[1] ?? "";
          modes.push(mode);
          owners.push(/const owner = "([^"]+)"/.exec(script)?.[1] ?? "");
          output = JSON.stringify({
            nodePath: "/node",
            platforms: [{ platform: "ios", available: true }],
            hubPort: 1234,
            helpers: { serveSimAxSettings: null, serveSimCli: null },
            ...(mode === "agent-start"
              ? { daemonPort: 1235, token: "fixture", entryPath: "/agent.mjs" }
              : {}),
          });
          if (mode === "") {
            output = `${"verbose-prefix ".repeat(400)}PANIC: emulator SDK is broken\n`;
            exitCode = 1;
          }
        }
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(123),
          stdout: Stream.make(new TextEncoder().encode(output)),
          stderr: Stream.empty,
          all: Stream.empty,
          exitCode: forwarding
            ? Effect.never
            : Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
          isRunning: Effect.succeed(forwarding),
          kill: () => Effect.void,
          stdin: Sink.drain,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        });
      }),
    );
    const host = yield* SshDeviceHost.make(
      { kind: "ssh", id: "test", label: "Test", target: "test.example" },
      () =>
        rejectConfig
          ? Effect.fail(
              new DeviceHost.DeviceHostError({
                hostId: "test",
                step: "configuring agent access",
                cause: new Error("fixture failure"),
              }),
            )
          : Effect.void,
    ).pipe(
      Effect.provide(Layer.mergeAll(ServerConfig.layerTest(home, home), Net.layer)),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.sync(() => {
            if (!request.url.endsWith("/rpc"))
              return HttpClientResponse.fromWeb(request, new Response("ok"));
            releases.push(request.headers.authorization);
            return HttpClientResponse.fromWeb(request, Response.json({ result: { ok: true } }));
          }),
        ),
      ),
    );
    yield* host.ensureReady(() => Effect.void);
    yield* SshDeviceHost.probe({
      kind: "ssh",
      id: "test",
      label: "Test",
      target: "test.example",
    }).pipe(
      Effect.provide(ServerConfig.layerTest(home, home)),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    expect(new Set(owners).size).toBe(1);
    expect(owners[0]).toMatch(/^[a-f0-9]{24}$/);
    expect(forwards).toBe(1);
    expect(modes.filter((mode) => mode === "start")).toHaveLength(2);
    const ready = yield* host.current;
    expect(ready).not.toBeNull();
    if (ready) {
      const failed = yield* ready.run("emulator", ["-list-avds"]);
      expect(
        commandArgs.some((args) => args.join(" ").includes(`$HOME/.t3/device/hosts/${owners[0]}`)),
      ).toBe(true);
      expect(failed.code).toBe(1);
      expect(failed.stdout).toMatch(/^\[truncated\]/);
      expect(failed.stderr).toBe(failed.stdout.trim());
      expect(failed.stderr).toMatch(/PANIC: emulator SDK is broken$/);
    }
    yield* host.platformAvailability("ios");
    expect((yield* host.summary).hubInstalled).toBe(true);
    const failed = yield* host.ensureAgentReady(() => Effect.void).pipe(Effect.result);
    expect(failed._tag).toBe("Failure");
    expect(forwards).toBe(0);
    expect(modes.at(-1)).toBe("stop-agent");
    expect(yield* host.current).toBeNull();
    rejectConfig = false;
    yield* host.ensureAgentReady(() => Effect.void);
    yield* host.platformAvailability("ios");
    expect((yield* host.summary).agentDeviceInstalled).toBe(true);
    // Close releases agent sessions through the forwarded daemon.
    const agentReady = yield* host.current;
    yield* agentReady!.releaseAgentSession!("t3-session", "device");
    expect(releases).toEqual(["Bearer fixture"]);
    yield* host.stopAgent;
    expect(forwards).toBe(1);
    const multiplexingOff = ["ControlMaster=no", "ControlPath=none", "ControlPersist=no"];
    expect(tunnelArgs.length).toBeGreaterThan(0);
    for (const args of tunnelArgs) {
      for (const option of multiplexingOff) {
        const index = args.indexOf(option);
        expect(index).toBeGreaterThan(0);
        expect(args[index - 1]).toBe("-o");
      }
      // The tunnel lives only as long as the server holds the write end of its stdin.
      expect(args).not.toContain("-N");
      expect(args.slice(args.indexOf("test.example") + 1)).toEqual([
        "sh",
        "-c",
        "'exec cat >/dev/null'",
      ]);
    }
    expect(tunnelStdins).toEqual(tunnelArgs.map(() => "pipe"));
    expect(commandArgs.length).toBeGreaterThan(0);
    for (const args of commandArgs) {
      for (const option of multiplexingOff) expect(args).not.toContain(option);
    }
    yield* host.stop;
    expect(forwards).toBe(0);
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer)),
  ),
);

it.effect("releases the forward of a bootstrap interrupted before its hub answered", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped();
    yield* writeEnvironmentId(home);
    const probing = yield* Deferred.make<void>();
    let holdReadiness = true;
    let forwards = 0;
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        const forwarding = command._tag === "StandardCommand" && command.args.includes("-L");
        if (forwarding) {
          forwards++;
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              forwards--;
            }),
          );
        }
        const output = forwarding
          ? ""
          : JSON.stringify({
              nodePath: "/node",
              platforms: [{ platform: "ios", available: true }],
              hubPort: 1234,
              helpers: { serveSimAxSettings: null, serveSimCli: null },
            });
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(123),
          stdout: Stream.make(new TextEncoder().encode(output)),
          stderr: Stream.empty,
          all: Stream.empty,
          exitCode: forwarding ? Effect.never : Effect.succeed(ChildProcessSpawner.ExitCode(0)),
          isRunning: Effect.succeed(forwarding),
          kill: () => Effect.void,
          stdin: Sink.drain,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        });
      }),
    );
    const publishing = yield* Deferred.make<void>();
    let holdReadyStatus = false;
    const host = yield* SshDeviceHost.make(
      {
        kind: "ssh",
        id: "test",
        label: "Test",
        target: "test.example",
      },
      undefined,
      (status) =>
        status === "ready" && holdReadyStatus
          ? Deferred.succeed(publishing, undefined).pipe(Effect.andThen(Effect.never))
          : Effect.void,
    ).pipe(
      Effect.provide(Layer.mergeAll(ServerConfig.layerTest(home, home), Net.layer)),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.gen(function* () {
            if (holdReadiness) {
              yield* Deferred.succeed(probing, undefined);
              return yield* Effect.never;
            }
            return HttpClientResponse.fromWeb(request, new Response("ok"));
          }),
        ),
      ),
    );
    const first = yield* host.ensureReady(() => Effect.void).pipe(Effect.forkChild);
    yield* Deferred.await(probing);
    yield* Fiber.interrupt(first);
    expect(forwards).toBe(0);
    holdReadiness = false;
    yield* host.ensureReady(() => Effect.void);
    yield* host.stop;
    expect(forwards).toBe(0);
    holdReadyStatus = true;
    const second = yield* host.ensureReady(() => Effect.void).pipe(Effect.forkChild);
    yield* Deferred.await(publishing);
    yield* Fiber.interrupt(second);
    holdReadyStatus = false;
    yield* host.ensureReady(() => Effect.void);
    expect(forwards).toBe(1);
    yield* host.stop;
    expect(forwards).toBe(0);
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer)),
  ),
);

it.effect("lists Android devices without probing the host again once it reports Android", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped();
    yield* writeEnvironmentId(home);
    const modes: string[] = [];
    let androidInstalled = false;
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        if (command._tag !== "StandardCommand") return yield* Effect.die("Unexpected command");
        const forwarding = command.args.includes("-L");
        let output = "";
        if (!forwarding) {
          const stdin = command.options.stdin;
          const script =
            stdin && typeof stdin === "object" && "stream" in stdin && Stream.isStream(stdin.stream)
              ? yield* stdin.stream.pipe(
                  Stream.decodeText(),
                  Stream.runFold(
                    () => "",
                    (a, b) => a + b,
                  ),
                )
              : "";
          const mode = /const mode = "([^"]+)"/.exec(script)?.[1] ?? "";
          modes.push(mode);
          output =
            mode === ""
              ? "Pixel_8\n"
              : JSON.stringify({
                  nodePath: "/node",
                  platforms: [
                    { platform: "ios", available: true },
                    { platform: "android", available: androidInstalled },
                  ],
                  hubPort: 1234,
                  helpers: { serveSimAxSettings: null, serveSimCli: null },
                });
        }
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(123),
          stdout: Stream.make(new TextEncoder().encode(output)),
          stderr: Stream.empty,
          all: Stream.empty,
          exitCode: forwarding ? Effect.never : Effect.succeed(ChildProcessSpawner.ExitCode(0)),
          isRunning: Effect.succeed(forwarding),
          kill: () => Effect.void,
          stdin: Sink.drain,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        });
      }),
    );
    const host = yield* SshDeviceHost.make({
      kind: "ssh",
      id: "test",
      label: "Test",
      target: "test.example",
    }).pipe(
      Effect.provide(Layer.mergeAll(ServerConfig.layerTest(home, home), Net.layer)),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(
                request.url.endsWith("/api/devices")
                  ? JSON.stringify({ simulators: [], emulators: [] })
                  : "ok",
              ),
            ),
          ),
        ),
      ),
    );
    const ready = yield* host.ensureReady(() => Effect.void);
    const androidNames = ready.devices.list.pipe(
      Effect.map((list) =>
        list.devices.filter((device) => device.platform === "android").map((device) => device.name),
      ),
    );

    modes.splice(0);

    expect(yield* androidNames).toEqual([]);
    expect(modes.splice(0)).toEqual(["probe"]);
    expect(yield* androidNames).toEqual([]);
    expect(modes.splice(0)).toEqual(["probe"]);

    // The SDK appears after connecting, so the next listing still probes the host.
    androidInstalled = true;
    expect(yield* androidNames).toEqual(["Pixel_8"]);
    expect(modes.splice(0)).toEqual(["probe", ""]);

    // Android is now known to be available, so listing only runs `emulator -list-avds`.
    expect(yield* androidNames).toEqual(["Pixel_8"]);
    expect(modes.splice(0)).toEqual([""]);

    androidInstalled = false;
    expect((yield* host.platformAvailability("android")).available).toBe(false);
    expect(modes.splice(0)).toEqual(["probe"]);
    expect(yield* androidNames).toEqual([]);
    expect(modes.splice(0)).toEqual(["probe"]);

    androidInstalled = true;
    yield* host.inspect;
    expect(modes.splice(0)).toEqual(["probe"]);
    expect(yield* androidNames).toEqual(["Pixel_8"]);
    expect(modes.splice(0)).toEqual([""]);
    yield* host.stop;
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer)),
  ),
);

it.effect(
  "keeps the SSH forward through slow health probes and reconnects once the hub stays down",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      yield* writeEnvironmentId(home);
      let forwardSpawns = 0;
      let hubAnswers = true;
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          if (command._tag !== "StandardCommand") return yield* Effect.die("Unexpected command");
          const forwarding = command.args.includes("-L");
          // A fresh forward reaches a working hub again.
          if (forwarding && ++forwardSpawns > 1) hubAnswers = true;
          const output = JSON.stringify({
            nodePath: "/node",
            platforms: [{ platform: "ios", available: true }],
            hubPort: 1234,
            helpers: { serveSimAxSettings: null, serveSimCli: null },
          });
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(123),
            stdout: Stream.make(new TextEncoder().encode(output)),
            stderr: Stream.empty,
            all: Stream.empty,
            exitCode: forwarding ? Effect.never : Effect.succeed(ChildProcessSpawner.ExitCode(0)),
            isRunning: Effect.succeed(forwarding),
            kill: () => Effect.void,
            stdin: Sink.drain,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
            unref: Effect.succeed(Effect.void),
          });
        }),
      );
      const host = yield* SshDeviceHost.make({
        kind: "ssh",
        id: "test",
        label: "Test",
        target: "test.example",
      }).pipe(
        Effect.provide(Layer.mergeAll(ServerConfig.layerTest(home, home), Net.layer)),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            hubAnswers
              ? Effect.succeed(HttpClientResponse.fromWeb(request, new Response("ok")))
              : Effect.never,
          ),
        ),
      );
      yield* host.ensureReady(() => Effect.void);
      expect(forwardSpawns).toBe(1);

      // A loaded host can miss a probe or two without being gone; the forward stays up.
      hubAnswers = false;
      yield* TestClock.adjust("30 seconds");
      hubAnswers = true;
      yield* TestClock.adjust("2 minutes");
      expect(forwardSpawns).toBe(1);

      // A hub that keeps missing probes is still replaced.
      hubAnswers = false;
      // Recovery reset the miss count, so two new misses do not reconnect yet.
      yield* TestClock.adjust("30 seconds");
      expect(forwardSpawns).toBe(1);
      yield* TestClock.adjust("30 seconds");
      expect(forwardSpawns).toBe(2);
      yield* host.stop;
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer, TestClock.layer()),
      ),
    ),
);

it.effect.each([
  {
    name: "a Windows PowerShell login shell",
    exitCode: 1,
    stderr: "sh : The term 'sh' is not recognized as the name of a cmdlet\r\n",
    shellEcho: "%OS%\r\nWindows_NT\r\n",
    nodePlatform: null,
    windows: true,
  },
  {
    name: "a Windows cmd login shell",
    exitCode: 1,
    stderr: "'sh' is not recognized as an internal or external command,\r\n",
    shellEcho: "Windows_NT $env:OS\r\n",
    nodePlatform: null,
    windows: true,
  },
  {
    name: "a Windows cmd login shell returning 9009",
    exitCode: 9009,
    stderr: "'sh' is not recognized as an internal or external command,\r\n",
    shellEcho: "Windows_NT $env:OS\r\n",
    nodePlatform: null,
    windows: true,
  },
  {
    name: "a Windows Git Bash login shell without a spawnable npm",
    exitCode: 1,
    stderr: "npm is missing from the non-interactive SSH PATH\n",
    shellEcho: "%OS% :OS\n",
    nodePlatform: "win32",
    windows: true,
  },
  {
    name: "a Linux host without npm",
    exitCode: 1,
    stderr: "npm is missing from the non-interactive SSH PATH\n",
    shellEcho: "%OS% :OS\n",
    nodePlatform: "linux",
    windows: false,
  },
  {
    name: "a POSIX host without Node",
    exitCode: 1,
    stderr: "Node is missing from the non-interactive SSH PATH\n",
    shellEcho: "%OS% :OS\n",
    nodePlatform: null,
    windows: false,
  },
  {
    name: "an unrecognized SSH failure",
    exitCode: 255,
    stderr: "Connection refused\n",
    shellEcho: "Windows_NT\n",
    nodePlatform: "win32",
    windows: false,
  },
  {
    name: "a ProxyCommand permission error",
    exitCode: 255,
    stderr: "bash: /usr/local/bin/proxy: Permission denied\n",
    shellEcho: "",
    nodePlatform: null,
    windows: false,
  },
  {
    name: "an untrusted host key",
    exitCode: 255,
    stderr: "Host key verification failed.\r\n",
    shellEcho: "Windows_NT\n",
    nodePlatform: "win32",
    windows: false,
    connect: { reason: "host_key_unknown", detail: "Host key verification failed." },
  },
  {
    name: "a changed host key",
    exitCode: 255,
    stderr:
      "@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\n@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\n@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\nIT IS POSSIBLE THAT SOMEONE IS DOING SOMETHING NASTY!\nHost key verification failed.\n",
    shellEcho: "",
    nodePlatform: null,
    windows: false,
    connect: {
      reason: "host_key_changed",
      detail: "@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @",
    },
  },
  {
    name: "a rejected login",
    exitCode: 255,
    stderr: "me@test.example: Permission denied (publickey).\n",
    shellEcho: "",
    nodePlatform: null,
    windows: false,
    connect: { reason: "auth", detail: "me@test.example: Permission denied (publickey)." },
  },
  {
    name: "an unresolvable host name",
    exitCode: 255,
    stderr: "ssh: Could not resolve hostname test.example: Name or service not known\n",
    shellEcho: "",
    nodePlatform: null,
    windows: false,
    connect: {
      reason: "resolve",
      detail: "ssh: Could not resolve hostname test.example: Name or service not known",
    },
  },
  {
    name: "a refused connection",
    exitCode: 255,
    stderr: "ssh: connect to host test.example port 22: Connection refused\n",
    shellEcho: "",
    nodePlatform: null,
    windows: false,
    connect: {
      reason: "connect",
      detail: "ssh: connect to host test.example port 22: Connection refused",
    },
  },
])(
  "probe failure on $name keeps the SSH cause",
  ({ exitCode, stderr, shellEcho, nodePlatform, windows, connect }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      yield* writeEnvironmentId(home);
      const shellChecks: string[] = [];
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          if (command._tag !== "StandardCommand") return yield* Effect.die("Unexpected command");
          const remote = command.args.slice(command.args.indexOf("test.example") + 1).join(" ");
          const shellCheck = remote === "echo %OS% $env:OS";
          const platformCheck = remote === "node -p process.platform";
          if (shellCheck || platformCheck) shellChecks.push(remote);
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(123),
            stdout: Stream.make(
              new TextEncoder().encode(
                shellCheck ? shellEcho : platformCheck ? `${nodePlatform ?? ""}\n` : "",
              ),
            ),
            stderr: Stream.make(
              new TextEncoder().encode(shellCheck || platformCheck ? "" : stderr),
            ),
            all: Stream.empty,
            exitCode: Effect.succeed(
              ChildProcessSpawner.ExitCode(
                shellCheck ? 0 : platformCheck ? (nodePlatform === null ? 1 : 0) : exitCode,
              ),
            ),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            stdin: Sink.drain,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
            unref: Effect.succeed(Effect.void),
          });
        }),
      );
      const failure = yield* SshDeviceHost.probe({
        kind: "ssh",
        id: "test",
        label: "Test",
        target: "test.example",
      }).pipe(
        Effect.provide(ServerConfig.layerTest(home, home)),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.flip,
      );
      expect(failure).toMatchObject({ _tag: "DeviceHostError", step: "probe" });
      const sshFailure = { _tag: "SshCommandError", exitCode, stderr };
      expect(failure.cause).toMatchObject(
        windows
          ? { _tag: "SshWindowsHostError", cause: sshFailure }
          : connect
            ? { _tag: "SshConnectError", ...connect, target: "test.example", cause: sshFailure }
            : sshFailure,
      );
      // A transport failure has no remote shell to ask.
      if (exitCode === 255) expect(shellChecks).toEqual([]);
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer)),
    ),
);
