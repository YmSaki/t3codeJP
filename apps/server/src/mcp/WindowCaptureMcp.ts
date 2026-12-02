import {
  MAX_WINDOW_DRAFT_TEXT_LENGTH,
  MAX_WINDOW_SCROLL_PIXELS,
  MAX_WINDOW_IMAGE_COORDINATE,
  WindowControlAction,
  WindowElementObservation,
  WindowDraftAction,
  type DesktopWindowInputAction,
  type WindowObservationKind,
  type WindowShareConnection,
} from "@t3tools/contracts";
import { McpSchema } from "effect/ai";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as DesktopWindowCaptureChannel from "../windowCapture/DesktopWindowCaptureChannel.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";

export const tools = [
  {
    operation: "capture",
    name: "t3_window_screenshot",
    description:
      "Capture one screenshot of the T3 Code window shared with this connection. Ask the user to approve in the desktop app if prompted.",
  },
  {
    operation: "observe",
    name: "t3_window_elements",
    description:
      "Read the visible controls of the T3 Code window shared with this connection, including their names, roles, and states. Element references belong to this observation. Ask the user to approve in the desktop app if prompted.",
  },
  {
    operation: "input",
    name: "t3_window_draft",
    description:
      "Open a draft for the current project or fill the empty draft you opened, in the approved background T3 Code window. Use the latest observation ID. Input needs separate approval.",
  },
  {
    operation: "control",
    name: "t3_window_control",
    description:
      "In the approved background T3 Code window, open the command palette with Ctrl+K, close it with Escape or by clicking its Close button, or scroll the thread sidebar. Use the latest observation ID for keys, scrolling and element references. Pixel clicks use the latest screenshot image ID and coordinates relative to its top-left corner. Input needs separate approval.",
  },
] as const;
export const isWindowTool = (name: string) => tools.some((tool) => tool.name === name);
const decodeParams = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Never));
const encodeObservation = Schema.encodeOption(Schema.fromJsonString(WindowElementObservation));
const decodeDraftAction = Schema.decodeUnknownOption(WindowDraftAction, {
  onExcessProperty: "error",
});
const decodeControlAction = Schema.decodeUnknownOption(WindowControlAction, {
  onExcessProperty: "error",
});
export const controlInputSchema = {
  type: "object",
  properties: {
    _tag: { enum: ["key", "scroll", "clickElement", "clickPixel"] },
    observationId: { type: "string" },
    ref: { type: "string" },
    key: { enum: ["Ctrl+K", "Escape"] },
    direction: { enum: ["up", "down"] },
    pixels: { type: "integer", minimum: 1, maximum: MAX_WINDOW_SCROLL_PIXELS },
    imageId: { type: "string" },
    x: { type: "integer", minimum: 0, maximum: MAX_WINDOW_IMAGE_COORDINATE },
    y: { type: "integer", minimum: 0, maximum: MAX_WINDOW_IMAGE_COORDINATE },
  },
  required: ["_tag"],
  oneOf: [
    { properties: { _tag: { const: "key" } }, required: ["observationId", "key"] },
    {
      properties: { _tag: { const: "scroll" } },
      required: ["observationId", "direction", "pixels"],
    },
    { properties: { _tag: { const: "clickElement" } }, required: ["observationId", "ref"] },
    { properties: { _tag: { const: "clickPixel" } }, required: ["imageId", "x", "y"] },
  ],
  additionalProperties: false,
} as const;

export const draftInputSchema = {
  type: "object",
  properties: {
    _tag: { enum: ["openDraft", "fillDraft"] },
    observationId: { type: "string" },
    text: { type: "string", minLength: 1, maxLength: MAX_WINDOW_DRAFT_TEXT_LENGTH },
  },
  required: ["_tag", "observationId"],
  additionalProperties: false,
} as const;

export function windowShareConnection(
  scope: McpInvocationContext.McpInvocationScope | undefined,
): WindowShareConnection | undefined {
  const client = scope?.client;
  const id = scope?.transportSessionId;
  return client &&
    scope?.thread === undefined &&
    !client.linked &&
    id &&
    id.length <= 128 &&
    client.sessionId.length <= 128
    ? { authSessionId: client.sessionId, mcpSessionId: id }
    : undefined;
}

const textResult = (status: string, text: string, isError = false) =>
  new McpSchema.CallToolResult({
    structuredContent: { status },
    content: [{ type: "text", text }],
    isError:
      isError ||
      status === "invalid_arguments" ||
      status === "window_unavailable" ||
      status === "capture_unsupported",
  });

