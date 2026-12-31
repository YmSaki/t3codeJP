import * as Context from "effect/Context";
import * as Aead from "effect/crypto/Aead";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import { routineSpan } from "@t3tools/shared/observability";
import {
  checkpointDatabase,
  isMigrationRecorded,
  SECRET_STORE_FORMAT_MIGRATION_ID,
} from "../persistence/Migrations.ts";
import { isReplayMarkerName, REPLAY_MARKER_PREFIXES } from "./replayMarkerNames.ts";
import { SecretStoreKeyUnavailableError, SecretStorePlatform } from "./SecretStorePlatform.ts";

export { SecretStoreKeyUnavailableError } from "./SecretStorePlatform.ts";

const secretStoreErrorContext = {
  resource: Schema.String,
  cause: Schema.Defect(),
};

export class SecretStoreSecureError extends Schema.TaggedError<SecretStoreSecureError>()(
  "SecretStoreSecureError",
  {
    ...secretStoreErrorContext,
  },
) {
  override get message(): string {
    return `Failed to secure ${this.resource}.`;
  }
}

export class SecretStoreNameError extends Schema.TaggedError<SecretStoreNameError>()(
  "SecretStoreNameError",
  {
    resource: Schema.String,
  },
) {
  override get message(): string {
    return `Refused ${this.resource}: a secret name cannot contain a path separator.`;
  }
}

export class SecretStoreReadError extends Schema.TaggedError<SecretStoreReadError>()(
  "SecretStoreReadError",
  {
    ...secretStoreErrorContext,
  },
) {
  override get message(): string {
    return `Failed to read ${this.resource}.`;
  }
}

export class SecretStoreTemporaryPathError extends Schema.TaggedError<SecretStoreTemporaryPathError>()(
  "SecretStoreTemporaryPathError",
  {
    ...secretStoreErrorContext,
  },
) {
  override get message(): string {
    return `Failed to create temporary path for ${this.resource}.`;
  }
}

export class SecretStorePersistError extends Schema.TaggedError<SecretStorePersistError>()(
  "SecretStorePersistError",
  {
    ...secretStoreErrorContext,
  },
) {
  override get message(): string {
    return `Failed to persist ${this.resource}.`;
  }
}

export class SecretStoreRandomGenerationError extends Schema.TaggedError<SecretStoreRandomGenerationError>()(
  "SecretStoreRandomGenerationError",
  {
    ...secretStoreErrorContext,
  },
) {
  override get message(): string {
    return `Failed to generate random bytes for ${this.resource}.`;
  }
}

export class SecretStoreConcurrentReadError extends Schema.TaggedError<SecretStoreConcurrentReadError>()(
  "SecretStoreConcurrentReadError",
  {
    resource: Schema.String,
  },
) {
  override get message(): string {
    return `Failed to read ${this.resource} after concurrent creation.`;
  }
}

export class SecretStoreRemoveError extends Schema.TaggedError<SecretStoreRemoveError>()(
  "SecretStoreRemoveError",
  {
    ...secretStoreErrorContext,
  },
) {
  override get message(): string {
    return `Failed to remove ${this.resource}.`;
  }
}

export class SecretStoreDecodeError extends Schema.TaggedError<SecretStoreDecodeError>()(
  "SecretStoreDecodeError",
  {
    ...secretStoreErrorContext,
  },
) {
  override get message(): string {
    return `Failed to decode ${this.resource}.`;
  }
}

export class SecretStoreEncodeError extends Schema.TaggedError<SecretStoreEncodeError>()(
  "SecretStoreEncodeError",
  {
    ...secretStoreErrorContext,
  },
) {
  override get message(): string {
    return `Failed to encode ${this.resource}.`;
  }
}

export class SecretStoreDecryptError extends Schema.TaggedError<SecretStoreDecryptError>()(
  "SecretStoreDecryptError",
  {
    ...secretStoreErrorContext,
  },
) {
  override get message(): string {
    return `Failed to decrypt ${this.resource}. It was altered, or written with a different master key.`;
  }
}

export class SecretStoreMigrationError extends Schema.TaggedError<SecretStoreMigrationError>()(
  "SecretStoreMigrationError",
  {
    resource: Schema.String,
  },
) {
  override get message(): string {
    return `Stopped migrating ${this.resource}: its plaintext .bin and encrypted .enc files disagree, so both were kept. Remove the one that is out of date.`;
  }
}

