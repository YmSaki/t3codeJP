import { EnvironmentId, NonNegativeInt, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  MetaProjectId,
  MetaProjectListResult,
  MetaProjectMember,
} from "@t3tools/contracts/metaProject";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as Schema from "effect/Schema";

import * as MetaProjectService from "../../../metaProject/MetaProjectService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    MetaProjectService.MetaProjectService,
  ],
};

const MetaProjectListTool = Tool.make("meta_project_list", {
  ...shared,
  description: "List meta-projects.",
  parameters: Schema.Struct({
    includeArchived: Schema.optional(Schema.Boolean),
  }),
  success: MetaProjectListResult,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const MetaProjectGetContextTool = Tool.make("meta_project_get_context", {
  ...shared,
  description: "Read shared instructions and repositories for a meta-project.",
  parameters: Schema.Struct({
    metaProjectId: Schema.optional(MetaProjectId),
    environmentId: Schema.optional(EnvironmentId),
    projectId: Schema.optional(ProjectId),
    maxChars: Schema.optional(NonNegativeInt),
  }),
  success: Schema.Struct({
    metaProjectId: Schema.NullOr(MetaProjectId),
    text: Schema.String,
    charCount: NonNegativeInt,
    truncated: Schema.Boolean,
    omittedRepositoryCount: NonNegativeInt,
    instructionsTruncated: Schema.Boolean,
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const MetaProjectListMembersTool = Tool.make("meta_project_list_members", {
  ...shared,
  description: "List member repositories of a meta-project.",
  parameters: Schema.Struct({
    metaProjectId: MetaProjectId,
  }),
  success: Schema.Struct({
    metaProjectId: MetaProjectId,
    members: Schema.Array(MetaProjectMember),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

export const MetaProjectToolkit = Toolkit.make(
  MetaProjectListTool,
  MetaProjectGetContextTool,
  MetaProjectListMembersTool,
);
