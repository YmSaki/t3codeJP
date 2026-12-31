import { PositiveInt } from "@t3tools/contracts/baseSchemas";
import { AgentWorklogEntry, WorklogChangeCursor, WorklogFilter } from "@t3tools/contracts/worklog";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as Schema from "effect/Schema";

import * as WorklogService from "../../../worklog/WorklogService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const WorklogQueryLocalTool = Tool.make("worklog_query_local", {
  description:
    "Query worklog entries recorded on this environment only (without forwarding to linked peers).",
  parameters: Schema.Struct({
    filter: Schema.optional(WorklogFilter),
    changes: Schema.optional(
      Schema.Struct({
        after: Schema.optional(WorklogChangeCursor),
        limit: Schema.optional(PositiveInt),
      }),
    ),
  }),
  success: Schema.Struct({
    entries: Schema.Array(AgentWorklogEntry),
    nextCursor: Schema.optional(Schema.NullOr(WorklogChangeCursor)),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [McpInvocationContext.McpInvocationContext, WorklogService.WorklogService],
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

export const WorklogToolkit = Toolkit.make(WorklogQueryLocalTool);
