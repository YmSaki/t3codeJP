import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { expect, vi } from "vite-plus/test";

import * as OpenCodeRuntime from "../OpenCodeRuntime.ts";
import { replaceOutdatedService } from "./OpenCode2Service.ts";

const service = vi.hoisted(() => ({ discover: vi.fn() }));
vi.mock("@opencode/client/effect/service", () => ({ Service: service }));

const runtimeWithBinaryVersion = (stdout: string) =>
  ({
    runOpenCodeCommand: () => Effect.succeed({ stdout, stderr: "", code: 0 }),
  }) as unknown as OpenCodeRuntime.OpenCodeRuntime["Service"];

it.live("replaces only this install's 2.x service, keeping its configured env", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fileSystem.makeTempDirectoryScoped();
    const binDirectory = path.join(home, "bin");
    yield* fileSystem.makeDirectory(binDirectory);
    const windows = (yield* HostProcess.Platform) === "win32";
    const executable = path.join(binDirectory, windows ? "opencode.EXE" : "opencode");
    yield* fileSystem.writeFileString(executable, "");
    if (!windows) yield* fileSystem.chmod(executable, 0o755);
    const helper = path.join(home, "launcher.cjs");
    const marker = path.join(home, "launch.json");
    yield* fileSystem.writeFileString(
      helper,
      'require("node:fs").writeFileSync(process.env.OPENCODE_TEST_MARKER, JSON.stringify({ args: process.argv.slice(2), path: process.env.PATH, reserved: process.env.T3CODE_TEST_SETTING !== undefined || process.env.VITE_TEST_SETTING !== undefined, electron: process.env.ELECTRON_RUN_AS_NODE }));',
    );
    const environment = {
      HOME: home,
      PATH: binDirectory,
      OPENCODE_CONFIG_DIR: home,
      ELECTRON_RUN_AS_NODE: "parent",
      T3CODE_TEST_SETTING: "parent",
      OPENCODE_TEST_MARKER: marker,
      SystemRoot: (yield* HostProcess.Environment).SystemRoot,
    };
    yield* fileSystem.writeFileString(
      path.join(home, "service.json"),
      JSON.stringify({
        env: { PATH: "/nowhere", XDG_STATE_HOME: "/elsewhere", VITE_TEST_SETTING: "config" },
      }),
    );
    const file = path.join(home, ".local", "state", "opencode", "service.json");
    const run = (binary: string, serverUrl = "http://127.0.0.1:49374") =>
      replaceOutdatedService({
        binaryPath: "opencode",
        serverUrl,
        environment,
      }).pipe(
        Effect.provideService(HostProcess.Arguments, [process.execPath, helper]),
        Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, runtimeWithBinaryVersion(binary)),
      );
    const outdated = (options: { readonly version?: string }) =>
      Effect.succeed(options.version === undefined ? { url: "http://0.0.0.0:49374" } : undefined);

    service.discover.mockImplementation(outdated);
    yield* run("opencode v1.18.32");
    expect(service.discover).not.toHaveBeenCalled();

    for (const elsewhere of [
      "http://192.168.1.5:49374",
      "http://127.0.0.1:49999",
      "http://[::1]:49374",
      "http://localhost:49374",
    ]) {
      yield* run("opencode v2.2.5", elsewhere);
    }
    expect(service.discover).toHaveBeenCalledWith({ file });
    service.discover.mockReturnValue(Effect.succeed({ url: "http://0.0.0.0" }));
    yield* run("opencode v2.2.5", "https://127.0.0.1");
    expect(yield* fileSystem.exists(marker)).toBe(false);

    service.discover.mockReturnValue(Effect.undefined);
    yield* run("opencode v2.2.5");
    expect(yield* fileSystem.exists(marker)).toBe(false);

    service.discover.mockReturnValue(Effect.succeed({ url: "http://0.0.0.0:49374" }));
    yield* run("opencode v2.2.5");
    expect(yield* fileSystem.exists(marker)).toBe(false);

    service.discover.mockImplementation(outdated);
    yield* run("opencode v2.2.5");
    expect(JSON.parse(yield* fileSystem.readFileString(marker))).toEqual({
      args: [
        "__opencode-service-replace",
        file,
        "http://127.0.0.1:49374",
        "2.2.5",
        executable,
        "serve",
        "--service",
      ],
      path: "/nowhere",
      reserved: false,
      electron: "1",
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
