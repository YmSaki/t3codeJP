import { expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import migrate114 from "./114_ProjectionThreadLastExecution.ts";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))(
  "114_ProjectionThreadLastExecution",
  (it) => {
    it.effect("adds an empty summary column without guessing one for existing threads", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TABLE orchestration_v2_projection_threads (
          thread_id TEXT PRIMARY KEY,
          payload_json TEXT NOT NULL
        )`;
        yield* sql`INSERT INTO orchestration_v2_projection_threads (thread_id, payload_json)
          VALUES ('thread-1', '{"modelSelection":{"instanceId":"codex","model":"gpt-5.4"}}')`;
        yield* migrate114;
        yield* migrate114;
        expect(
          yield* sql`SELECT thread_id, payload_json, last_execution_json FROM orchestration_v2_projection_threads`,
        ).toEqual([
          {
            thread_id: "thread-1",
            payload_json: '{"modelSelection":{"instanceId":"codex","model":"gpt-5.4"}}',
            last_execution_json: null,
          },
        ]);
      }),
    );
  },
);
