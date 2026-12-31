import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { WorklogError } from "@t3tools/contracts/worklog";
import * as Effect from "effect/Effect";

import * as WorklogService from "../../../worklog/WorklogService.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { WorklogToolkit } from "./tools.ts";

function toMcpFailure(error: WorklogError): OrchestratorMcpFailure {
  return new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: error.message,
  });
}

const MAX_CHANGES_PAGE = 500;

export const layer = McpToolAccess.toLayer(WorklogToolkit, {
  worklog_query_local: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const worklog = yield* WorklogService.WorklogService;
      if (input.changes !== undefined) {
        return yield* worklog
          .listLocalChanges(
            input.changes.after ?? null,
            Math.min(input.changes.limit ?? MAX_CHANGES_PAGE, MAX_CHANGES_PAGE),
          )
          .pipe(Effect.mapError(toMcpFailure));
      }
      // Never serve cached peer entries, or linked environments would pass copies around.
      const result = yield* worklog
        .queryWorklog({ filter: input.filter, includePeers: false })
        .pipe(Effect.mapError(toMcpFailure));
      return { entries: result.entries };
    }),
  ),
});
