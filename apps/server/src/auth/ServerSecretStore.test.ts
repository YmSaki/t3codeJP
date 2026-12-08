import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as PlatformError from "effect/PlatformError";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqlite from "node:sqlite";

import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

import * as ServerConfig from "../config.ts";
import { runMigrations, SECRET_STORE_FORMAT_MIGRATION_ID } from "../persistence/Migrations.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import * as SecretStorePlatform from "./SecretStorePlatform.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";

const layerServerConfig = () =>
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-secret-store-test-" });

const layerServerSecretStore = (
  platform = SecretStorePlatform.layerMemory(new Map<string, Uint8Array>()),
) =>
  ServerSecretStore.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(layerServerConfig(), platform, SqlitePersistence.layerMemory),
    ),
  );

const layerFakeFileSystemSecretStore = (fileSystem: Layer.Layer<FileSystem.FileSystem>) =>
  ServerSecretStore.layer.pipe(
    Layer.provide(layerServerConfig()),
    Layer.provide(SecretStorePlatform.layerMemory(new Map<string, Uint8Array>())),
    Layer.provide(SqlitePersistence.layerMemory),
    Layer.provideMerge(fileSystem),
  );

// The T3 home's own database file, migrated only as far as `throughId`.
const migrateHomeDatabase = (throughId?: number) =>
  Effect.gen(function* () {
    const { dbPath } = yield* ServerConfig.ServerConfig;
    yield* runMigrations({ toMigrationInclusive: throughId }).pipe(
      Effect.provide(NodeSqliteClient.layer({ filename: dbPath })),
    );
  });

const encode = (value: string) => new TextEncoder().encode(value);

const secretFile = (name: string) =>
  Effect.gen(function* () {
    const { secretsDir } = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    return path.join(secretsDir, name);
  });

const unavailablePlatform = (cause: string) => {
  const fail = () => Effect.fail(new SecretStorePlatform.SecretStoreKeyUnavailableError({ cause }));
  return Layer.succeed(
    SecretStorePlatform.SecretStorePlatform,
    SecretStorePlatform.SecretStorePlatform.of({
      readKey: fail,
      writeKey: fail,
      deleteKey: fail,
      restrictDirectory: () => Effect.void,
      syncDirectory: () => Effect.void,
    }),
  );
};

const layerPermissionDeniedFileSystem = Layer.effect(
  FileSystem.FileSystem,
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;

    return {
      ...fileSystem,
      readFile: (path) =>
        Effect.fail(
          PlatformError.systemError({
            _tag: "PermissionDenied",
            module: "FileSystem",
            method: "readFile",
            pathOrDescriptor: path,
            description: "Permission denied while reading secret file.",
          }),
        ),
    } satisfies FileSystem.FileSystem;
  }),
).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const layerPermissionDeniedSecretStore = () =>
  layerFakeFileSystemSecretStore(layerPermissionDeniedFileSystem);

const layerRenameFailureFileSystem = Layer.effect(
  FileSystem.FileSystem,
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;

    return {
      ...fileSystem,
      rename: (from, to) =>
        Effect.fail(
          PlatformError.systemError({
            _tag: "PermissionDenied",
            module: "FileSystem",
            method: "rename",
            pathOrDescriptor: `${String(from)} -> ${String(to)}`,
            description: "Permission denied while persisting secret file.",
          }),
        ),
    } satisfies FileSystem.FileSystem;
  }),
).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const layerRenameFailureSecretStore = () =>
  layerFakeFileSystemSecretStore(layerRenameFailureFileSystem);

const layerConcurrentReadMissFileSystem = Layer.effect(
  FileSystem.FileSystem,
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const readCountRef = yield* Ref.make(0);
    const readBarrier = yield* Deferred.make<void>();

    return {
      ...fileSystem,
      readFile: (path) =>
        /[\\/]session-signing-key\.enc$/.test(String(path))
          ? Ref.updateAndGet(readCountRef, (count) => count + 1).pipe(
              Effect.flatMap((count) => {
                if (count > 2) {
                  return fileSystem.readFile(path);
                }
                return Effect.gen(function* () {
                  if (count === 2) {
                    yield* Deferred.succeed(readBarrier, void 0);
                  }
                  yield* Deferred.await(readBarrier);
                  return yield* PlatformError.systemError({
                    _tag: "NotFound",
                    module: "FileSystem",
                    method: "readFile",
                    pathOrDescriptor: String(path),
                    description: "Secret file does not exist yet.",
                  });
                });
              }),
            )
          : fileSystem.readFile(path),
    } satisfies FileSystem.FileSystem;
  }),
).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const layerConcurrentCreateSecretStore = () =>
  layerFakeFileSystemSecretStore(layerConcurrentReadMissFileSystem);

