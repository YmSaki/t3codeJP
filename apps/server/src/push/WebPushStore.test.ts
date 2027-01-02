// oxlint-disable effecttsgo/node-builtin-import -- registration tests control DNS and the server's interfaces.
import * as NodeDnsPromises from "node:dns/promises";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";

import { expect, it } from "@effect/vitest";
import { WebPushSubscriptionId } from "@t3tools/contracts/selfHost";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { checkpointDatabase } from "../persistence/Migrations.ts";
import * as WebPushStore from "./WebPushStore.ts";
import { testLayer } from "./WebPushTestLayer.ts";

vi.mock("node:dns/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof NodeDnsPromises>()),
  lookup: vi.fn(() => Promise.reject(new Error("Unexpected DNS lookup during registration"))),
}));

vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof NodeOS>()),
  networkInterfaces: () => ({
    ethernet: [
      {
        address: "198.51.100.7",
        family: "IPv4",
        internal: false,
        netmask: "255.255.255.0",
        mac: "00:00:00:00:00:00",
        cidr: "198.51.100.7/24",
      },
    ],
  }),
}));

const layer = it.layer(testLayer());

layer("WebPushStore", (it) => {
  it.effect("generates and persists an ECDSA P-256 VAPID key pair idempotently", () =>
    Effect.gen(function* () {
      const store = yield* WebPushStore.WebPushStore.pipe(Effect.provide(WebPushStore.layer));

      const first = yield* store.ensureVapidKeys("mailto:ops@example.com");
      const second = yield* store.getVapidPublicKey();

      expect(first.publicKey).toBe(second.publicKey);
      expect(second.subject).toBe("mailto:ops@example.com");
      expect(Buffer.from(first.publicKey, "base64url").length).toBe(65);
      expect(Buffer.from(first.publicKey, "base64url")[0]).toBe(0x04);
      expect(first.privateKeyPkcs8Pem).toContain("BEGIN PRIVATE KEY");
    }),
  );

  it.effect("upserts, lists, filters, and deletes Web Push subscriptions", () =>
    Effect.gen(function* () {
      const store = yield* WebPushStore.WebPushStore.pipe(Effect.provide(WebPushStore.layer));

      for (const endpoint of [
        "http://push.example/sub",
        "not a URL",
        "https://user:secret@push.example/sub",
        "https://@push.example/sub",
        "https://127.0.0.1/sub",
        "https://[::ffff:10.0.0.1]/sub",
        "https://[::ffff:7f00:1]/sub",
        "https://[0:0:0:0:0:ffff:0a00:0001]/sub",
        "https://198.51.100.7/sub",
        "https://[::ffff:198.51.100.7]/sub",
      ]) {
        const outcome = yield* store
          .upsertSubscription({
            endpoint,
            keys: { p256dh: "p256", auth: "auth" },
          })
          .pipe(Effect.match({ onFailure: (error) => error.reason, onSuccess: () => "accepted" }));
        expect(outcome, endpoint).toBe("invalid_subscription");
      }

      const created = yield* store.upsertSubscription({
        id: WebPushSubscriptionId.make("sub-iphone"),
        endpoint: "https://web.push.apple.com/Q123",
        keys: { p256dh: "p256-initial", auth: "auth-initial" },
        deviceLabel: "iPhone",
        enabled: true,
      });
      expect(created.id).toBe(WebPushSubscriptionId.make("sub-iphone"));
      expect(created.deviceLabel).toBe("iPhone");

      yield* TestClock.adjust(Duration.seconds(30));

      const updated = yield* store.upsertSubscription({
        endpoint: "https://web.push.apple.com/Q123",
        keys: { p256dh: "p256-rotated", auth: "auth-rotated" },
        enabled: false,
      });
      expect(updated.id).toBe(created.id);
      expect(updated.keys.p256dh).toBe("p256-rotated");
      expect(updated.enabled).toBe(false);

      const second = yield* store.upsertSubscription({
        id: WebPushSubscriptionId.make("sub-desktop"),
        endpoint: "https://198.51.100.8/send/D456",
        keys: { p256dh: "p256-desk", auth: "auth-desk" },
        deviceLabel: "Desktop PWA",
        enabled: true,
      });
      expect(second.enabled).toBe(true);
      expect(NodeDnsPromises.lookup).not.toHaveBeenCalled();

      const all = yield* store.listSubscriptions();
      expect(all).toHaveLength(2);

      const enabledOnly = yield* store.listSubscriptions({ enabledOnly: true });
      expect(enabledOnly.map((sub) => sub.id)).toEqual([WebPushSubscriptionId.make("sub-desktop")]);

      const removed = yield* store.deleteSubscription({
        endpoint: "https://web.push.apple.com/Q123",
      });
      expect(removed).toBe(true);

      const missing = yield* store.getSubscription(WebPushSubscriptionId.make("sub-iphone"));
      expect(missing).toBeNull();
    }),
  );
});