export class SecretStoreKeyMissingError extends Schema.TaggedError<SecretStoreKeyMissingError>()(
  "SecretStoreKeyMissingError",
  {
    resource: Schema.String,
  },
) {
  override get message(): string {
    return `The ${this.resource} is gone: the OS key store has no entry for it, or secrets/master-key.json, which names it, is missing. Encrypted secrets depend on it, so a new key was not created.`;
  }
}

export class SecretStoreFormatPendingError extends Schema.TaggedError<SecretStoreFormatPendingError>()(
  "SecretStoreFormatPendingError",
  {},
) {
  override get message(): string {
    return "The database has not recorded the encrypted secret format yet, so secrets were left as they are. Start the T3 Code server once to upgrade the database, then retry.";
  }
}

export class SecretStoreFormatUnsyncedError extends Schema.TaggedError<SecretStoreFormatUnsyncedError>()(
  "SecretStoreFormatUnsyncedError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "The database could not confirm that the encrypted secret format is saved to disk, so plaintext secrets were left as they are. Close other T3 Code processes using this data directory, then retry.";
  }
}

export class SecretStoreReadOnlyError extends Schema.TaggedError<SecretStoreReadOnlyError>()(
  "SecretStoreReadOnlyError",
  { resource: Schema.String },
) {
  override get message(): string {
    return `Refused to change ${this.resource}: this command opens the secret store read-only.`;
  }
}

export const SecretStoreError = Schema.Union([
  SecretStoreSecureError,
  SecretStoreNameError,
  SecretStoreReadError,
  SecretStoreTemporaryPathError,
  SecretStorePersistError,
  SecretStoreRandomGenerationError,
  SecretStoreConcurrentReadError,
  SecretStoreRemoveError,
  SecretStoreDecodeError,
  SecretStoreEncodeError,
  SecretStoreDecryptError,
  SecretStoreMigrationError,
  SecretStoreKeyMissingError,
  SecretStoreKeyUnavailableError,
  SecretStoreFormatPendingError,
  SecretStoreFormatUnsyncedError,
  SecretStoreReadOnlyError,
]);
export type SecretStoreError = typeof SecretStoreError.Type;
export const isSecretStoreError = Schema.is(SecretStoreError);

const isPlatformError = (value: unknown): value is PlatformError.PlatformError =>
  Predicate.isTagged(value, "PlatformError");

export const isSecretAlreadyExistsError = (error: SecretStoreError): boolean =>
  "cause" in error && isPlatformError(error.cause) && error.cause.reason._tag === "AlreadyExists";

export class ServerSecretStore extends Context.Service<
  ServerSecretStore,
  {
    readonly directory?: string;
    readonly get: (name: string) => Effect.Effect<Option.Option<Uint8Array>, SecretStoreError>;
    readonly set: (name: string, value: Uint8Array) => Effect.Effect<void, SecretStoreError>;
    readonly create: (name: string, value: Uint8Array) => Effect.Effect<void, SecretStoreError>;
    readonly getOrCreateRandom: (
      name: string,
      bytes: number,
    ) => Effect.Effect<Uint8Array, SecretStoreError>;
    readonly remove: (name: string) => Effect.Effect<void, SecretStoreError>;
  }
>()("t3/auth/ServerSecretStore") {}

const FORMAT_VERSION = 1;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = 1 + NONCE_BYTES;
const MASTER_KEY_BYTES = 32;
const MASTER_KEY_FILE = "master-key.json";

const MasterKeyMetadata = Schema.fromJsonString(
  Schema.Struct({ version: Schema.Literal(FORMAT_VERSION), keyId: Schema.String }),
);
const decodeMasterKeyMetadata = Schema.decodeUnknownEffect(MasterKeyMetadata);
const encodeMasterKeyMetadata = Schema.encodeEffect(MasterKeyMetadata);

// The name and format version are authenticated, so a file copied to another name or read as
// another format fails to decrypt.
const additionalData = (name: string) =>
  new TextEncoder().encode(`t3-secret-store\0${FORMAT_VERSION}\0${name}`);

const bytesEqual = (left: Uint8Array, right: Uint8Array) =>
  left.byteLength === right.byteLength && left.every((byte, index) => byte === right[index]);

