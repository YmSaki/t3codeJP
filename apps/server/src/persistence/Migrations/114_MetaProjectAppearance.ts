import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(meta_projects)`;
  if (!columns.some((column) => column.name === "appearance_json")) {
    yield* sql`ALTER TABLE meta_projects ADD COLUMN appearance_json TEXT`;
  }
});
