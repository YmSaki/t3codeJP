// oxlint-disable effecttsgo/node-builtin-import -- The OS key store, Windows ACLs and directory sync are reached through Node directly.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { PRODUCT_SLUG } from "@t3tools/shared/productIdentity";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export class SecretStoreKeyUnavailableError extends Schema.TaggedError<SecretStoreKeyUnavailableError>()(
  "SecretStoreKeyUnavailableError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    const reason = this.cause instanceof Error ? this.cause.message : String(this.cause);
    return `The OS key store did not provide the secret store master key: ${reason}`;
  }
}

export class SecretStoreAclError extends Schema.TaggedError<SecretStoreAclError>()(
  "SecretStoreAclError",
  { resource: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Failed to restrict ${this.resource} to the current account.`;
  }
}

export class SecretStoreDirectorySyncError extends Schema.TaggedError<SecretStoreDirectorySyncError>()(
  "SecretStoreDirectorySyncError",
  { resource: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Failed to save the file names in ${this.resource} to disk.`;
  }
}

/** OS facilities the secret store depends on: the master key's home and owner-only access. */
export class SecretStorePlatform extends Context.Service<
  SecretStorePlatform,
  {
    /** None only when the key store answered that no entry exists. */
    readonly readKey: (
      keyId: string,
    ) => Effect.Effect<Option.Option<Uint8Array>, SecretStoreKeyUnavailableError>;
    readonly writeKey: (
      keyId: string,
      key: Uint8Array,
    ) => Effect.Effect<void, SecretStoreKeyUnavailableError>;
    readonly deleteKey: (keyId: string) => Effect.Effect<void, SecretStoreKeyUnavailableError>;
    /** Leaves `directory` and its files readable by the current account only, files whose name
     * starts with an `excludedPrefixes` entry aside. */
    readonly restrictDirectory: (
      directory: string,
      excludedPrefixes: ReadonlyArray<string>,
    ) => Effect.Effect<void, SecretStoreAclError>;
    /** Makes the names created or renamed in `directory` survive a crash. */
    readonly syncDirectory: (
      directory: string,
    ) => Effect.Effect<void, SecretStoreDirectorySyncError>;
  }
>()("t3/auth/SecretStorePlatform") {}

const KEYRING_SERVICE = `${PRODUCT_SLUG}.secret-store`;

type KeyringEntry = Pick<
  import("@napi-rs/keyring").AsyncEntry,
  "getSecret" | "setSecret" | "deleteCredential"
>;

/** Opens a key store entry; throws when the required store is unavailable. */
export type OpenKeyringEntry = (
  service: string,
  account: string,
  options: import("@napi-rs/keyring").EntryOptions,
) => KeyringEntry;

// A single-executable server resolves packages on disk only through `require`.
const requireExternal = NodeModule.createRequire(import.meta.url);

const openNativeKeyringEntry: OpenKeyringEntry = (service, account, options) =>
  new (requireExternal("@napi-rs/keyring") as typeof import("@napi-rs/keyring")).AsyncEntry(
    service,
    account,
    options,
  );

// Without a pin, Linux falls back to the kernel keyring, which forgets the key at reboot or
// logout, whenever no Secret Service answers. Other platforms ignore the option.
const DURABLE_STORE: import("@napi-rs/keyring").EntryOptions = {
  linux: { store: "secret-service" },
};

// Effective rules include inherited ones, so a file passes only if every rule allows this account.
const WINDOWS_RESTRICT_SCRIPT = `
$ErrorActionPreference = 'Stop'
$dir = $env:T3_SECRET_STORE_DIR
$excluded = @($env:T3_SECRET_STORE_EXCLUDED -split "\`n" | Where-Object { $_ })
$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
$sidType = [System.Security.Principal.SecurityIdentifier]
$acl = New-Object System.Security.AccessControl.DirectorySecurity
$acl.SetAccessRuleProtection($true, $false)
$acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow')))
[System.IO.Directory]::SetAccessControl($dir, $acl)
$violations = @()
function Test-OwnerOnly($security) {
  foreach ($rule in $security.GetAccessRules($true, $true, $sidType)) {
    if ($rule.IdentityReference.Value -ne $sid.Value -or $rule.AccessControlType -ne 'Allow') { return $false }
  }
  return $true
}
if (-not (Test-OwnerOnly ([System.IO.Directory]::GetAccessControl($dir)))) { $violations += $dir }
foreach ($file in [System.IO.Directory]::GetFiles($dir)) {
  $name = [System.IO.Path]::GetFileName($file)
  if ($excluded | Where-Object { $name.StartsWith($_) }) { continue }
  try {
    $security = [System.IO.File]::GetAccessControl($file)
    if (-not (Test-OwnerOnly $security)) {
      $security.SetAccessRuleProtection($false, $false)
      foreach ($rule in $security.GetAccessRules($true, $false, $sidType)) { [void]$security.RemoveAccessRuleSpecific($rule) }
      [System.IO.File]::SetAccessControl($file, $security)
      if (-not (Test-OwnerOnly ([System.IO.File]::GetAccessControl($file)))) { $violations += $file }
    }
  } catch [System.IO.FileNotFoundException] {
    # Another process finished writing or removed it; a new file inherits the directory's rule.
  }
}
[Console]::Out.Write((ConvertTo-Json -Compress @{ violations = @($violations) }))
`;

