import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // started_at tells one monitor from the next, so an evaluation of a stopped one cannot write.
  yield* sql`
    CREATE TABLE IF NOT EXISTS session_monitors (
      thread_id TEXT PRIMARY KEY,
      started_at TEXT NOT NULL,
      state_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
});