const generatePem = () => {
  const { privateKey } = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return privateKey.export({ type: "pkcs8", format: "pem" }).toString();
};
const publicKeyOf = (pem: string) => {
  const jwk = NodeCrypto.createPublicKey(NodeCrypto.createPrivateKey(pem)).export({
    format: "jwk",
  });
  return Buffer.concat([
    Buffer.from([0x04]),
    Buffer.from(jwk.x!, "base64url"),
    Buffer.from(jwk.y!, "base64url"),
  ]).toString("base64url");
};
const secretName = "web-push-vapid-default";

const insertRow = (publicKey: string, privateKey: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO web_push_vapid_keys (id, public_key, private_key_pkcs8_pem, subject, created_at)
      VALUES ('default', ${publicKey}, ${privateKey}, 'mailto:a@example.com', '2026-01-01T00:00:00Z')
    `;
  });
const readRowPrivateKey = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly value: string }>`
    SELECT private_key_pkcs8_pem AS value FROM web_push_vapid_keys WHERE id = 'default'
  `;
  return rows[0]?.value;
});
const makeStore = WebPushStore.WebPushStore.pipe(Effect.provide(WebPushStore.layer));

it.effect("keeps a generated VAPID private key out of SQLite and serves one key concurrently", () =>
  Effect.gen(function* () {
    const store = yield* makeStore;
    const secrets = yield* ServerSecretStore.ServerSecretStore;

    const results = yield* Effect.all(
      Array.from({ length: 8 }, () => store.ensureVapidKeys()),
      { concurrency: "unbounded" },
    );
    expect(new Set(results.map((record) => record.publicKey)).size).toBe(1);
    expect(results[0]!.subject).toBe("https://github.com/YmSaki/t3codeJP/issues");
    expect(yield* readRowPrivateKey).toBe(`secret-store:${secretName}`);
    const secret = yield* secrets.get(secretName);
    expect(Buffer.from(Option.getOrThrow(secret)).toString()).toBe(results[0]!.privateKeyPkcs8Pem);
  }).pipe(Effect.provide(testLayer())),
);

it.effect("resolves the old default contact without replacing the stored key or subscription", () =>
  Effect.gen(function* () {
    const store = yield* makeStore;
    const sql = yield* SqlClient.SqlClient;
    const original = yield* store.ensureVapidKeys();
    const subscription = yield* store.upsertSubscription({
      endpoint: "https://push.example.com/active",
      keys: { p256dh: "p256", auth: "auth" },
    });
    yield* sql`UPDATE web_push_vapid_keys SET subject = 'mailto:selfhost@t3.codes'`;

    const reopened = yield* makeStore;
    const current = yield* reopened.ensureVapidKeys();
    expect(current.subject).toBe("https://github.com/YmSaki/t3codeJP/issues");
    expect(current.publicKey).toBe(original.publicKey);
    expect(current.createdAt).toBe(original.createdAt);
    expect(yield* reopened.getSubscription(subscription.id)).toEqual(subscription);
    const custom = yield* reopened.getVapidPublicKey("mailto:ops@example.com");
    expect(custom).toEqual({ publicKey: original.publicKey, subject: "mailto:ops@example.com" });
    const [row] = yield* sql`SELECT subject FROM web_push_vapid_keys WHERE id = 'default'`;
    expect(row?.subject).toBe("mailto:selfhost@t3.codes");
  }).pipe(Effect.provide(testLayer())),
);

it.effect("scrubs the legacy PEM from both the database and WAL before returning", () =>
  Effect.gen(function* () {
    const dir = yield* Effect.acquireRelease(
      Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vapid-"))),
      (path) => Effect.sync(() => NodeFS.rmSync(path, { recursive: true })),
    );
    const filename = NodePath.join(dir, "push.sqlite");
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA journal_mode = WAL`;
      yield* sql`PRAGMA secure_delete = OFF`;
      const store = yield* makeStore;
      const pem = generatePem();
      yield* insertRow(publicKeyOf(pem), pem);
      expect((yield* checkpointDatabase()).complete).toBe(true);
      const residues = () =>
        [filename, filename + "-wal"].map(
          (path) => NodeFS.existsSync(path) && NodeFS.readFileSync(path).includes(pem),
        );
      expect(residues()).toEqual([true, true]);
      const reader = new NodeSqlite.DatabaseSync(filename, { readOnly: true });
      try {
        reader.exec("BEGIN; SELECT * FROM web_push_vapid_keys");
        yield* sql`PRAGMA busy_timeout = 0`;
        yield* Effect.flip(store.ensureVapidKeys());
        expect(yield* sql`PRAGMA secure_delete`).toEqual([{ secure_delete: 0 }]);
        expect(yield* readRowPrivateKey).toBe(`secret-store:${secretName}:cleanup-pending`);
      } finally {
        reader.close();
      }
      yield* store.ensureVapidKeys();
      expect(residues()).toEqual([false, false]);
      expect(yield* sql`PRAGMA secure_delete`).toEqual([{ secure_delete: 0 }]);

      const secrets = yield* ServerSecretStore.ServerSecretStore;
      // Older builds returned the existing row and passed its private key directly to the signer.
      const readLegacyRow = sql<{ publicKey: string; privateKeyPkcs8Pem: string }>`
        SELECT public_key AS "publicKey", private_key_pkcs8_pem AS "privateKeyPkcs8Pem"
        FROM web_push_vapid_keys WHERE id = 'default' LIMIT 1
      `;
      const [before] = yield* readLegacyRow;
      expect(before).toEqual({
        publicKey: publicKeyOf(pem),
        privateKeyPkcs8Pem: `secret-store:${secretName}`,
      });
      const readSecret = secrets
        .get(secretName)
        .pipe(Effect.map((value) => Buffer.from(Option.getOrThrow(value)).toString()));
      expect(yield* readSecret).toBe(pem);
      expect(() =>
        NodeCrypto.sign("sha256", Buffer.from("payload"), before!.privateKeyPkcs8Pem),
      ).toThrow();
      expect(yield* readLegacyRow).toEqual([before]);
      expect(yield* readSecret).toBe(pem);

      yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;
      const pinned = new NodeSqlite.DatabaseSync(filename, { readOnly: true });
      try {
        pinned.exec("BEGIN; SELECT * FROM web_push_vapid_keys");
        yield* sql`PRAGMA user_version = 1`;
        const walSize = () => NodeFS.statSync(filename + "-wal").size;
        const size = walSize();
        expect(size).toBeGreaterThan(0);
        // VACUUM increments the schema version even when a reader prevents WAL truncation.
        const version = yield* sql`PRAGMA schema_version`;
        expect((yield* store.ensureVapidKeys()).privateKeyPkcs8Pem).toBe(pem);
        expect(walSize()).toBe(size);
        expect(yield* sql`PRAGMA schema_version`).toEqual(version);
        expect(yield* sql`PRAGMA secure_delete`).toEqual([{ secure_delete: 0 }]);
      } finally {
        pinned.close();
      }
    }).pipe(Effect.provide(testLayer(filename)));
  }).pipe(Effect.scoped),
);

