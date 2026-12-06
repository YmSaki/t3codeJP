import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { describe, expect, it } from "vite-plus/test";

import * as OpenCodeServerLedger from "./OpenCodeServerLedger.ts";

import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";

describe("resolveOpenCodeServerPassword", () => {
  it("uses the settings password when local settings and environment differ", () => {
    expect(
      OpenCodeRuntime.resolveOpenCodeServerPassword(
        {
          external: false,
          serverPassword: "settings-password",
          environment: { OPENCODE_SERVER_PASSWORD: "environment-password" },
        },
        {},
      ),
    ).toBe("settings-password");
  });

  it("does not send an inherited local password to an external server", () => {
    expect(
      OpenCodeRuntime.resolveOpenCodeServerPassword(
        { external: true, environment: { OPENCODE_SERVER_PASSWORD: "local-secret" } },
        { OPENCODE_SERVER_PASSWORD: "inherited-secret" },
      ),
    ).toBeUndefined();
  });
});

effectIt.live("keeps inherited application settings out of an OpenCode command", () =>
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
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
    Effect.provideService(HostProcess.Environment, {
      ...process.env,
      T3CODE_TEST_SETTING: "parent",
      OPENCODE_TEST_SETTING: "kept",
    }),
  ),
);
