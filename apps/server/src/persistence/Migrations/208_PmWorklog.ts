import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Keep the version after unlinking so a delayed link cannot undo a later unlink.
  yield* sql`
    CREATE TABLE pm_worklog_links (
      run_id TEXT PRIMARY KEY NOT NULL,
      version INTEGER NOT NULL,
      pm_thread_id TEXT,
      plan_id TEXT,
      wp_id TEXT,
      CHECK ((plan_id IS NULL) = (wp_id IS NULL) AND (pm_thread_id IS NULL) = (wp_id IS NULL))
    )
  `;
  yield* sql`CREATE INDEX pm_worklog_by_package ON pm_worklog_links(pm_thread_id, plan_id, wp_id)`;
});