// Both callers read the empty secret before either repairs it, and the second removal of the
// secret file waits until the first caller has returned its key.
const layerConcurrentEmptyRepairFileSystem = (firstReturned: Deferred.Deferred<void>) =>
  Layer.effect(
    FileSystem.FileSystem,
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const readCountRef = yield* Ref.make(0);
      const removeCountRef = yield* Ref.make(0);
      const readBarrier = yield* Deferred.make<void>();
      const isSecretPath = (path: string) => /[\\/]session-signing-key\.enc$/.test(path);

      return {
        ...fileSystem,
        readFile: (path) =>
          isSecretPath(path)
            ? Ref.updateAndGet(readCountRef, (count) => count + 1).pipe(
                Effect.flatMap((count) =>
                  count > 2
                    ? fileSystem.readFile(path)
                    : Effect.gen(function* () {
                        if (count === 2) {
                          yield* Deferred.succeed(readBarrier, void 0);
                        }
                        yield* Deferred.await(readBarrier);
                        return yield* fileSystem.readFile(path);
                      }),
                ),
              )
            : fileSystem.readFile(path),
        remove: (path, options) =>
          isSecretPath(path)
            ? Ref.updateAndGet(removeCountRef, (count) => count + 1).pipe(
                Effect.flatMap((count) =>
                  count > 1 ? Deferred.await(firstReturned) : Effect.void,
                ),
                Effect.flatMap(() => fileSystem.remove(path, options)),
              )
            : fileSystem.remove(path, options),
      } satisfies FileSystem.FileSystem;
    }),
  ).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

// Every read of the encrypted copy comes back altered, as a failing disk could return it.
const layerAlteredReadBackSecretStore = () =>
  ServerSecretStore.layer.pipe(
    Layer.provideMerge(layerServerConfig()),
    Layer.provide(SecretStorePlatform.layerMemory(new Map<string, Uint8Array>())),
    Layer.provide(SqlitePersistence.layerMemory),
    Layer.provideMerge(
      Layer.effect(
        FileSystem.FileSystem,
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          return {
            ...fileSystem,
            readFile: (path) =>
              fileSystem.readFile(path).pipe(
                Effect.map((bytes) => {
                  if (!/[\\/]cloud-relay-url\.enc$/.test(path)) return bytes;
                  const altered = Uint8Array.from(bytes);
                  altered[altered.length - 1] = altered[altered.length - 1]! ^ 1;
                  return altered;
                }),
              ),
          } satisfies FileSystem.FileSystem;
        }),
      ).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
    ),
  );

