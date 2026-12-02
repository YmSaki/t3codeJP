import * as Schema from "effect/Schema";

export const MAX_WINDOW_CAPTURE_PNG_BYTES = 4 * 1024 * 1024;
const maxBase64Length = 4 * Math.ceil(MAX_WINDOW_CAPTURE_PNG_BYTES / 3);

const SessionId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128));
const RequestId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64));

const ShareConnection = Schema.Struct({ authSessionId: SessionId, mcpSessionId: SessionId });
export type WindowShareConnection = typeof ShareConnection.Type;

export const DesktopWindowCaptureCommand = Schema.Union([
  Schema.TaggedStruct("capture", {
    requestId: RequestId,
    connection: ShareConnection,
    clientLabel: Schema.String.check(Schema.isMaxLength(160)),
  }),
  Schema.TaggedStruct("cancel", { requestId: RequestId }),
  Schema.TaggedStruct("endShare", { connection: ShareConnection }),
  Schema.TaggedStruct("endClient", { authSessionId: SessionId }),
]);
export type DesktopWindowCaptureCommand = typeof DesktopWindowCaptureCommand.Type;

export const DesktopWindowCaptureResult = Schema.Union([
  Schema.TaggedStruct("image", {
    png: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(maxBase64Length)),
  }),
  Schema.TaggedStruct("approval_required", {
    approvalCode: Schema.String.check(Schema.isPattern(/^[0-9]{6}$/u)),
  }),
  Schema.TaggedStruct("share_ended", {}),
  Schema.TaggedStruct("window_unavailable", {}),
  Schema.TaggedStruct("capture_unsupported", {}),
]);
export type DesktopWindowCaptureResult = typeof DesktopWindowCaptureResult.Type;

export const DesktopWindowCaptureResponse = Schema.Struct({
  requestId: RequestId,
  result: DesktopWindowCaptureResult,
});
export type DesktopWindowCaptureResponse = typeof DesktopWindowCaptureResponse.Type;

export interface DesktopWindowShare {
  readonly id: string;
  readonly approvalCode: string;
  readonly clientLabel: string;
  readonly windowTitle: string;
  readonly status: "pending" | "active";
  readonly expiresAt: number;
}

export interface DesktopWindowCaptureBridge {
  readonly list: () => Promise<ReadonlyArray<DesktopWindowShare>>;
  readonly approve: (id: string) => Promise<void>;
  readonly stop: (id: string) => Promise<void>;
  readonly onChanged: (listener: (shares: ReadonlyArray<DesktopWindowShare>) => void) => () => void;
}