it.effect("moves a plaintext PEM into the secret store and keeps the published public key", () =>
  Effect.gen(function* () {
    const store = yield* makeStore;
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    const pem = generatePem();
    const publicKey = publicKeyOf(pem);
    yield* insertRow(publicKey, pem);

    const migrated = yield* store.ensureVapidKeys();
    const again = yield* store.ensureVapidKeys();

    expect(migrated.publicKey).toBe(publicKey);
    expect(again.privateKeyPkcs8Pem).toBe(pem);
    expect(yield* readRowPrivateKey).toBe(`secret-store:${secretName}`);
    const signature = NodeCrypto.sign(
      "sha256",
      Buffer.from("payload"),
      migrated.privateKeyPkcs8Pem,
    );
    const jwk = NodeCrypto.createPublicKey(pem);
    expect(NodeCrypto.verify("sha256", Buffer.from("payload"), jwk, signature)).toBe(true);
    expect(Option.isSome(yield* secrets.get(secretName))).toBe(true);
  }).pipe(Effect.provide(testLayer())),
);

it.effect("finishes a migration when the secret was already created with the same key", () =>
  Effect.gen(function* () {
    const store = yield* makeStore;
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    const pem = generatePem();
    yield* insertRow(publicKeyOf(pem), pem);
    yield* secrets.create(secretName, Buffer.from(pem));

    expect((yield* store.ensureVapidKeys()).privateKeyPkcs8Pem).toBe(pem);
    expect(yield* readRowPrivateKey).toBe(`secret-store:${secretName}`);
  }).pipe(Effect.provide(testLayer())),
);

it.effect("registers a row for a secret left without one", () =>
  Effect.gen(function* () {
    const store = yield* makeStore;
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    const pem = generatePem();
    yield* secrets.create(secretName, Buffer.from(pem));

    const record = yield* store.ensureVapidKeys();
    expect(record.publicKey).toBe(publicKeyOf(pem));
    expect(yield* readRowPrivateKey).toBe(`secret-store:${secretName}`);
  }).pipe(Effect.provide(testLayer())),
);

it.effect("fails instead of regenerating when the row and secret disagree", () =>
  Effect.gen(function* () {
    const store = yield* makeStore;
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    const pem = generatePem();
    const row = `secret-store:${secretName}`;

    yield* insertRow(publicKeyOf(pem), row);
    const missing = yield* Effect.flip(store.ensureVapidKeys());
    expect(missing.reason).toBe("vapid_error");
    expect(Option.isNone(yield* secrets.get(secretName))).toBe(true);

    yield* secrets.create(secretName, Buffer.from(generatePem()));
    const mismatched = yield* Effect.flip(store.ensureVapidKeys());
    expect(mismatched.reason).toBe("vapid_error");
    expect(yield* readRowPrivateKey).toBe(row);
  }).pipe(Effect.provide(testLayer())),
);