const layerConcurrentEmptyRepairSecretStore = (firstReturned: Deferred.Deferred<void>) =>
  layerFakeFileSystemSecretStore(layerConcurrentEmptyRepairFileSystem(firstReturned));

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("ServerSecretStore.layer", (it) => {
  it.effect("reuses an existing secret instead of regenerating it", () =>
    Effect.gen(function* () {
      const secretStore = yield* ServerSecretStore.ServerSecretStore;

      const first = yield* secretStore.getOrCreateRandom("session-signing-key", 32);
      const second = yield* secretStore.getOrCreateRandom("session-signing-key", 32);

      assert.deepEqual(Array.from(second), Array.from(first));
    }).pipe(Effect.provide(layerServerSecretStore())),
  );

  it.effect("refuses a name that would leave the secrets directory", () =>
    Effect.gen(function* () {
      const secretStore = yield* ServerSecretStore.ServerSecretStore;
      const value = new TextEncoder().encode("planted");
      for (const name of ["marker-x/../session-signing-key", "marker-x\\..\\session-signing-key"]) {
        for (const write of [secretStore.create, secretStore.set]) {
          assert.equal((yield* write(name, value).pipe(Effect.flip))._tag, "SecretStoreNameError");
        }
        assert.equal((yield* secretStore.get(name).pipe(Effect.flip))._tag, "SecretStoreNameError");
        assert.equal(
          (yield* secretStore.remove(name).pipe(Effect.flip))._tag,
          "SecretStoreNameError",
        );
      }
      assert.isTrue(Option.isNone(yield* secretStore.get("session-signing-key")));
    }).pipe(Effect.provide(layerServerSecretStore())),
  );

  it.effect("replaces an empty persisted secret with a fresh random one", () =>
    Effect.gen(function* () {
      const secretStore = yield* ServerSecretStore.ServerSecretStore;
      const fileSystem = yield* FileSystem.FileSystem;
      const writeEmpty = {
        encrypted: secretStore.set("session-signing-key", new Uint8Array()),
        legacy: secretFile("session-signing-key.bin").pipe(
          Effect.flatMap((file) => fileSystem.writeFile(file, new Uint8Array())),
        ),
      };
      for (const write of Object.values(writeEmpty)) {
        yield* secretStore.remove("session-signing-key");
        yield* write;

        const secret = yield* secretStore.getOrCreateRandom("session-signing-key", 32);
        const persisted = yield* secretStore.get("session-signing-key");

        assert.equal(secret.byteLength, 32);
        assert.deepEqual(Array.from(Option.getOrThrow(persisted)), Array.from(secret));
      }
    }).pipe(Effect.provide(layerServerSecretStore())),
  );

  it.effect("fails instead of regenerating a secret that does not decrypt", () =>
    Effect.gen(function* () {
      const secretStore = yield* ServerSecretStore.ServerSecretStore;
      const fileSystem = yield* FileSystem.FileSystem;
      const file = yield* secretFile("session-signing-key.enc");
      yield* secretStore.getOrCreateRandom("session-signing-key", 32);
      const stored = yield* fileSystem.readFile(file);
      const tamperedTag = Uint8Array.from(stored);
      tamperedTag[tamperedTag.length - 1] = tamperedTag[tamperedTag.length - 1]! ^ 1;

      for (const corrupt of [tamperedTag, new Uint8Array(), stored.subarray(0, 5)]) {
        yield* fileSystem.writeFile(file, corrupt);

        const error = yield* Effect.flip(secretStore.getOrCreateRandom("session-signing-key", 32));

        assert.equal(error._tag, "SecretStoreDecryptError");
        assert.deepEqual(Array.from(yield* fileSystem.readFile(file)), Array.from(corrupt));
      }
    }).pipe(Effect.provide(layerServerSecretStore())),
  );

  it.effect("stores ciphertext bound to the secret name", () =>
    Effect.gen(function* () {
      const secretStore = yield* ServerSecretStore.ServerSecretStore;
      const fileSystem = yield* FileSystem.FileSystem;
      const plaintext = "cloud-cli-oauth-token-plaintext-value";
      yield* secretStore.set("cloud-cli-oauth-token", encode(plaintext));

      const stored = yield* fileSystem.readFile(yield* secretFile("cloud-cli-oauth-token.enc"));
      assert.notInclude(new TextDecoder("latin1").decode(stored), plaintext);
      assert.isFalse(yield* fileSystem.exists(yield* secretFile("cloud-cli-oauth-token.bin")));
      assert.deepEqual(
        Array.from(Option.getOrThrow(yield* secretStore.get("cloud-cli-oauth-token"))),
        Array.from(encode(plaintext)),
      );

      // Another name's file, or a different format version, must not decrypt.
      yield* fileSystem.writeFile(yield* secretFile("cloud-relay-url.enc"), stored);
      const renamed = yield* Effect.flip(secretStore.get("cloud-relay-url"));
      assert.equal(renamed._tag, "SecretStoreDecryptError");
      const otherVersion = Uint8Array.from(stored);
      otherVersion[0] = otherVersion[0]! + 1;
      yield* fileSystem.writeFile(yield* secretFile("cloud-cli-oauth-token.enc"), otherVersion);
      const versioned = yield* Effect.flip(secretStore.get("cloud-cli-oauth-token"));
      assert.equal(versioned._tag, "SecretStoreDecryptError");
    }).pipe(Effect.provide(layerServerSecretStore())),
  );

  it.effect("migrates a plaintext secret and removes it only after the copy reads back", () =>
    Effect.gen(function* () {
      const secretStore = yield* ServerSecretStore.ServerSecretStore;
      const fileSystem = yield* FileSystem.FileSystem;
      const legacy = yield* secretFile("cloud-relay-url.bin");
      yield* fileSystem.writeFile(legacy, encode("https://relay.example"));

      const [first, second] = yield* Effect.all(
        [secretStore.get("cloud-relay-url"), secretStore.get("cloud-relay-url")],
        { concurrency: "unbounded" },
      );

      for (const value of [first, second]) {
        assert.equal(new TextDecoder().decode(Option.getOrThrow(value)), "https://relay.example");
      }
      assert.isFalse(yield* fileSystem.exists(legacy));
      const stored = yield* fileSystem.readFile(yield* secretFile("cloud-relay-url.enc"));
      assert.notInclude(new TextDecoder("latin1").decode(stored), "relay.example");

      // An interrupted migration left the same value in both files.
      yield* fileSystem.writeFile(legacy, encode("https://relay.example"));
      assert.isTrue(Option.isSome(yield* secretStore.get("cloud-relay-url")));
      assert.isFalse(yield* fileSystem.exists(legacy));

      // A plaintext file that disagrees with the encrypted one stops instead of picking one.
      yield* fileSystem.writeFile(legacy, encode("https://other.example"));
      const conflict = yield* Effect.flip(secretStore.get("cloud-relay-url"));
      assert.equal(conflict._tag, "SecretStoreMigrationError");
      assert.isTrue(yield* fileSystem.exists(legacy));
      assert.isTrue(yield* fileSystem.exists(yield* secretFile("cloud-relay-url.enc")));

      // Removal clears both, and create refuses a name whose plaintext file still exists.
      yield* secretStore.remove("cloud-relay-url");
      assert.isFalse(yield* fileSystem.exists(legacy));
      yield* fileSystem.writeFile(legacy, encode("legacy"));
      const created = yield* Effect.flip(secretStore.create("cloud-relay-url", encode("new")));
      assert.isTrue(ServerSecretStore.isSecretAlreadyExistsError(created));
      assert.equal(
        new TextDecoder().decode(Option.getOrThrow(yield* secretStore.get("cloud-relay-url"))),
        "legacy",
      );
    }).pipe(Effect.provide(layerServerSecretStore())),
  );

  it.effect("keeps replay markers as plaintext files outside encryption", () =>
    Effect.gen(function* () {
      const secretStore = yield* ServerSecretStore.ServerSecretStore;
      const fileSystem = yield* FileSystem.FileSystem;
      for (const name of [
        "dpop-proof-abc",
        "cloud-mint-nonce-abc",
        "cloud-mint-jti-abc",
        "cloud-health-nonce-abc",
        "cloud-health-jti-abc",
      ]) {
        yield* secretStore.create(name, encode("marker"));
        const duplicate = yield* Effect.flip(secretStore.create(name, encode("marker")));

        assert.isTrue(ServerSecretStore.isSecretAlreadyExistsError(duplicate));
        assert.equal(
          new TextDecoder().decode(yield* fileSystem.readFile(yield* secretFile(`${name}.bin`))),
          "marker",
        );
        assert.isFalse(yield* fileSystem.exists(yield* secretFile(`${name}.enc`)));
      }
    }).pipe(Effect.provide(layerServerSecretStore())),
  );

  it.effect("never mints a new master key while encrypted secrets depend on a lost one", () =>
    Effect.gen(function* () {
      const keys = new Map<string, Uint8Array>();
      yield* Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        yield* (yield* ServerSecretStore.ServerSecretStore).set(
          "cloud-linked-user-id",
          encode("user"),
        );
        keys.clear();
        // A restarted server finds the key gone.
        const secretStore = yield* ServerSecretStore.make;

        for (const operation of [
          secretStore.get("cloud-linked-user-id").pipe(Effect.asVoid),
          secretStore.getOrCreateRandom("session-signing-key", 32).pipe(Effect.asVoid),
        ]) {
          assert.equal((yield* Effect.flip(operation))._tag, "SecretStoreKeyMissingError");
        }
        assert.equal(keys.size, 0);

        // Losing the metadata as well must not look like a fresh home.
        yield* fileSystem.remove(yield* secretFile("master-key.json"));
        const error = yield* Effect.flip(secretStore.set("cloud-relay-url", encode("x")));
        assert.equal(error._tag, "SecretStoreKeyMissingError");
        assert.equal(keys.size, 0);
      }).pipe(Effect.provide(layerServerSecretStore(SecretStorePlatform.layerMemory(keys))));
    }),
  );

  it.effect("fails closed without writing plaintext when the OS key store is unavailable", () =>
    Effect.gen(function* () {
      const secretStore = yield* ServerSecretStore.ServerSecretStore;
      const fileSystem = yield* FileSystem.FileSystem;
      const { secretsDir } = yield* ServerConfig.ServerConfig;

      for (const operation of [
        secretStore.set("cloud-relay-url", encode("https://relay.example")),
        secretStore.getOrCreateRandom("session-signing-key", 32).pipe(Effect.asVoid),
      ]) {
        assert.equal((yield* Effect.flip(operation))._tag, "SecretStoreKeyUnavailableError");
      }
      assert.deepEqual(yield* fileSystem.readDirectory(secretsDir), []);

      // A plaintext secret from an older build is not handed out while it cannot be encrypted,
      // and a store that finds one at startup does not open.
      const legacy = yield* secretFile("cloud-relay-url.bin");
      yield* fileSystem.writeFile(legacy, encode("https://relay.example"));
      const read = yield* Effect.flip(secretStore.get("cloud-relay-url"));
      assert.equal(read._tag, "SecretStoreKeyUnavailableError");
      const reopened = yield* Effect.flip(ServerSecretStore.make);
      assert.equal(reopened._tag, "SecretStoreKeyUnavailableError");
      assert.deepEqual(yield* fileSystem.readDirectory(secretsDir), ["cloud-relay-url.bin"]);
    }).pipe(Effect.provide(layerServerSecretStore(unavailablePlatform("locked")))),
  );

  it.effect("does not open while a plaintext secret disagrees with its encrypted copy", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      yield* (yield* ServerSecretStore.ServerSecretStore).set("cloud-relay-url", encode("new"));
      const legacy = yield* secretFile("cloud-relay-url.bin");
      yield* fileSystem.writeFile(legacy, encode("old"));

      const error = yield* Effect.flip(ServerSecretStore.make);

      assert.equal(error._tag, "SecretStoreMigrationError");
      assert.isTrue(yield* fileSystem.exists(legacy));
      assert.isTrue(yield* fileSystem.exists(yield* secretFile("cloud-relay-url.enc")));
    }).pipe(Effect.provide(layerServerSecretStore())),
  );

  it.effect("uses a new master key only once the OS key store returns it", () =>
    Effect.gen(function* () {
      const keys = new Map<string, Uint8Array>();
      // The write reports success, but the store keeps nothing, as a volatile backend would after
      // a restart.
      const forgetful = Layer.succeed(
        SecretStorePlatform.SecretStorePlatform,
        SecretStorePlatform.SecretStorePlatform.of({
          ...SecretStorePlatform.makeMemory(keys),
          writeKey: () => Effect.void,
        }),
      );
      yield* Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const { secretsDir } = yield* ServerConfig.ServerConfig;
        yield* fileSystem.makeDirectory(secretsDir, { recursive: true });
        yield* fileSystem.writeFile(yield* secretFile("cloud-relay-url.bin"), encode("relay"));

        for (let attempt = 0; attempt < 2; attempt++) {
          const error = yield* Effect.flip(ServerSecretStore.make);
          assert.equal(error._tag, "SecretStoreKeyUnavailableError");
          assert.deepEqual(yield* fileSystem.readDirectory(secretsDir), ["cloud-relay-url.bin"]);
        }
      }).pipe(
        Effect.provide(
          Layer.mergeAll(layerServerConfig(), forgetful, SqlitePersistence.layerMemory),
        ),
      );
    }),
  );

  it.effect("keeps a plaintext secret until its encrypted copy is synced to disk", () =>
    Effect.gen(function* () {
      // master-key.json syncs; then the directory stops syncing, as on a failing disk.
      let syncs = 0;
      let healthy = false;
      const failingSync = Layer.succeed(
        SecretStorePlatform.SecretStorePlatform,
        SecretStorePlatform.SecretStorePlatform.of({
          ...SecretStorePlatform.makeMemory(new Map<string, Uint8Array>()),
          syncDirectory: (directory) =>
            Effect.suspend(() =>
              healthy || syncs++ === 0
                ? Effect.void
                : Effect.fail(
                    new SecretStorePlatform.SecretStoreDirectorySyncError({
                      resource: directory,
                      cause: "disk error",
                    }),
                  ),
            ),
        }),
      );
      yield* Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const { secretsDir } = yield* ServerConfig.ServerConfig;
        const legacy = yield* secretFile("cloud-relay-url.bin");
        yield* fileSystem.makeDirectory(secretsDir, { recursive: true });
        yield* fileSystem.writeFile(legacy, encode("relay"));

        const error = yield* Effect.flip(ServerSecretStore.make);
        assert.equal(error._tag, "SecretStorePersistError");
        assert.isTrue(yield* fileSystem.exists(legacy));

        healthy = true;
        const secretStore = yield* ServerSecretStore.make;
        assert.equal(
          new TextDecoder().decode(Option.getOrThrow(yield* secretStore.get("cloud-relay-url"))),
          "relay",
        );
        assert.isFalse(yield* fileSystem.exists(legacy));
      }).pipe(
        Effect.provide(
          Layer.mergeAll(layerServerConfig(), failingSync, SqlitePersistence.layerMemory),
        ),
      );
    }),
  );

  it.effect("leaves plaintext secrets alone until the database records the new format", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const { dbPath, secretsDir } = yield* ServerConfig.ServerConfig;
      const legacy = yield* secretFile("cloud-relay-url.bin");
      yield* fileSystem.makeDirectory(secretsDir, { recursive: true });
      yield* fileSystem.writeFile(legacy, encode("relay"));
      yield* migrateHomeDatabase(SECRET_STORE_FORMAT_MIGRATION_ID - 1);

      // The format migration is not recorded yet.
      const unrecorded = yield* Effect.flip(
        ServerSecretStore.make.pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath }))),
      );
      assert.equal(unrecorded._tag, "SecretStoreFormatPendingError");
      assert.deepEqual(yield* fileSystem.readDirectory(secretsDir), ["cloud-relay-url.bin"]);

      // A running server owns the home, so the CLI cannot migrate its database.
      const owned = yield* Effect.scoped(
        Effect.gen(function* () {
          const { serverRuntimeStatePath } = yield* ServerConfig.ServerConfig;
          yield* ServerOwnership.holdServerOwnershipLock(serverRuntimeStatePath);
          return yield* Effect.flip(
            Effect.void.pipe(
              Effect.provide(
                ServerSecretStore.layer.pipe(Layer.provide(SqlitePersistence.layerCliConfig)),
              ),
            ),
          );
        }),
      );
      assert.instanceOf(owned, SqlitePersistence.ServerOwnsDatabaseError);
      assert.deepEqual(yield* fileSystem.readDirectory(secretsDir), ["cloud-relay-url.bin"]);

      // Once the owner is gone, the retry migrates the database and then the secret.
      const secretStore = yield* ServerSecretStore.ServerSecretStore.pipe(
        Effect.provide(
          ServerSecretStore.layer.pipe(Layer.provide(SqlitePersistence.layerCliConfig)),
        ),
      );
      assert.equal(
        new TextDecoder().decode(Option.getOrThrow(yield* secretStore.get("cloud-relay-url"))),
        "relay",
      );
      assert.isFalse(yield* fileSystem.exists(legacy));
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerServerConfig(),
          SecretStorePlatform.layerMemory(new Map<string, Uint8Array>()),
        ),
      ),
    ),
  );

  it.effect("keeps plaintext secrets until the database has the new format on disk", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const { dbPath, secretsDir } = yield* ServerConfig.ServerConfig;
      yield* fileSystem.makeDirectory(secretsDir, { recursive: true });
      yield* fileSystem.writeFile(yield* secretFile("cloud-relay-url.bin"), encode("relay"));

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations();
        yield* sql`PRAGMA journal_mode = WAL`;
        yield* sql`PRAGMA busy_timeout = 0`;

        // A reader pinned before the last commit keeps a checkpoint from reaching that commit.
        const unsynced = yield* Effect.scoped(
          Effect.gen(function* () {
            const reader = yield* Effect.acquireRelease(
              Effect.sync(() => new NodeSqlite.DatabaseSync(dbPath)),
              (reader) => Effect.sync(() => reader.close()),
            );
            reader.exec("BEGIN");
            reader.prepare("SELECT COUNT(*) FROM effect_sql_migrations").get();
            yield* sql`CREATE TABLE after_reader (value INTEGER)`;
            return yield* Effect.flip(ServerSecretStore.make);
          }),
        );
        assert.equal(unsynced._tag, "SecretStoreFormatUnsyncedError");
        assert.deepEqual(yield* fileSystem.readDirectory(secretsDir), ["cloud-relay-url.bin"]);

        const secretStore = yield* ServerSecretStore.make;
        assert.equal(
          new TextDecoder().decode(Option.getOrThrow(yield* secretStore.get("cloud-relay-url"))),
          "relay",
        );
        assert.isFalse(yield* fileSystem.exists(yield* secretFile("cloud-relay-url.bin")));
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerServerConfig(),
          SecretStorePlatform.layerMemory(new Map<string, Uint8Array>()),
        ),
      ),
    ),
  );

  it.effect("writes no encrypted secret until the database has the new format on disk", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const { dbPath, secretsDir } = yield* ServerConfig.ServerConfig;

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: SECRET_STORE_FORMAT_MIGRATION_ID - 1 });
        yield* sql`PRAGMA journal_mode = WAL`;
        yield* sql`PRAGMA busy_timeout = 0`;

        const secretStore = yield* Effect.scoped(
          Effect.gen(function* () {
            const reader = yield* Effect.acquireRelease(
              Effect.sync(() => new NodeSqlite.DatabaseSync(dbPath)),
              (reader) => Effect.sync(() => reader.close()),
            );
            // The reader still sees the database before the format migration committed.
            reader.exec("BEGIN");
            reader.prepare("SELECT COUNT(*) FROM effect_sql_migrations").get();
            yield* runMigrations();
            const secretStore = yield* ServerSecretStore.make;
            const unsynced = yield* Effect.flip(
              secretStore.getOrCreateRandom("session-signing-key", 32),
            );
            assert.equal(unsynced._tag, "SecretStoreFormatUnsyncedError");
            assert.deepEqual(yield* fileSystem.readDirectory(secretsDir), []);
            return secretStore;
          }),
        );

        yield* secretStore.getOrCreateRandom("session-signing-key", 32);
        assert.isTrue(yield* fileSystem.exists(yield* secretFile("session-signing-key.enc")));
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerServerConfig(),
          SecretStorePlatform.layerMemory(new Map<string, Uint8Array>()),
        ),
      ),
    ),
  );

  it.effect("reads plaintext secrets as they are and refuses changes when read-only", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const { secretsDir } = yield* ServerConfig.ServerConfig;
      const freshStore = yield* ServerSecretStore.makeReadOnly;
      assert.isTrue(Option.isNone(yield* freshStore.get("cloud-relay-url")));
      assert.isFalse(yield* fileSystem.exists(secretsDir));

      yield* fileSystem.makeDirectory(secretsDir, { recursive: true });
      yield* fileSystem.writeFile(yield* secretFile("cloud-relay-url.bin"), encode("relay"));

      const secretStore = yield* ServerSecretStore.makeReadOnly;

      assert.equal(
        new TextDecoder().decode(Option.getOrThrow(yield* secretStore.get("cloud-relay-url"))),
        "relay",
      );
      for (const operation of [
        secretStore.set("cloud-relay-url", encode("x")),
        secretStore.create("cloud-linked-user-id", encode("x")),
        secretStore.remove("cloud-relay-url"),
        secretStore.getOrCreateRandom("session-signing-key", 32).pipe(Effect.asVoid),
      ]) {
        assert.equal((yield* Effect.flip(operation))._tag, "SecretStoreReadOnlyError");
      }
      assert.deepEqual(yield* fileSystem.readDirectory(secretsDir), ["cloud-relay-url.bin"]);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerServerConfig(),
          SecretStorePlatform.layerMemory(new Map<string, Uint8Array>()),
        ),
      ),
    ),
  );

  it.effect("keeps the plaintext file when its encrypted copy does not read back", () =>
    Effect.gen(function* () {
      const secretStore = yield* ServerSecretStore.ServerSecretStore;
      const fileSystem = yield* FileSystem.FileSystem;
      const legacy = yield* secretFile("cloud-relay-url.bin");
      yield* fileSystem.writeFile(legacy, encode("https://relay.example"));

      const error = yield* Effect.flip(secretStore.get("cloud-relay-url"));

      assert.equal(error._tag, "SecretStoreDecryptError");
      assert.isTrue(yield* fileSystem.exists(legacy));
    }).pipe(Effect.provide(layerAlteredReadBackSecretStore())),
  );

  it.effect("encrypts plaintext secrets from older builds when the store starts", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const legacy = yield* secretFile("cloud-linked-user-id.bin");
      const marker = yield* secretFile("dpop-proof-old.bin");
      yield* fileSystem.writeFile(legacy, encode("user"));
      yield* fileSystem.writeFile(marker, encode("marker"));

      yield* ServerSecretStore.make;

      assert.isFalse(yield* fileSystem.exists(legacy));
      assert.isTrue(yield* fileSystem.exists(yield* secretFile("cloud-linked-user-id.enc")));
      assert.isTrue(yield* fileSystem.exists(marker));
    }).pipe(Effect.provide(layerServerSecretStore())),
  );

  it.effect("converges on one master key when stores initialize concurrently", () =>
    Effect.gen(function* () {
      const keys = new Map<string, Uint8Array>();
      const memory = SecretStorePlatform.makeMemory(keys);
      const writes = yield* Ref.make(0);
      const bothMinted = yield* Deferred.make<void>();
      // Neither store publishes its key until both have minted one.
      const racingPlatform = Layer.succeed(
        SecretStorePlatform.SecretStorePlatform,
        SecretStorePlatform.SecretStorePlatform.of({
          ...memory,
          writeKey: (keyId, key) =>
            memory.writeKey(keyId, key).pipe(
              Effect.andThen(Ref.updateAndGet(writes, (count) => count + 1)),
              Effect.tap((count) =>
                count === 2 ? Deferred.succeed(bothMinted, void 0) : Effect.void,
              ),
              Effect.andThen(Deferred.await(bothMinted)),
            ),
        }),
      );
      yield* Effect.gen(function* () {
        const [first, second] = yield* Effect.all(
          [ServerSecretStore.make, ServerSecretStore.make],
          { concurrency: "unbounded" },
        );
        yield* Effect.all(
          [first.set("first-secret", encode("one")), second.set("second-secret", encode("two"))],
          { concurrency: "unbounded" },
        );

        assert.equal(yield* Ref.get(writes), 2);
        assert.equal(keys.size, 1);
        assert.equal(
          new TextDecoder().decode(Option.getOrThrow(yield* first.get("second-secret"))),
          "two",
        );
        assert.equal(
          new TextDecoder().decode(Option.getOrThrow(yield* second.get("first-secret"))),
          "one",
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(layerServerConfig(), racingPlatform, SqlitePersistence.layerMemory),
        ),
      );
    }),
  );

  it.effect("keeps the repaired secret when concurrent callers find it empty", () =>
    Effect.gen(function* () {
      const firstReturned = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const secretStore = yield* ServerSecretStore.ServerSecretStore;
        yield* secretStore.set("session-signing-key", new Uint8Array());
        const getOrCreate = secretStore
          .getOrCreateRandom("session-signing-key", 32)
          .pipe(Effect.tap(() => Deferred.succeed(firstReturned, void 0)));

        const [first, second] = yield* Effect.all([getOrCreate, getOrCreate], {
          concurrency: "unbounded",
        });
        const persisted = Option.getOrThrow(yield* secretStore.get("session-signing-key"));

        assert.deepEqual(Array.from(first), Array.from(persisted));
        assert.deepEqual(Array.from(second), Array.from(persisted));
      }).pipe(Effect.provide(layerConcurrentEmptyRepairSecretStore(firstReturned)));
    }),
  );

  it.effect("returns the persisted secret when concurrent creators race", () =>
    Effect.gen(function* () {
      const secretStore = yield* ServerSecretStore.ServerSecretStore;

      const [first, second] = yield* Effect.all(
        [
          secretStore.getOrCreateRandom("session-signing-key", 32),
          secretStore.getOrCreateRandom("session-signing-key", 32),
        ],
        { concurrency: "unbounded" },
      );
      const persisted = yield* secretStore.get("session-signing-key");
      const persistedBytes = Option.getOrThrow(persisted);

      assert.deepEqual(Array.from(first), Array.from(persistedBytes));
      assert.deepEqual(Array.from(second), Array.from(persistedBytes));
    }).pipe(Effect.provide(layerConcurrentCreateSecretStore())),
  );

  it.effect("propagates read failures other than missing-file errors", () =>
    Effect.gen(function* () {
      const secretStore = yield* ServerSecretStore.ServerSecretStore;

      const error = yield* Effect.flip(secretStore.getOrCreateRandom("session-signing-key", 32));

      assert.instanceOf(error, ServerSecretStore.SecretStoreReadError);
      assert.include(error.message, "Failed to read secret session-signing-key.");
      assert.instanceOf(error.cause, PlatformError.PlatformError);
      assert.equal((error.cause as PlatformError.PlatformError).reason._tag, "PermissionDenied");
    }).pipe(Effect.provide(layerPermissionDeniedSecretStore())),
  );

  it.effect("propagates write failures instead of treating them as success", () =>
    Effect.gen(function* () {
      const secretStore = yield* ServerSecretStore.ServerSecretStore;

      const error = yield* Effect.flip(
        secretStore.set("session-signing-key", Uint8Array.from([1, 2, 3])),
      );

      assert.instanceOf(error, ServerSecretStore.SecretStorePersistError);
      assert.include(error.message, "Failed to persist secret session-signing-key.");
      assert.instanceOf(error.cause, PlatformError.PlatformError);
      assert.equal((error.cause as PlatformError.PlatformError).reason._tag, "PermissionDenied");
    }).pipe(Effect.provide(layerRenameFailureSecretStore())),
  );
});
