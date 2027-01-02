import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE pm_work_reservations (
      command_id TEXT NOT NULL PRIMARY KEY,
      request_hash TEXT NOT NULL,
      pm_thread_id TEXT NOT NULL,
      plan_id TEXT NOT NULL,
      wp_id TEXT NOT NULL,
      version INTEGER NOT NULL CHECK (version > 0),
      project_id TEXT,
      parent_thread_id TEXT UNIQUE,
      branch TEXT UNIQUE,
      UNIQUE (pm_thread_id, plan_id, wp_id, version),
      CHECK ((project_id IS NULL) = (parent_thread_id IS NULL) AND (branch IS NULL) = (parent_thread_id IS NULL))
    )
  `;
});
