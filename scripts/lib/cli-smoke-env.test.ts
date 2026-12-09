import { assert, it } from "@effect/vitest";

import { distributionEnv } from "./cli-smoke-env.ts";

it("passes the session bus, and nothing else from the host, to the distribution smoke", () => {
  const input = {
    platform: "linux",
    arch: "x64",
    home: "/scratch/home",
    t3Home: "/scratch/t3",
    binDir: "/scratch/t3/cli-bin",
    tempDir: "/scratch/tmp",
    systemRoot: "C:\\Windows",
    systemPath: "/usr/bin:/bin",
  };
  const forwarded = distributionEnv(input, {
    DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/bus",
    NODE_OPTIONS: "--inspect",
    T3CODE_PORT: "1",
  });
  assert.strictEqual(forwarded.DBUS_SESSION_BUS_ADDRESS, "unix:path=/run/bus");
  assert.notProperty(forwarded, "NODE_OPTIONS");
  assert.notProperty(forwarded, "T3CODE_PORT");

  assert.notProperty(distributionEnv(input, {}), "DBUS_SESSION_BUS_ADDRESS");
});