const decodeWindowsRestrictResult = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ violations: Schema.Array(Schema.String) })),
);

const COMMAND_TIMEOUT_MS = 60_000;

const restrictWindowsDirectory = (
  directory: string,
  excludedPrefixes: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv,
) =>
  Effect.tryPromise({
    try: (signal) =>
      new Promise<string>((resolve, reject) => {
        NodeChildProcess.execFile(
          // By full path: a bare name would also search the directory the server was started in.
          `${env.SYSTEMROOT || env.windir || String.raw`C:\Windows`}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`,
          [
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-EncodedCommand",
            Buffer.from(WINDOWS_RESTRICT_SCRIPT, "utf16le").toString("base64"),
          ],
          {
            signal,
            timeout: COMMAND_TIMEOUT_MS,
            windowsHide: true,
            env: {
              ...env,
              T3_SECRET_STORE_DIR: directory,
              T3_SECRET_STORE_EXCLUDED: excludedPrefixes.join("\n"),
            },
          },
          (error, stdout) => (error ? reject(error) : resolve(stdout)),
        );
      }),
    catch: (cause) => new SecretStoreAclError({ resource: directory, cause }),
  }).pipe(
    Effect.flatMap((stdout) =>
      decodeWindowsRestrictResult(stdout).pipe(
        Effect.mapError((cause) => new SecretStoreAclError({ resource: directory, cause })),
      ),
    ),
    Effect.flatMap(({ violations }) =>
      violations.length === 0
        ? Effect.void
        : Effect.fail(
            new SecretStoreAclError({
              resource: directory,
              cause: `Other accounts can still reach ${violations.join(", ")}`,
            }),
          ),
    ),
  );

export const make = (
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  openEntry: OpenKeyringEntry = openNativeKeyringEntry,
) => {
  const keyringCall = <A>(
    keyId: string,
    call: (entry: KeyringEntry, signal: AbortSignal) => Promise<A>,
  ) =>
    Effect.tryPromise({
      // A missing native binding or an unavailable Secret Service throws here.
      try: (signal) => call(openEntry(KEYRING_SERVICE, keyId, DURABLE_STORE), signal),
      catch: (cause) => new SecretStoreKeyUnavailableError({ cause }),
    });

  return SecretStorePlatform.of({
    // The keyring resolves null only for a missing entry; a locked or denied store rejects.
    readKey: Effect.fn("SecretStorePlatform.readKey")(function* (keyId) {
      const secret = yield* keyringCall(keyId, (entry, signal) => entry.getSecret(signal));
      return Option.map(Option.fromNullishOr(secret), (bytes) => Uint8Array.from(bytes));
    }),
    writeKey: Effect.fn("SecretStorePlatform.writeKey")(function* (keyId, key) {
      yield* keyringCall(keyId, (entry, signal) => entry.setSecret(key, signal));
    }),
    deleteKey: Effect.fn("SecretStorePlatform.deleteKey")(function* (keyId) {
      yield* keyringCall(keyId, (entry, signal) => entry.deleteCredential(signal));
    }),
    // Elsewhere the store's 0700 directory mode already limits access to the owner.
    restrictDirectory: Effect.fn("SecretStorePlatform.restrictDirectory")(
      function* (directory, excludedPrefixes) {
        if (platform === "win32") {
          yield* restrictWindowsDirectory(directory, excludedPrefixes, env);
        }
      },
    ),
    // POSIX keeps a new or renamed name only once its directory is synced. Windows cannot open a
    // directory to sync it; NTFS keeps a rename consistent but flushes its log lazily.
    syncDirectory: Effect.fn("SecretStorePlatform.syncDirectory")(function* (directory) {
      if (platform === "win32") return;
      yield* Effect.tryPromise({
        try: async () => {
          const handle = await NodeFSP.open(directory, "r");
          try {
            await handle.sync();
          } finally {
            await handle.close();
          }
        },
        catch: (cause) => new SecretStoreDirectorySyncError({ resource: directory, cause }),
      });
    }),
  });
};

export const layer = Layer.effect(
  SecretStorePlatform,
  Effect.gen(function* () {
    return make(yield* HostProcess.Platform, yield* HostProcess.Environment);
  }),
);

/** An in-memory key store for tests, untraced; `keys` outlives any one store, like the OS key store. */
export const makeMemory = (keys: Map<string, Uint8Array>) =>
  SecretStorePlatform.of({
    readKey: Effect.fnUntraced(function* (keyId) {
      return yield* Effect.sync(() => Option.fromNullishOr(keys.get(keyId)));
    }),
    writeKey: Effect.fnUntraced(function* (keyId, key) {
      yield* Effect.sync(() => keys.set(keyId, Uint8Array.from(key)));
    }),
    deleteKey: Effect.fnUntraced(function* (keyId) {
      yield* Effect.sync(() => keys.delete(keyId));
    }),
    restrictDirectory: Effect.fnUntraced(function* () {
      yield* Effect.void;
    }),
    syncDirectory: Effect.fnUntraced(function* () {
      yield* Effect.void;
    }),
  });

const sharedTestKeys = new Map<string, Uint8Array>();

export const layerMemory = (keys: Map<string, Uint8Array> = sharedTestKeys) =>
  Layer.sync(SecretStorePlatform, () => makeMemory(keys));
