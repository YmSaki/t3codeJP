import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

/** How Computer Use may act when the target app cannot take input in the background. */
export const ComputerUseForegroundMode = Schema.Literals(["never", "when-needed"]);
export type ComputerUseForegroundMode = typeof ComputerUseForegroundMode.Type;

export const ComputerUseContent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }),
  /** Base64 image data, as MCP carries it. */
  Schema.Struct({ type: Schema.Literal("image"), data: Schema.String, mimeType: Schema.String }),
]);
export type ComputerUseContent = typeof ComputerUseContent.Type;

export const ComputerUseToolResult = Schema.Struct({
  isError: Schema.Boolean,
  content: Schema.Array(ComputerUseContent),
  structuredContent: Schema.optionalKey(Schema.Unknown),
});
export type ComputerUseToolResult = typeof ComputerUseToolResult.Type;

export const DesktopComputerEvent = Schema.Union([
  /** Whether the user turned Computer Use on. Sent on connect and on every change. */
  Schema.Struct({ type: Schema.Literal("state"), enabled: Schema.Boolean }),
  Schema.Struct({
    type: Schema.Literal("result"),
    id: TrimmedNonEmptyString,
    result: ComputerUseToolResult,
  }),
]);
export type DesktopComputerEvent = typeof DesktopComputerEvent.Type;

export const DesktopComputerCommand = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("call"),
    id: TrimmedNonEmptyString,
    threadId: TrimmedNonEmptyString,
    tool: TrimmedNonEmptyString,
    arguments: Schema.Record(Schema.String, Schema.Unknown),
  }),
  Schema.Struct({
    type: Schema.Literal("listTools"),
    id: TrimmedNonEmptyString,
    names: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
  /** The agent's call ended before its result, so the desktop stops any foreground step it holds. */
  Schema.Struct({ type: Schema.Literal("cancel"), id: TrimmedNonEmptyString }),
]);
export type DesktopComputerCommand = typeof DesktopComputerCommand.Type;
