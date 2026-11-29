import { expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import migrate106 from "./106_MetaProjects.ts";
import migrate113 from "./113_MetaProjectAppearance.ts";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("113_MetaProjectAppearance", (it) => {
  it.effect("adds a nullable appearance column and keeps existing meta-projects", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* migrate106;
      yield* sql`INSERT INTO meta_projects (id, title, created_at, updated_at)
        VALUES ('mp-legacy', 'Legacy', '2026-11-24T00:00:00.000Z', '2026-11-24T00:00:00.000Z')`;
      yield* migrate113;
      yield* migrate113;
      expect(yield* sql`SELECT id, title, appearance_json FROM meta_projects`).toEqual([
        { id: "mp-legacy", title: "Legacy", appearance_json: null },
      ]);
      yield* sql`UPDATE meta_projects SET appearance_json = '{"icon":"cpu","color":"info"}' WHERE id = 'mp-legacy'`;
      expect(yield* sql`SELECT appearance_json FROM meta_projects`).toEqual([
        { appearance_json: '{"icon":"cpu","color":"info"}' },
      ]);
    }),
  );
});
