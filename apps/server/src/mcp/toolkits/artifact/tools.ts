import {
  ArtifactContent,
  ArtifactId,
  ArtifactKind,
  ArtifactListResult,
  ArtifactPatchStateResult,
  ArtifactResult,
  ArtifactState,
  ArtifactStateVersion,
  ArtifactTitle,
  ArtifactVersionNumber,
} from "@t3tools/contracts/artifact";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ThreadId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ArtifactService from "../../../artifact/ArtifactService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ArtifactService.ArtifactService,
  ],
};

const ArtifactCreateTool = Tool.make("artifact_create", {
  ...shared,
  description:
    "Create a persistent, versioned HTML or Markdown artifact with shared JSON state. One-off visual: html_render.",
  parameters: Schema.Struct({
    threadId: Schema.optionalKey(ThreadId),
    kind: ArtifactKind,
    title: ArtifactTitle,
    content: ArtifactContent,
    initialState: Schema.optionalKey(ArtifactState),
  }),
  success: ArtifactResult,
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const ArtifactReviseTool = Tool.make("artifact_revise", {
  ...shared,
  description: "Save a new artifact version.",
  parameters: Schema.Struct({
    artifactId: ArtifactId,
    content: ArtifactContent,
    title: Schema.optionalKey(ArtifactTitle),
    summary: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(500))),
  }),
  success: ArtifactResult,
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const ArtifactGetTool = Tool.make("artifact_get", {
  ...shared,
  description: "Read an artifact (active or given version).",
  parameters: Schema.Struct({
    artifactId: ArtifactId,
    version: Schema.optionalKey(ArtifactVersionNumber),
  }),
  success: ArtifactResult,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const ArtifactPatchStateTool = Tool.make("artifact_patch_state", {
  ...shared,
  description: "Merge a patch into artifact state; null deletes keys.",
  parameters: Schema.Struct({
    artifactId: ArtifactId,
    patch: Schema.Record(Schema.String, Schema.Unknown),
    expectedVersion: Schema.optionalKey(ArtifactStateVersion),
  }),
  success: ArtifactPatchStateResult,
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const ArtifactListTool = Tool.make("artifact_list", {
  ...shared,
  description: "List a thread's artifacts.",
  parameters: Schema.Struct({
    threadId: Schema.optionalKey(ThreadId),
    includeArchived: Schema.optionalKey(Schema.Boolean),
  }),
  success: ArtifactListResult,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const ArtifactToolkit = Toolkit.make(
  ArtifactCreateTool,
  ArtifactReviseTool,
  ArtifactGetTool,
  ArtifactPatchStateTool,
  ArtifactListTool,
);
