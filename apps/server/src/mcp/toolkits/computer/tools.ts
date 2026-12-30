import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";

import * as McpInvocationContext from "../../McpInvocationContext.ts";

export const ComputerToolsInput = Schema.Struct({
  names: Schema.optional(
    Schema.Array(Schema.String).annotate({
      description: "Only these driver tools. Omit to list every one.",
    }),
  ),
});

export const ComputerCallInput = Schema.Struct({
  tool: Schema.String.annotate({ description: "A driver tool name from `computer_tools`." }),
  arguments: Schema.optional(
    Schema.Record(Schema.String, Schema.Unknown).annotate({
      description: "That tool's arguments, matching its input schema.",
    }),
  ),
});

export const ComputerToolsTool = Tool.make("computer_tools", {
  description:
    "List the desktop automation tools `computer_call` runs on the user's Windows or macOS desktop, with their input schemas and the driver's usage guide.",
  parameters: ComputerToolsInput,
})
  .annotate(Tool.Title, "List computer tools")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutComputerUse);

export const ComputerCallTool = Tool.make("computer_call", {
  description:
    "Operate a native app on the user's desktop through one driver tool from `computer_tools`: read a window, click, type, scroll. Actions run in the background so the user keeps focus; T3 Code decides whether an action may come to the front, so do not pass `delivery_mode`.",
  parameters: ComputerCallInput,
})
  .annotate(Tool.Title, "Operate the desktop")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutComputerUse);