/**
 * Secrets are AES-256-GCM files, `<name>.enc` = version ‖ nonce ‖ ciphertext ‖ tag, under a
 * master key that lives in the OS key store. `master-key.json` names that key. Plaintext
 * `<name>.bin` files from older builds migrate when the store opens. Replay markers stay plaintext.
 * A read-only store never writes, so it reads an unmigrated `.bin` as it is.
 */
const makeStore = Effect.fn("ServerSecretStore.open")(function* (
  readOnly: boolean,
  confirmFormatSynced: Effect.Effect<void, SecretStoreError>,
) {
  // Checked before the first encrypted write or plaintext removal. Only success is remembered,
  // so the next write retries a failed confirmation.
  let formatSynced = false;
  const confirmFormat = Effect.suspend(() =>
    formatSynced
      ? Effect.void
      : confirmFormatSynced.pipe(Effect.tap(() => Effect.sync(() => (formatSynced = true)))),
  );
  const crypto = yield* SecureRandom.SecureRandom;
  const aead = yield* Aead.Aead;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const platform = yield* SecretStorePlatform;
  const directory = serverConfig.secretsDir;

  if (!readOnly) {
    yield* fileSystem.makeDirectory(directory, { recursive: true });
    yield* fileSystem.chmod(directory, 0o700).pipe(
      Effect.mapError(
        (cause) =>
          new SecretStoreSecureError({
            resource: `secrets directory ${directory}`,
            cause,
          }),
      ),
    );
    // Markers are not secret, and DPoP writes one per request, so their files are not visited.
    yield* platform
      .restrictDirectory(directory, REPLAY_MARKER_PREFIXES)
      .pipe(
        Effect.mapError(
          (cause) =>
            new SecretStoreSecureError({ resource: `secrets directory ${directory}`, cause }),
        ),
      );
  }

  // Some names carry text from outside the server; one with a separator would leave the directory.
  const resolveSecretPath = (
    name: string,
    extension: "enc" | "bin",
  ): Effect.Effect<string, SecretStoreNameError> =>
    /[/\\\0]/.test(name)
      ? Effect.fail(new SecretStoreNameError({ resource: `secret ${JSON.stringify(name)}` }))
      : Effect.succeed(path.join(directory, `${name}.${extension}`));
  const emptySecretRepair = yield* Semaphore.make(1);
  const isMissingOrNonEmpty = (secret: Option.Option<Uint8Array>) =>
    Option.isNone(secret) || secret.value.byteLength > 0;

  const readOptional = (resource: string, filePath: string) =>
    fileSystem.readFile(filePath).pipe(
      Effect.map((bytes) => Option.some(Uint8Array.from(bytes))),
      Effect.catch((cause) =>
        cause.reason._tag === "NotFound"
          ? Effect.succeedNone
          : Effect.fail(new SecretStoreReadError({ resource, cause })),
      ),
      Effect.withSpan("ServerSecretStore.get", { attributes: routineSpan }),
    );

  const removeIfPresent = (resource: string, filePath: string) =>
    fileSystem
      .remove(filePath)
      .pipe(
        Effect.catch((cause) =>
          cause.reason._tag === "NotFound"
            ? Effect.void
            : Effect.fail(new SecretStoreRemoveError({ resource, cause })),
        ),
      );

  // A published name can vanish in a crash until its directory is synced; a plaintext file is
  // removed only after the encrypted copy and master-key.json beside it are synced.
  const syncDirectory = platform
    .syncDirectory(directory)
    .pipe(
      Effect.mapError(
        (cause) =>
          new SecretStorePersistError({ resource: `secrets directory ${directory}`, cause }),
      ),
    );

  const randomBytes = (resource: string, bytes: number) =>
    crypto
      .randomBytes(bytes)
      .pipe(Effect.mapError((cause) => new SecretStoreRandomGenerationError({ resource, cause })));

  const setAt = (name: string, secretPath: string, value: Uint8Array) =>
    crypto.uuidV4().pipe(
      Effect.mapError(
        (cause) =>
          new SecretStoreTemporaryPathError({
            resource: `secret ${name}`,
            cause,
          }),
      ),
      Effect.flatMap((uuid) => {
        const tempPath = `${secretPath}.${uuid}.tmp`;
        return Effect.gen(function* () {
          // Synced before the rename, so a crash cannot publish an empty file.
          yield* Effect.scoped(
            Effect.gen(function* () {
              const file = yield* fileSystem.open(tempPath, { flag: "w", mode: 0o600 });
              yield* file.writeAll(value);
              yield* file.sync;
            }),
          );
          yield* fileSystem.chmod(tempPath, 0o600);
          yield* fileSystem.rename(tempPath, secretPath);
          yield* fileSystem.chmod(secretPath, 0o600);
        }).pipe(
          Effect.ensuring(fileSystem.remove(tempPath, { force: true }).pipe(Effect.ignore)),
          Effect.mapError(
            (cause) =>
              new SecretStorePersistError({
                resource: `secret ${name}`,
                cause,
              }),
          ),
        );
      }),
    );

  // `link` publishes the fully written temp file under the final name, or fails with
  // AlreadyExists, so a concurrent reader never observes a partially written secret.
  const createAt = (resource: string, secretPath: string, value: Uint8Array) =>
    crypto.uuidV4().pipe(
      Effect.mapError((cause) => new SecretStoreTemporaryPathError({ resource, cause })),
      Effect.flatMap((uuid) => {
        const tempPath = `${secretPath}.${uuid}.tmp`;
        return Effect.gen(function* () {
          yield* Effect.scoped(
            Effect.gen(function* () {
              const file = yield* fileSystem.open(tempPath, { flag: "wx", mode: 0o600 });
              yield* file.writeAll(value);
              yield* file.sync;
            }),
          );
          yield* fileSystem.chmod(tempPath, 0o600);
          yield* fileSystem.link(tempPath, secretPath);
        }).pipe(
          Effect.ensuring(fileSystem.remove(tempPath).pipe(Effect.ignore)),
          Effect.mapError((cause) => new SecretStorePersistError({ resource, cause })),
        );
      }),
    );

  // Only a loaded key is kept: a locked key store may unlock before the next attempt.
  let masterKey: Aead.Key<Aead.AesGcm> | undefined;
  const masterKeyLoad = yield* Semaphore.make(1);
  const masterKeyResource = `master key for ${directory}`;
  const masterKeyPath = path.join(directory, MASTER_KEY_FILE);

  const readMasterKeyMetadata = Effect.gen(function* () {
    const bytes = yield* readOptional(masterKeyResource, masterKeyPath);
    if (Option.isNone(bytes)) return Option.none<typeof MasterKeyMetadata.Type>();
    return yield* decodeMasterKeyMetadata(new TextDecoder().decode(bytes.value)).pipe(
      Effect.asSome,
      Effect.mapError(
        (cause) => new SecretStoreDecodeError({ resource: masterKeyResource, cause }),
      ),
    );
  });

  const importMasterKey = (bytes: Uint8Array) =>
    Aead.key(Aead.aes256Gcm, bytes).pipe(
      Effect.mapError(
        (cause) => new SecretStoreDecodeError({ resource: masterKeyResource, cause }),
      ),
    );

  const loadMasterKey = Effect.fnUntraced(function* (keyId: string) {
    const bytes = yield* platform.readKey(keyId);
    if (Option.isNone(bytes)) {
      return yield* new SecretStoreKeyMissingError({ resource: masterKeyResource });
    }
    return yield* importMasterKey(bytes.value);
  });

  const hasEncryptedSecrets = fileSystem.readDirectory(directory).pipe(
    Effect.map((names) => names.some((name) => name.endsWith(".enc"))),
    Effect.mapError((cause) => new SecretStoreReadError({ resource: masterKeyResource, cause })),
  );

  // The key store overwrites an entry without asking, so each candidate key gets its own entry and
  // the exclusively created metadata file decides which one this home uses.
  const initializeMasterKey = Effect.gen(function* () {
    const existing = yield* readMasterKeyMetadata;
    if (Option.isSome(existing)) return yield* loadMasterKey(existing.value.keyId);
    if (readOnly || (yield* hasEncryptedSecrets)) {
      // Metadata is published before any secret is encrypted, so re-read it once.
      const published = yield* readMasterKeyMetadata;
      if (Option.isSome(published)) return yield* loadMasterKey(published.value.keyId);
      return yield* new SecretStoreKeyMissingError({ resource: masterKeyResource });
    }
    const keyId = Hex.encode(yield* randomBytes(masterKeyResource, 16));
    const candidate = yield* randomBytes(masterKeyResource, MASTER_KEY_BYTES);
    const discardCandidate = platform
      .deleteKey(keyId)
      .pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Failed to delete an unused secret store master key", { cause }),
        ),
      );
    yield* platform.writeKey(keyId, candidate);
    // A store can accept a write it does not keep. Only a key that reads back is used.
    const stored = yield* platform.readKey(keyId).pipe(Effect.tapError(() => discardCandidate));
    if (Option.isNone(stored) || !bytesEqual(stored.value, candidate)) {
      yield* discardCandidate;
      return yield* new SecretStoreKeyUnavailableError({
        cause: "The OS key store did not return the master key it was given.",
      });
    }
    const keyBytes = stored.value;
    const metadata = yield* encodeMasterKeyMetadata({ version: FORMAT_VERSION, keyId }).pipe(
      Effect.mapError(
        (cause) => new SecretStoreEncodeError({ resource: masterKeyResource, cause }),
      ),
    );
    const published = yield* createAt(
      masterKeyResource,
      masterKeyPath,
      new TextEncoder().encode(metadata),
    ).pipe(
      Effect.as(true),
      Effect.catchIf(isSecretAlreadyExistsError, () => Effect.succeed(false)),
      Effect.tapError(() => discardCandidate),
    );
    if (published) {
      yield* syncDirectory;
      return yield* importMasterKey(keyBytes);
    }
    yield* discardCandidate;
    const winner = yield* readMasterKeyMetadata;
    if (Option.isNone(winner)) {
      return yield* new SecretStoreKeyMissingError({ resource: masterKeyResource });
    }
    return yield* loadMasterKey(winner.value.keyId);
  });

  const getMasterKey = Effect.suspend(() =>
    masterKey !== undefined
      ? Effect.succeed(masterKey)
      : masterKeyLoad.withPermits(1)(
          Effect.suspend(() =>
            masterKey !== undefined
              ? Effect.succeed(masterKey)
              : initializeMasterKey.pipe(
                  Effect.tap((loaded) =>
                    Effect.sync(() => {
                      masterKey = loaded;
                    }),
                  ),
                ),
          ),
        ),
  );

  const encrypt = Effect.fn("ServerSecretStore.encrypt")(function* (
    name: string,
    plaintext: Uint8Array,
  ) {
    yield* confirmFormat;
    const key = yield* getMasterKey;
    const nonce = yield* randomBytes(`secret ${name}`, NONCE_BYTES);
    const sealed = yield* aead
      .encrypt(key, plaintext, { nonce, aad: additionalData(name) })
      .pipe(
        Effect.mapError(
          (cause) => new SecretStoreEncodeError({ resource: `secret ${name}`, cause }),
        ),
      );
    const envelope = new Uint8Array(HEADER_BYTES + sealed.byteLength);
    envelope[0] = FORMAT_VERSION;
    envelope.set(nonce, 1);
    envelope.set(sealed, HEADER_BYTES);
    return envelope;
  });

  const decrypt = (name: string, envelope: Uint8Array) =>
    envelope.byteLength < HEADER_BYTES + TAG_BYTES || envelope[0] !== FORMAT_VERSION
      ? Effect.fail(
          new SecretStoreDecryptError({
            resource: `secret ${name}`,
            cause: `Unrecognized secret file of ${envelope.byteLength} bytes`,
          }),
        )
      : getMasterKey.pipe(
          Effect.flatMap((key) =>
            aead
              .decrypt(key, envelope.subarray(HEADER_BYTES), {
                nonce: envelope.subarray(1, HEADER_BYTES),
                aad: additionalData(name),
              })
              .pipe(
                Effect.mapError(
                  (cause) => new SecretStoreDecryptError({ resource: `secret ${name}`, cause }),
                ),
              ),
          ),
        );

  // The plaintext file goes only once its encrypted copy reads back equal. A copy that disagrees
  // keeps both files and stops, since either could be the value the user expects.
  const settleLegacy = Effect.fn("ServerSecretStore.migrateLegacy")(function* (
    name: string,
    encryptedPath: string,
    legacyPath: string,
  ) {
    const resource = `secret ${name}`;
    const legacy = yield* readOptional(resource, legacyPath);
    if (Option.isNone(legacy)) return Option.none<Uint8Array>();
    yield* encrypt(name, legacy.value).pipe(
      Effect.flatMap((envelope) => createAt(resource, encryptedPath, envelope)),
      Effect.catchIf(isSecretAlreadyExistsError, () => Effect.void),
    );
    const stored = yield* readOptional(resource, encryptedPath);
    if (Option.isNone(stored)) return yield* new SecretStoreMigrationError({ resource });
    const plaintext = yield* decrypt(name, stored.value);
    if (!bytesEqual(plaintext, legacy.value)) {
      return yield* new SecretStoreMigrationError({ resource });
    }
    yield* syncDirectory;
    yield* removeIfPresent(resource, legacyPath);
    return Option.some(plaintext);
  });

  // Untraced: `get` and the writers already trace each call.
  const getEncrypted = Effect.fnUntraced(function* (name: string) {
    const encryptedPath = yield* resolveSecretPath(name, "enc");
    const legacyPath = yield* resolveSecretPath(name, "bin");
    const stored = yield* readOptional(`secret ${name}`, encryptedPath);
    if (Option.isNone(stored)) {
      return readOnly
        ? yield* readOptional(`secret ${name}`, legacyPath)
        : yield* settleLegacy(name, encryptedPath, legacyPath);
    }
    const plaintext = yield* decrypt(name, stored.value);
    const legacy = yield* readOptional(`secret ${name}`, legacyPath);
    if (Option.isSome(legacy)) {
      if (!bytesEqual(plaintext, legacy.value)) {
        return yield* new SecretStoreMigrationError({ resource: `secret ${name}` });
      }
      if (!readOnly) {
        yield* confirmFormat;
        yield* syncDirectory;
        yield* removeIfPresent(`secret ${name}`, legacyPath);
      }
    }
    return Option.some(plaintext);
  });

  // Writers settle a leftover plaintext file first, so it can never shadow a newer value.
  const settleBeforeWrite = Effect.fnUntraced(function* (name: string) {
    const legacyPath = yield* resolveSecretPath(name, "bin");
    const hasLegacy = yield* fileSystem
      .exists(legacyPath)
      .pipe(
        Effect.mapError((cause) => new SecretStoreReadError({ resource: `secret ${name}`, cause })),
      );
    if (hasLegacy) yield* getEncrypted(name);
  });

  const get: ServerSecretStore["Service"]["get"] = (name) =>
    (isReplayMarkerName(name)
      ? resolveSecretPath(name, "bin").pipe(
          Effect.flatMap((markerPath) => readOptional(`secret ${name}`, markerPath)),
        )
      : getEncrypted(name)
    ).pipe(Effect.withSpan("ServerSecretStore.get"));

  const set: ServerSecretStore["Service"]["set"] = (name, value) =>
    (isReplayMarkerName(name)
      ? resolveSecretPath(name, "bin").pipe(
          Effect.flatMap((markerPath) => setAt(name, markerPath, value)),
        )
      : Effect.gen(function* () {
          const encryptedPath = yield* resolveSecretPath(name, "enc");
          yield* settleBeforeWrite(name);
          yield* setAt(name, encryptedPath, yield* encrypt(name, value));
          yield* syncDirectory;
        })
    ).pipe(Effect.withSpan("ServerSecretStore.set"));

  const create: ServerSecretStore["Service"]["create"] = (name, value) =>
    isReplayMarkerName(name)
      ? resolveSecretPath(name, "bin").pipe(
          Effect.flatMap((markerPath) => createAt(`secret ${name}`, markerPath, value)),
        )
      : Effect.gen(function* () {
          const encryptedPath = yield* resolveSecretPath(name, "enc");
          yield* settleBeforeWrite(name);
          yield* createAt(`secret ${name}`, encryptedPath, yield* encrypt(name, value));
          yield* syncDirectory;
        });

  const getOrCreateRandom: ServerSecretStore["Service"]["getOrCreateRandom"] = (name, bytes) =>
    get(name).pipe(
      // Older builds could persist a 0-byte secret, which is never a usable key. Re-read under
      // the permit, and keep it until an interrupted removal settles, so a caller that saw the
      // empty file cannot remove a key another caller created.
      Effect.filterOrElse(isMissingOrNonEmpty, () =>
        emptySecretRepair.withPermits(1)(
          get(name).pipe(
            Effect.filterOrElse(isMissingOrNonEmpty, () =>
              remove(name).pipe(Effect.as(Option.none<Uint8Array>())),
            ),
            Effect.uninterruptible,
          ),
        ),
      ),
      Effect.flatMap(
        Option.match({
          onSome: Effect.succeed,
          onNone: () =>
            crypto.randomBytes(bytes).pipe(
              Effect.mapError(
                (cause) =>
                  new SecretStoreRandomGenerationError({
                    resource: `secret ${name}`,
                    cause,
                  }),
              ),
              Effect.flatMap((generated) =>
                create(name, generated).pipe(
                  Effect.as(Uint8Array.from(generated)),
                  Effect.catchIf(isSecretStoreError, (error) =>
                    isSecretAlreadyExistsError(error)
                      ? get(name).pipe(
                          Effect.flatMap(
                            Option.match({
                              onSome: Effect.succeed,
                              onNone: () =>
                                Effect.fail(
                                  new SecretStoreConcurrentReadError({
                                    resource: `secret ${name}`,
                                  }),
                                ),
                            }),
                          ),
                        )
                      : Effect.fail(error),
                  ),
                ),
              ),
            ),
        }),
      ),
      Effect.withSpan("ServerSecretStore.getOrCreateRandom"),
    );

  // The plaintext file goes first, so an interrupted removal cannot leave it to migrate back.
  const remove: ServerSecretStore["Service"]["remove"] = Effect.fn("ServerSecretStore.remove")(
    function* (name) {
      yield* removeIfPresent(`secret ${name}`, yield* resolveSecretPath(name, "bin"));
      yield* removeIfPresent(`secret ${name}`, yield* resolveSecretPath(name, "enc"));
    },
  );

  if (readOnly) {
    const refuse = (name: string) =>
      Effect.fail(new SecretStoreReadOnlyError({ resource: `secret ${name}` }));
    return ServerSecretStore.of({
      directory: serverConfig.secretsDir,
      get,
      set: refuse,
      create: refuse,
      // Untraced: `get` already traces the read.
      getOrCreateRandom: Effect.fnUntraced(function* (name) {
        const stored = yield* get(name);
        if (Option.isSome(stored) && stored.value.byteLength > 0) return stored.value;
        return yield* refuse(name);
      }),
      remove: refuse,
    });
  }

  // Plaintext from older builds is encrypted now rather than on its first read, which may never
  // come. A secret that cannot migrate keeps its file and stops the store from opening.
  const legacyNames = (yield* fileSystem.readDirectory(directory)).flatMap((file) =>
    file.endsWith(".bin") && !isReplayMarkerName(file) ? [file.slice(0, -".bin".length)] : [],
  );
  yield* Effect.forEach(legacyNames, getEncrypted, { discard: true });

  return ServerSecretStore.of({
    directory: serverConfig.secretsDir,
    get,
    set,
    create,
    getOrCreateRandom,
    remove,
  });
});

