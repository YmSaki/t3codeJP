// oxlint-disable effecttsgo/node-builtin-import -- The test reads ACLs back through the same OS tools.
import * as NodeChildProcess from "node:child_process";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as SecretStorePlatform from "./SecretStorePlatform.ts";

// Every explicit or inherited rule on a path, as "<sid> <Allow|Deny>".
const accessRules = (target: string) =>
  NodeChildProcess.execFileSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "(Get-Acl -LiteralPath $env:T3_TARGET).Access | ForEach-Object { $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value + ' ' + $_.AccessControlType }",
    ],
    { env: { ...process.env, T3_TARGET: target }, encoding: "utf8", windowsHide: true },
  )
    .split(/\r?\n/)
    .filter(Boolean);

it.effect("never falls back to a key store that forgets the key", () =>
  Effect.gen(function* () {
    // As the binding behaves on Linux without a Secret Service: an entry pinned to it throws,
    // and an unpinned one lands in the kernel keyring, which a reboot clears.
    const volatile = new Map<string, Uint8Array>();
    const platform = SecretStorePlatform.make("linux", {}, (_service, account, options) => {
      if (options.linux?.store === "secret-service") throw new Error("No Secret Service");
      return {
        getSecret: async () => {
          const secret = volatile.get(account);
          return secret === undefined ? null : Array.from(secret);
        },
        setSecret: async (secret) => {
          volatile.set(account, secret);
        },
        deleteCredential: async () => volatile.delete(account),
      };
    });

    for (const operation of [
      platform.writeKey("key", new Uint8Array(32)),
      platform.readKey("key").pipe(Effect.asVoid),
    ]) {
      assert.equal((yield* Effect.flip(operation))._tag, "SecretStoreKeyUnavailableError");
    }
    assert.equal(volatile.size, 0);
  }),
);

it.effect("tells a missing key apart from a key store that cannot be read", () =>
  Effect.gen(function* () {
    const platform = SecretStorePlatform.make("darwin", {}, (_service, account) => ({
      getSecret: () =>
        account === "missing" ? Promise.resolve(null) : Promise.reject(new Error("locked")),
      setSecret: () => Promise.resolve(),
      deleteCredential: () => Promise.resolve(false),
    }));

    assert.isTrue(Option.isNone(yield* platform.readKey("missing")));
    const locked = yield* Effect.flip(platform.readKey("locked"));
    assert.equal(locked._tag, "SecretStoreKeyUnavailableError");
  }),
);

it.live.runIf(HostProcess.Platform.defaultValue() !== "win32")(
  "syncs the secrets directory and reports a directory it cannot sync",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-secret-sync-" });
      const platform = SecretStorePlatform.make(HostProcess.Platform.defaultValue(), {});

      yield* platform.syncDirectory(directory);
      const missing = yield* Effect.flip(platform.syncDirectory(path.join(directory, "missing")));
      assert.equal(missing._tag, "SecretStoreDirectorySyncError");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const currentSid = () =>
  NodeChildProcess.execFileSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
    ],
    { encoding: "utf8", windowsHide: true },
  ).trim();

it.live.runIf(HostProcess.Platform.defaultValue() === "win32")(
  "restricts the secrets directory and its files to the current account",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-secret-acl-" });
      const secret = path.join(directory, "cloud-relay-url.enc");
      const marker = path.join(directory, "dpop-proof-abc.bin");
      yield* fileSystem.writeFile(secret, Uint8Array.from([1]));
      yield* fileSystem.writeFile(marker, Uint8Array.from([1]));
      // An explicit rule from before, such as one a user added, must not survive.
      NodeChildProcess.execFileSync("icacls", [secret, "/grant", "*S-1-1-0:(R)"], {
        windowsHide: true,
      });

      yield* SecretStorePlatform.make(
        "win32",
        HostProcess.Environment.defaultValue(),
      ).restrictDirectory(directory, ["dpop-proof-"]);

      const owner = `${currentSid()} Allow`;
      for (const target of [directory, secret]) {
        assert.deepEqual(accessRules(target), [owner]);
      }
      // A file created afterwards inherits the same single rule.
      const later = path.join(directory, "session-signing-key.enc");
      yield* fileSystem.writeFile(later, Uint8Array.from([1]));
      assert.deepEqual(accessRules(later), [owner]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
