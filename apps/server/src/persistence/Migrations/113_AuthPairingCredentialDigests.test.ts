import { expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import migrate113 from "./113_AuthPairingCredentialDigests.ts";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))(
  "113_AuthPairingCredentialDigests",
  (it) => {
    it.effect("drops plaintext pairing credentials and retires unspent legacy links", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 112 });
        const legacy = [
          ["unspent", "UNSPENTCODE2", null, null],
          ["consumed", "CONSUMEDCODE", "2026-12-01T00:00:00.000Z", null],
          ["revoked", "REVOKEDCODE2", null, "2026-12-01T00:00:00.000Z"],
          ["digest", "hmac:v1:already-hashed", null, null],
        ] as const;
        for (const [id, credential, consumedAt, revokedAt] of legacy) {
          yield* sql`
            INSERT INTO auth_pairing_links (
              id, credential, method, scopes, subject, created_at, expires_at, consumed_at, revoked_at
            ) VALUES (
              ${id}, ${credential}, 'one-time-token', '[]', 'one-time-token',
              '2026-12-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z', ${consumedAt}, ${revokedAt}
            )
          `;
        }

        yield* runMigrations({ toMigrationInclusive: 113 });
        yield* migrate113;

        const rows = yield* sql<{
          readonly id: string;
          readonly credential: string;
          readonly consumed_at: string | null;
          readonly revoked_at: string | null;
        }>`SELECT id, credential, consumed_at, revoked_at FROM auth_pairing_links ORDER BY id`;
        expect(rows.map(({ id, credential }) => [id, credential])).toEqual([
          ["consumed", "revoked:consumed"],
          ["digest", "hmac:v1:already-hashed"],
          ["revoked", "revoked:revoked"],
          ["unspent", "revoked:unspent"],
        ]);
        const byId = new Map(rows.map((row) => [row.id, row]));
        expect(byId.get("consumed")).toMatchObject({
          consumed_at: "2026-12-01T00:00:00.000Z",
          revoked_at: null,
        });
        expect(byId.get("revoked")?.revoked_at).toBe("2026-12-01T00:00:00.000Z");
        expect(byId.get("digest")?.revoked_at).toBeNull();
        expect(byId.get("unspent")?.revoked_at).toMatch(
          /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
        );
      }),
    );
  },
);
