import {
  AuthStandardClientScopes,
  PAIRING_CODE_ALPHABET,
  PAIRING_CODE_LENGTH,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";
import {
  DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS,
  currentDesktopBootstrapToken,
} from "@t3tools/shared/desktopBootstrapToken";

import * as ServerConfig from "../config.ts";
import * as AuthConnectDevices from "../persistence/AuthConnectDevices.ts";
import * as AuthPairingLinks from "../persistence/AuthPairingLinks.ts";
import { MCP_APPROVAL_SUBJECT_PREFIX } from "../persistence/AuthPairingLinks.ts";
import migrate113 from "../persistence/Migrations/113_AuthPairingCredentialDigests.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as PairingGrantStore from "./PairingGrantStore.ts";
import * as SecretStorePlatform from "./SecretStorePlatform.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";

const layerServerConfig = (
  overrides?: Partial<
    Pick<ServerConfig.ServerConfig["Service"], "desktopBootstrapToken" | "desktopBootstrapSecret">
  >,
) =>
  Layer.effect(
    ServerConfig.ServerConfig,
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      return {
        ...config,
        ...overrides,
      } satisfies ServerConfig.ServerConfig["Service"];
    }),
  ).pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-auth-bootstrap-test-" })),
  );

const layerPairingGrantStore = (
  overrides?: Partial<
    Pick<ServerConfig.ServerConfig["Service"], "desktopBootstrapToken" | "desktopBootstrapSecret">
  >,
) =>
  PairingGrantStore.layer.pipe(
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(SecretStorePlatform.layerMemory()),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provide(layerServerConfig(overrides)),
  );