/**
 * Opens the store once the database has recorded the format migration, so an older build that
 * would not read `.enc` files is refused before any encrypted file is written.
 *
 * @public
 */
export const make = Effect.gen(function* () {
  if (!(yield* isMigrationRecorded(SECRET_STORE_FORMAT_MIGRATION_ID))) {
    return yield* new SecretStoreFormatPendingError();
  }
  const sql = yield* SqlClient.SqlClient;
  // Not run here: a startup that writes no encrypted file never waits on another connection.
  const confirmFormatSynced = Effect.gen(function* () {
    const checkpoint = yield* checkpointDatabase().pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.mapError((cause) => new SecretStoreFormatUnsyncedError({ cause })),
    );
    if (!checkpoint.complete) {
      return yield* new SecretStoreFormatUnsyncedError({
        cause: `Another connection kept the database checkpoint from completing (busy ${checkpoint.busy}, ${checkpoint.checkpointed} of ${checkpoint.log} WAL frames checkpointed).`,
      });
    }
  });
  return yield* makeStore(false, confirmFormatSynced);
});

/** For commands that only read and open no database: legacy files are read, never migrated. */
export const makeReadOnly = makeStore(true, Effect.void);

export const layer = Layer.effect(ServerSecretStore, make);

export const layerReadOnly = Layer.effect(ServerSecretStore, makeReadOnly);
