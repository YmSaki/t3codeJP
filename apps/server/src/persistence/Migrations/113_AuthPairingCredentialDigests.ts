import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Links now store keyed digests that SQL cannot compute, so older plaintext codes are dropped.
// Unspent ones are retired; `revoked:<id>` keeps the column unique and matches no digest.
// A legacy Connect denial is cleared too: its code cannot be re-derived to match, so the
// device's next retry files a new request instead of getting back a code nothing accepts.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    UPDATE auth_pairing_links
    SET
      revoked_at = CASE
        WHEN revoked_at IS NULL AND consumed_at IS NULL
          THEN strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        ELSE revoked_at
      END,
      connect_denied = 0,
      credential = 'revoked:' || id
    WHERE credential NOT LIKE 'hmac:v1:%'
      AND credential NOT LIKE 'revoked:%'
  `;
});
