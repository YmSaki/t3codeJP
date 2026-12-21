import { assert, it } from "@effect/vitest";

import { serveOptions } from "./smoke-cli-archive.ts";

it("isolates the served archive while preserving OS key store access", () => {
  const forwarded = serveOptions(
    "/archive",
    "/home",
    "/scratch",
    {
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/bus",
      PATH: "/usr/bin",
      NODE_OPTIONS: "--inspect",
    },
    "linux",
    "x64",
  );
  assert.isFalse(forwarded.extendEnv);
  assert.strictEqual(forwarded.env.DBUS_SESSION_BUS_ADDRESS, "unix:path=/run/bus");
  assert.strictEqual(forwarded.env.PATH, "");
  assert.notProperty(forwarded.env, "NODE_OPTIONS");

  assert.notProperty(
    serveOptions("/archive", "/home", "/scratch", {}, "linux", "x64").env,
    "DBUS_SESSION_BUS_ADDRESS",
  );

  const windows = serveOptions(
    "/archive",
    "/home",
    "/scratch",
    {
      SystemRoot: "D:\\Windows",
      APPDATA: "D:\\Users\\runner\\AppData\\Roaming",
      PATH: "D:\\node",
    },
    "win32",
    "arm64",
  );
  assert.strictEqual(windows.env.PROCESSOR_ARCHITECTURE, "ARM64");
  assert.strictEqual(windows.env.SystemRoot, "D:\\Windows");
  assert.strictEqual(windows.env.WINDIR, "D:\\Windows");
  assert.strictEqual(windows.env.PATH, "");
  assert.strictEqual(windows.env.TMP, "/scratch");
  assert.strictEqual(windows.env.APPDATA?.replaceAll("\\", "/"), "/home/AppData/Roaming");
});
