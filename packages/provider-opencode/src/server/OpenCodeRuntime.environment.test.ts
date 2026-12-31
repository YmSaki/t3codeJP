import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";
import * as OpenCodeServerLedger from "./OpenCodeServerLedger.ts";

describe("resolveOpenCodeServerPassword", () => {
  it("does not send an inherited local password to an external server", () => {
    expect(
      OpenCodeRuntime.resolveOpenCodeServerPassword(
        { external: true, environment: { OPENCODE_SERVER_PASSWORD: "local-secret" } },
        { OPENCODE_SERVER_PASSWORD: "inherited-secret" },
      ),
    ).toBeUndefined();
  });
});

it.live("keeps inherited application settings out of an OpenCode command", () =>
  Effect.gen(function* () {
    const runtime = yield* OpenCodeRuntime.OpenCodeRuntime;
    const result = yield* runtime.runOpenCodeCommand({
      binaryPath: process.execPath,
      args: [
        "-e",
        "process.stdout.write(JSON.stringify({ reserved: process.env.T3CODE_TEST_SETTING !== undefined, ordinary: process.env.OPENCODE_TEST_SETTING }))",
      ],
    });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ reserved: false, ordinary: "kept" });
  }).pipe(
    Effect.provide(
      OpenCodeRuntime.layer.pipe(
        Layer.provide(OpenCodeServerLedger.layerTest),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
    Effect.provideService(HostProcess.Environment, {
      ...process.env,
      T3CODE_TEST_SETTING: "parent",
      OPENCODE_TEST_SETTING: "kept",
    }),
  ),
);
describe("startOpenCodeServerProcess", () => {
  it.live("gives a server started without a configured password a generated one", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-opencode-password-" });
      const windows = (yield* HostProcess.Platform) === "win32";
      const binaryPath = path.join(tempDir, windows ? "opencode.cmd" : "opencode");
      const receivedPath = path.join(tempDir, "received");
      yield* fs.writeFileString(
        binaryPath,
        windows
          ? [
              "@echo off",
              '> "%~dp0received" echo %OPENCODE_SERVER_PASSWORD%',
              "echo opencode server listening on http://127.0.0.1:4096",
              "",
            ].join("\r\n")
          : [
              "#!/bin/sh",
              `printf %s "$OPENCODE_SERVER_PASSWORD" > "${receivedPath}"`,
              'echo "opencode server listening on http://127.0.0.1:4096"',
              "",
            ].join("\n"),
      );
      if (!windows) yield* fs.chmod(binaryPath, 0o755);

      const server = yield* OpenCodeRuntime.OpenCodeRuntime.pipe(
        Effect.flatMap((runtime) =>
          runtime.startOpenCodeServerProcess({
            binaryPath,
            directory: tempDir,
            port: 4096,
            environment: { PATH: process.env.PATH, OPENCODE_SERVER_PASSWORD: "" },
            verify: () => Effect.succeed("1.0.0"),
          }),
        ),
        Effect.provide(
          OpenCodeRuntime.layer.pipe(
            Layer.provide(
              Layer.succeed(
                OpenCodeServerLedger.OpenCodeServerLedger,
                OpenCodeServerLedger.OpenCodeServerLedger.of({
                  track: () => Effect.succeed(Effect.void),
                }),
              ),
            ),
          ),
        ),
      );

      expect(server.serverPassword).toMatch(/^[\w-]{43}$/);
      expect((yield* fs.readFileString(receivedPath)).trim()).toBe(server.serverPassword);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});
