import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE pm_work_plan_revisions (
      pm_thread_id TEXT NOT NULL,
      plan_id TEXT NOT NULL,
      revision INTEGER NOT NULL CHECK (revision > 0),
      command_id TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      snapshot_json TEXT NOT NULL,
      PRIMARY KEY (pm_thread_id, plan_id, revision),
      UNIQUE (pm_thread_id, command_id)
    )
  `;
});
