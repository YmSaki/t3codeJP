import type { WindowShareConnection } from "@t3tools/contracts";
import { McpSchema } from "effect/ai";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as DesktopWindowCaptureChannel from "../windowCapture/DesktopWindowCaptureChannel.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";

export const toolName = "t3_window_screenshot";
export const isWindowTool = (name: string) => name === toolName;
const decodeParams = Schema.decodeUnknownOption(Schema.Struct({}), {
  onExcessProperty: "error",
});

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

const textResult = (status: string, text: string) =>
  new McpSchema.CallToolResult({
    structuredContent: { status },
    content: [{ type: "text", text }],
    isError:
      status === "invalid_arguments" ||
      status === "window_unavailable" ||
      status === "capture_unsupported",
  });

export const handle = Effect.fn("WindowCaptureMcp.handle")(function* (
  capture: DesktopWindowCaptureChannel.DesktopWindowCaptureChannel["Service"],
  scope: McpInvocationContext.McpInvocationScope | undefined,
  payload: unknown,
) {
  const connection = windowShareConnection(scope);
  if (!connection || !scope?.client) {
    return textResult("window_unavailable", "Connect as an external MCP client with a session.");
  }
  if (Option.isNone(decodeParams(payload))) {
    return textResult("invalid_arguments", "This tool takes no arguments.");
  }
  const label =
    scope.client.label
      .replace(/[\p{C}]/gu, " ")
      .trim()
      .slice(0, 160) || "External MCP client";
  const result = yield* capture.capture(connection, label);
  switch (result._tag) {
    case "approval_required":
      return new McpSchema.CallToolResult({
        structuredContent: { status: result._tag, approvalCode: result.approvalCode },
        content: [
          {
            type: "text",
            text: `Approve window sharing in the desktop app using code ${result.approvalCode}, then retry.`,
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
    case "image":
      return new McpSchema.CallToolResult({
        content: [
          {
            type: "image",
            mimeType: "image/png",
            data: new Uint8Array(Buffer.from(result.png, "base64")),
          },
        ],
      });
  }
});