export const handle = Effect.fn("WindowCaptureMcp.handle")(function* (
  capture: DesktopWindowCaptureChannel.DesktopWindowCaptureChannel["Service"],
  scope: McpInvocationContext.McpInvocationScope | undefined,
  payload: unknown,
  operation: WindowObservationKind | "input" | "control",
) {
  const connection = windowShareConnection(scope);
  if (!connection || !scope?.client) {
    return textResult("window_unavailable", "Connect as an external MCP client with a session.");
  }
  const isInput = operation === "input" || operation === "control";
  const action: Option.Option<DesktopWindowInputAction> =
    operation === "control"
      ? decodeControlAction(payload)
      : operation === "input"
        ? decodeDraftAction(payload)
        : Option.none();
  if (isInput && scope.client.access === "read-only") {
    return textResult("input_denied", "This MCP connection has read-only access.", true);
  }
  if (isInput && Option.isNone(action)) {
    return textResult("invalid_arguments", "Provide a supported action and its latest reference.");
  }
  if (!isInput && Option.isNone(decodeParams(payload))) {
    return textResult("invalid_arguments", "This tool takes no arguments.");
  }
  const label =
    scope.client.label
      .replace(/[\p{C}]/gu, " ")
      .trim()
      .slice(0, 160) || "External MCP client";
  const result = yield* isInput
    ? Option.match(action, {
        onSome: (value) => capture.input(connection, value),
        onNone: () => Effect.succeed({ _tag: "window_unavailable" } as const),
      })
    : capture.capture(connection, label, operation);
  switch (result._tag) {
    case "approval_required":
    case "input_approval_required":
      return new McpSchema.CallToolResult({
        structuredContent: { status: result._tag, approvalCode: result.approvalCode },
        content: [
          {
            type: "text",
            text:
              result._tag === "input_approval_required"
                ? `Approve window input in the desktop app using code ${result.approvalCode}. Bring another window to the front, refresh the observation or image, and retry.`
                : `Approve window sharing in the desktop app using code ${result.approvalCode}, then retry.`,
          },
        ],
      });
    case "share_ended":
      return textResult(result._tag, "The window share ended. Ask the user before retrying.");
    case "capture_unsupported":
      return textResult(
        result._tag,
        "This Windows environment lacks the capture controls required to share only the selected window without the cursor.",
      );
    case "window_unavailable":
      return textResult(
        result._tag,
        "The shared window is unavailable. Restore the window or check the desktop connection.",
      );
    case "input_background_required":
      return textResult(
        result._tag,
        "Bring another window to the front before sending window input.",
        true,
      );
    case "observation_stale":
      return textResult(result._tag, "Get a fresh element observation and try again.", true);
    case "image_stale":
      return textResult(result._tag, "Capture a fresh screenshot and try again.", true);
    case "control_unavailable":
      return textResult(
        result._tag,
        "The requested control cannot be used in the current window state.",
        true,
      );
    case "control_applied":
      return textResult(
        result._tag,
        "The window action was applied. Observe again to verify the result.",
      );
    case "draft_unavailable":
      return textResult(result._tag, "The current project or empty draft is unavailable.", true);
    case "draft_opened":
      return textResult(
        result._tag,
        "The draft is open. Observe the window again before filling it.",
      );
    case "draft_filled":
      return textResult(result._tag, "The text was entered into the draft.");
    case "image":
      if (operation !== "capture") {
        return textResult("window_unavailable", "The element observation is unavailable.");
      }
      return new McpSchema.CallToolResult({
        structuredContent: { imageId: result.imageId },
        content: [
          {
            type: "image",
            mimeType: "image/png",
            data: new Uint8Array(Buffer.from(result.png, "base64")),
          },
          { type: "text", text: `Image ID: ${result.imageId}` },
        ],
      });
    case "elements": {
      if (operation !== "observe") {
        return textResult("window_unavailable", "The screenshot is unavailable.");
      }
      const { observationId, truncated, elements } = result;
      const structuredContent = { observationId, elements, truncated };
      const text = encodeObservation(structuredContent);
      if (Option.isNone(text)) {
        return textResult("window_unavailable", "The element observation is unavailable.");
      }
      return new McpSchema.CallToolResult({
        structuredContent,
        content: [{ type: "text", text: text.value }],
      });
    }
  }
});
