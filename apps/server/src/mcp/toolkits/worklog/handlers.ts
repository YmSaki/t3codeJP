import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { WorklogError } from "@t3tools/contracts/worklog";
import * as Effect from "effect/Effect";

import { WORKLOG_SYNC_PAGE_LIMIT } from "../../../worklog/worklogPeerSync.core.ts";
import * as WorklogService from "../../../worklog/WorklogService.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { WorklogToolkit } from "./tools.ts";

function toMcpFailure(error: WorklogError): OrchestratorMcpFailure {
  return new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: error.message,
  });
}

export const layer = McpToolAccess.toLayer(WorklogToolkit, {
  worklog_query_local: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const worklog = yield* WorklogService.WorklogService;
      if (input.changes !== undefined) {
        return yield* worklog
          .listLocalChanges(
            input.changes.after ?? null,
            Math.min(input.changes.limit ?? WORKLOG_SYNC_PAGE_LIMIT, WORKLOG_SYNC_PAGE_LIMIT),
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
