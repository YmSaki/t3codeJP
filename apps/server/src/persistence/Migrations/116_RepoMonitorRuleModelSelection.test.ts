import { expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import migrate109 from "./109_RepoMonitors.ts";
import migrate116 from "./116_RepoMonitorRuleModelSelection.ts";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))(
  "116_RepoMonitorRuleModelSelection",
  (it) => {
    it.effect("keeps existing rules on the project default", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* migrate109;
        yield* sql`INSERT INTO repo_monitor_rules (
          id, project_id, name, event_kinds_json, action_kind, prompt_template, created_at, updated_at
        ) VALUES ('rule-1', 'project', 'Rule', '["branch_push"]', 'launch_thread', 'p', 't', 't')`;
        yield* migrate116;
        yield* migrate116;
        expect(yield* sql`SELECT id, model_selection_json FROM repo_monitor_rules`).toEqual([
          { id: "rule-1", model_selection_json: null },
        ]);
      }),
    );
  },
);