const layerRecordingDigestRestores = (restores: Ref.Ref<ReadonlyArray<string>>) =>
  Layer.effect(PairingGrantStore.PairingGrantStore, PairingGrantStore.make).pipe(
    Layer.provide(
      Layer.effect(
        AuthPairingLinks.AuthPairingLinkRepository,
        Effect.map(AuthPairingLinks.make, (repository) => ({
          ...repository,
          restoreCredentialDigest: (input: AuthPairingLinks.RestoreCredentialDigestInput) =>
            Ref.update(restores, (ids) => [...ids, input.id]).pipe(
              Effect.andThen(repository.restoreCredentialDigest(input)),
            ),
        })),
      ),
    ),
    Layer.provide(AuthConnectDevices.layer),
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(SecretStorePlatform.layerMemory()),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provide(layerServerConfig()),
  );

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("PairingGrantStore.layer", (it) => {
  it.effect("restores a digest only for a Connect denial that predates digests", () =>
    Effect.gen(function* () {
      const restores = yield* Ref.make<ReadonlyArray<string>>([]);
      yield* Effect.gen(function* () {
        const grants = yield* PairingGrantStore.PairingGrantStore;
        const sql = yield* SqlClient.SqlClient;
        const retry = (key: string) =>
          grants
            .findPendingConnect(key)
            .pipe(Effect.map(Option.map((pending) => pending.credential)));

        // Requests stored as digests answer retries without writing.
        const waiting = yield* grants.issueOneTimeToken({
          proofKeyThumbprint: "waiting-key",
          requiresConnectApproval: true,
        });
        const denied = yield* grants.issueOneTimeToken({
          proofKeyThumbprint: "denied-key",
          requiresConnectApproval: true,
        });
        yield* grants.revoke(denied.id);
        for (const [key, issued] of [
          ["waiting-key", waiting],
          ["denied-key", denied],
        ] as const) {
          expect(yield* retry(key)).toEqual(Option.some(issued.credential));
          expect(yield* retry(key)).toEqual(Option.some(issued.credential));
        }
        expect(yield* Ref.get(restores)).toEqual([]);

        const now = yield* DateTime.now;
        yield* sql`
          INSERT INTO auth_pairing_links (
            id, credential, method, scopes, subject, proof_key_thumbprint,
            requires_connect_approval, connect_denied, created_at, expires_at, revoked_at
          ) VALUES (
            'legacy-denied', 'LEGACYDENYED', 'one-time-token', '[]', 'one-time-token',
            'legacy-key', 1, 1, ${DateTime.formatIso(now)},
            ${DateTime.formatIso(DateTime.add(now, { minutes: 10 }))}, ${DateTime.formatIso(now)}
          )
        `;
        yield* migrate113;
        const legacy = yield* retry("legacy-key");
        expect(yield* retry("legacy-key")).toEqual(legacy);
        expect(yield* Ref.get(restores)).toEqual(["legacy-denied"]);
        if (Option.isNone(legacy)) throw new Error("Expected the legacy denial");
        const spent = yield* Effect.flip(
          grants.consume(legacy.value, { proofKeyThumbprint: "legacy-key" }),
        );
        expect(spent._tag).toBe("UnavailableBootstrapCredentialError");
      }).pipe(Effect.provide(layerRecordingDigestRestores(restores)));
    }),
  );

  it.effect("accepts lowercase one-time tokens exactly once", () =>
    Effect.gen(function* () {
      const bootstrapCredentials = yield* PairingGrantStore.PairingGrantStore;
      const issued = yield* bootstrapCredentials.issueOneTimeToken({ label: "Julius iPhone" });
      const first = yield* bootstrapCredentials.consume(issued.credential.toLowerCase());
      const second = yield* Effect.flip(bootstrapCredentials.consume(issued.credential));

      expect(first.method).toBe("one-time-token");
      expect(first.scopes).toEqual(AuthStandardClientScopes);
      expect(first.subject).toBe("one-time-token");
      expect(first.label).toBe("Julius iPhone");
      expect(issued.label).toBe("Julius iPhone");
      expect(second._tag).toBe("UnknownBootstrapCredentialError");
      expect(second.message).toContain("Unknown bootstrap credential");
    }).pipe(
      Effect.provide(layerPairingGrantStore()),
      Effect.provideService(
        SecureRandom.SecureRandom,
        SecureRandom.make((size) => new Uint8Array(size).fill(8)),
      ),
    ),
  );

  it.effect("accepts a one-time token typed in hyphen- or space-separated groups", () =>
    Effect.gen(function* () {
      const bootstrapCredentials = yield* PairingGrantStore.PairingGrantStore;
      const issued = yield* bootstrapCredentials.issueOneTimeToken();
      const formatted = issued.credential.match(/.{1,4}/g)!.join("-");
      const consumed = yield* bootstrapCredentials.consume(formatted.toLowerCase());
      const second = yield* bootstrapCredentials.issueOneTimeToken();
      const spaced = yield* bootstrapCredentials.consume(
        second.credential.match(/.{1,4}/g)!.join(" "),
      );

      expect(consumed.method).toBe("one-time-token");
      expect(spaced.method).toBe("one-time-token");
    }).pipe(Effect.provide(layerPairingGrantStore())),
  );

  it.effect("stores pairing credentials only as keyed digests", () =>
    Effect.gen(function* () {
      const grants = yield* PairingGrantStore.PairingGrantStore;
      const sql = yield* SqlClient.SqlClient;
      const plain = yield* grants.issueOneTimeToken();
      const approval = yield* grants.issueOneTimeToken({ mcpApproval: "auto" });
      const connect = yield* grants.issueOneTimeToken({
        proofKeyThumbprint: "connect-device-key",
        requiresConnectApproval: true,
      });
      const revoked = yield* grants.issueOneTimeToken();
      yield* grants.revoke(revoked.id);
      yield* grants.consume(approval.credential.toLowerCase(), {
        allowedSubject: `${MCP_APPROVAL_SUBJECT_PREFIX}auto`,
      });

      // A waiting device's retries get its code back although only the digest is stored.
      expect(connect.credential).toMatch(
        new RegExp(`^[${PAIRING_CODE_ALPHABET}]{${PAIRING_CODE_LENGTH}}$`),
      );
      const pending = yield* grants.findPendingConnect("connect-device-key");
      expect(Option.map(pending, (link) => link.credential)).toEqual(
        Option.some(connect.credential),
      );

      const rows = yield* sql<{ readonly credential: string }>`
        SELECT credential FROM auth_pairing_links
      `;
      expect(rows).toHaveLength(4);
      const stored = JSON.stringify(rows);
      for (const issued of [plain, approval, connect, revoked]) {
        expect(stored).not.toContain(issued.credential.slice(-PAIRING_CODE_LENGTH));
      }
      for (const { credential } of rows) {
        expect(credential).toMatch(/^hmac:v1:[\w-]{43}$/);
        const presented = yield* Effect.flip(
          grants.consume(credential, { proofKeyThumbprint: "connect-device-key" }),
        );
        expect(presented._tag).toBe("UnknownBootstrapCredentialError");
      }
      expect((yield* grants.consume(plain.credential)).method).toBe("one-time-token");
    }).pipe(Effect.provide(layerPairingGrantStore())),
  );

  it.effect("atomically consumes a one-time token when multiple requests race", () =>
    Effect.gen(function* () {
      const bootstrapCredentials = yield* PairingGrantStore.PairingGrantStore;
      const token = yield* bootstrapCredentials.issueOneTimeToken();
      const results = yield* Effect.all(
        Array.from({ length: 8 }, () =>
          Effect.result(
            bootstrapCredentials.consume(token.credential, {
              requestedScopes: ["orchestration:read"],
            }),
          ),
        ),
        {
          concurrency: "unbounded",
        },
      );

      const successes = results.filter((result) => result._tag === "Success");
      const failures = results.filter((result) => result._tag === "Failure");

      expect(successes).toHaveLength(1);
      expect(failures).toHaveLength(7);
      for (const failure of failures) {
        expect(failure.failure._tag).toBe("UnknownBootstrapCredentialError");
        expect(failure.failure.message).toContain("Unknown bootstrap credential");
      }
    }).pipe(Effect.provide(layerPairingGrantStore())),
  );

  it.effect("requires the bound proof key thumbprint when present", () =>
    Effect.gen(function* () {
      const bootstrapCredentials = yield* PairingGrantStore.PairingGrantStore;
      const token = yield* bootstrapCredentials.issueOneTimeToken({
        proofKeyThumbprint: "client-proof-key-thumbprint",
        scopes: ["orchestration:read"],
      });

      const missing = yield* Effect.flip(bootstrapCredentials.consume(token.credential));
      const wrong = yield* Effect.flip(
        bootstrapCredentials.consume(token.credential, {
          proofKeyThumbprint: "other-proof-key-thumbprint",
          requestedScopes: ["access:write"],
        }),
      );
      const forbiddenScope = yield* Effect.flip(
        bootstrapCredentials.consume(token.credential, {
          proofKeyThumbprint: "client-proof-key-thumbprint",
          requestedScopes: ["access:write"],
        }),
      );
      const consumed = yield* bootstrapCredentials.consume(token.credential, {
        proofKeyThumbprint: "client-proof-key-thumbprint",
        requestedScopes: ["orchestration:read"],
      });

      expect(missing.message).toContain("proof key mismatch");
      expect(wrong.message).toContain("proof key mismatch");
      expect(forbiddenScope._tag).toBe("BootstrapCredentialScopeNotGrantedError");
      expect(consumed.proofKeyThumbprint).toBe("client-proof-key-thumbprint");
    }).pipe(Effect.provide(layerPairingGrantStore())),
  );

  it.effect("matches a seeded desktop bootstrap credential exactly", () =>
    Effect.gen(function* () {
      const bootstrapCredentials = yield* PairingGrantStore.PairingGrantStore;
      const exact = yield* bootstrapCredentials.consume("abcdefghjkmn");
      const otherCase = yield* Effect.flip(bootstrapCredentials.consume("ABCDEFGHJKMN"));

      expect(exact.method).toBe("desktop-bootstrap");
      expect(otherCase._tag).toBe("UnknownBootstrapCredentialError");
    }).pipe(
      Effect.provide(
        layerPairingGrantStore({
          desktopBootstrapToken: "abcdefghjkmn",
        }),
      ),
    ),
  );

  it.effect("reports seeded desktop bootstrap credentials as expired after their ttl", () =>
    Effect.gen(function* () {
      const bootstrapCredentials = yield* PairingGrantStore.PairingGrantStore;

      yield* TestClock.adjust(Duration.hours(12));
      const stillValid = yield* bootstrapCredentials.consume("desktop-bootstrap-token");
      expect(stillValid.method).toBe("desktop-bootstrap");

      yield* TestClock.adjust(Duration.hours(13));
      const expired = yield* Effect.flip(bootstrapCredentials.consume("desktop-bootstrap-token"));

      expect(expired._tag).toBe("ExpiredBootstrapCredentialError");
      expect(expired.message).toContain("Bootstrap credential expired");
    }).pipe(
      Effect.provide(
        Layer.merge(
          layerPairingGrantStore({
            desktopBootstrapToken: "desktop-bootstrap-token",
          }),
          TestClock.layer(),
        ),
      ),
    ),
  );

  it.effect("accepts rotating desktop bootstrap tokens derived from the desktop secret", () =>
    Effect.gen(function* () {
      const bootstrapCredentials = yield* PairingGrantStore.PairingGrantStore;
      const window = DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS;

      yield* TestClock.adjust(Duration.days(5));
      const now = 5 * 24 * 60 * 60 * 1000;
      const current = yield* bootstrapCredentials.consume(
        yield* currentDesktopBootstrapToken("desktop-secret", now).pipe(
          Effect.provide(NodeCrypto.layerMac),
        ),
      );
      expect(current.method).toBe("desktop-bootstrap");

      const staleToken = yield* currentDesktopBootstrapToken(
        "desktop-secret",
        now - 2 * window,
      ).pipe(Effect.provide(NodeCrypto.layerMac));
      const stale = yield* Effect.flip(bootstrapCredentials.consume(staleToken));
      expect(stale._tag).toBe("UnknownBootstrapCredentialError");

      const launch = yield* Effect.flip(bootstrapCredentials.consume("desktop-bootstrap-token"));
      expect(launch._tag).toBe("UnknownBootstrapCredentialError");
    }).pipe(
      Effect.provide(
        Layer.merge(
          layerPairingGrantStore({
            desktopBootstrapToken: "desktop-bootstrap-token",
            desktopBootstrapSecret: "desktop-secret",
          }),
          TestClock.layer(),
        ),
      ),
    ),
  );

  it.effect("keeps credentials out of pairing lists and change events", () =>
    Effect.gen(function* () {
      const grants = yield* PairingGrantStore.PairingGrantStore;
      const changes = yield* Queue.unbounded<PairingGrantStore.BootstrapCredentialChange>();
      yield* grants.streamChanges.pipe(
        Stream.runForEach((change) => Queue.offer(changes, change)),
        Effect.forkScoped({ startImmediately: true }),
      );
      // An app approval code sends no update, issued or spent; the next belongs to a plain code.
      const approval = yield* grants.issueOneTimeToken({ mcpApproval: "auto" });
      yield* grants.consume(approval.credential, {
        allowedSubject: `${MCP_APPROVAL_SUBJECT_PREFIX}auto`,
      });
      for (const input of [{}, { label: "Synthetic phone" }]) {
        const issued = yield* grants.issueOneTimeToken(input);
        const change = yield* Queue.take(changes);
        expect(change?.type).toBe("pairingLinkUpserted");
        if (change?.type !== "pairingLinkUpserted")
          throw new Error("Expected a pairing link update");
        expect(change.pairingLink.id).toBe(issued.id);
        expect(change.pairingLink).not.toHaveProperty("credential");
        const listed = (yield* grants.listActive()).find((link) => link.id === issued.id);
        expect(listed).toEqual(change.pairingLink);
        const consumed = yield* grants.consume(issued.credential);
        expect(consumed.scopes).toEqual(change.pairingLink.scopes);
        expect(yield* Queue.take(changes)).toEqual({ type: "pairingLinkRemoved", id: issued.id });
      }
    }).pipe(Effect.scoped, Effect.provide(layerPairingGrantStore())),
  );
});
