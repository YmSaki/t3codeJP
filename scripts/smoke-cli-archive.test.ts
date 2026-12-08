import { assert, it } from "@effect/vitest";

import { serveOptions } from "./smoke-cli-archive.ts";

it("passes the session bus, and nothing else from the host, to the served archive", () => {
  const forwarded = serveOptions("/archive", "/home", "/scratch", {
    DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/bus",
    PATH: "/usr/bin",
    NODE_OPTIONS: "--inspect",
  });
  assert.isFalse(forwarded.extendEnv);
  assert.strictEqual(forwarded.env.DBUS_SESSION_BUS_ADDRESS, "unix:path=/run/bus");
  assert.strictEqual(forwarded.env.PATH, "");
  assert.notProperty(forwarded.env, "NODE_OPTIONS");

  assert.notProperty(
    serveOptions("/archive", "/home", "/scratch", {}).env,
    "DBUS_SESSION_BUS_ADDRESS",
  );
});
