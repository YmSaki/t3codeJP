import * as Schema from "effect/Schema";

export const MAX_WINDOW_CAPTURE_PNG_BYTES = 4 * 1024 * 1024;
export const MAX_WINDOW_DRAFT_TEXT_LENGTH = 16_000;
export const WINDOW_INPUT_RESULT_GRACE_MS = 10_000;
const maxBase64Length = 4 * Math.ceil(MAX_WINDOW_CAPTURE_PNG_BYTES / 3);
const maxWindowElements = 200;

export const WindowObservationKind = Schema.Literals(["capture", "observe"]);
export type WindowObservationKind = typeof WindowObservationKind.Type;

const WindowElement = Schema.Struct({
  name: Schema.String.check(Schema.isMaxLength(320)),
  role: Schema.Literals([
    "button",
    "checkbox",
    "combobox",
    "edit",
    "group",
    "link",
    "listitem",
    "menu",
    "menuitem",
    "radio",
    "scrollbar",
    "slider",
    "spinbutton",
    "tab",
    "treeitem",
    "window",
  ]),
  enabled: Schema.Boolean,
  focused: Schema.Boolean,
});

const ScreenCoordinate = Schema.Int.check(
  Schema.isBetween({ minimum: -100_000, maximum: 100_000 }),
);
export const WindowPixelBounds = Schema.Struct({
  left: ScreenCoordinate,
  top: ScreenCoordinate,
  right: ScreenCoordinate,
  bottom: ScreenCoordinate,
});
export type WindowPixelBounds = typeof WindowPixelBounds.Type;
export const WINDOW_PALETTE_CLOSE_ID = "t3-window-palette-close";

export const WindowElementList = Schema.Struct({
  elements: Schema.Array(
    Schema.Struct({
      ...WindowElement.fields,
      paletteCloseBounds: Schema.optionalKey(WindowPixelBounds),
    }),
  ).check(Schema.isMaxLength(maxWindowElements)),
  truncated: Schema.Boolean,
});

const maxStringCharacters = (maxLength: number) =>
  Schema.makeFilter<string>(
    (value) => {
      if (value.length <= maxLength) return true;
      let count = 0;
      for (const _ of value) {
        count += 1;
        if (count > maxLength) return false;
      }
      return true;
    },
    {
      expected: `a string with at most ${maxLength} characters`,
      toJsonSchema: () => ({ maxLength }),
    },
  );

const SessionId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128));
const RequestId = Schema.String.check(Schema.isMinLength(1), maxStringCharacters(64));

export const WindowDraftAction = Schema.Union([
  Schema.TaggedStruct("openDraft", { observationId: RequestId }),
  Schema.TaggedStruct("fillDraft", {
    observationId: RequestId,
    text: Schema.String.check(
      Schema.isMinLength(1),
      maxStringCharacters(MAX_WINDOW_DRAFT_TEXT_LENGTH),
    ),
  }),
]);
export type WindowDraftAction = typeof WindowDraftAction.Type;

export const MAX_WINDOW_SCROLL_PIXELS = 1200;
export const MAX_WINDOW_IMAGE_COORDINATE = 16_384;
const ImagePixel = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: MAX_WINDOW_IMAGE_COORDINATE }),
);
const ScrollFields = {
  direction: Schema.Literals(["up", "down"]),
  pixels: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_WINDOW_SCROLL_PIXELS })),
} as const;

export const WindowControlAction = Schema.Union([
  Schema.TaggedStruct("key", {
    observationId: RequestId,
    key: Schema.Literals(["Ctrl+K", "Escape"]),
  }),
  Schema.TaggedStruct("scroll", { observationId: RequestId, ...ScrollFields }),
  Schema.TaggedStruct("clickElement", { observationId: RequestId, ref: RequestId }),
  Schema.TaggedStruct("clickPixel", { imageId: RequestId, x: ImagePixel, y: ImagePixel }),
]);
export type WindowControlAction = typeof WindowControlAction.Type;

const DesktopWindowInputAction = Schema.Union([WindowDraftAction, WindowControlAction]);
export type DesktopWindowInputAction = typeof DesktopWindowInputAction.Type;

const WindowPixelTarget = Schema.Struct({
  x: ScreenCoordinate,
  y: ScreenCoordinate,
  contentBounds: WindowPixelBounds,
  elementBounds: WindowPixelBounds,
});

const RendererWindowAction = Schema.Union([
  WindowDraftAction,
  Schema.TaggedStruct("paletteOpen", {}),
  Schema.TaggedStruct("paletteClose", { target: Schema.optionalKey(WindowPixelTarget) }),
  Schema.TaggedStruct("scroll", ScrollFields),
]);

export const DesktopWindowInputRequest = Schema.Struct({
  id: RequestId,
  action: RendererWindowAction,
  draftId: Schema.optionalKey(RequestId),
});
export type DesktopWindowInputRequest = typeof DesktopWindowInputRequest.Type;

export const DesktopWindowInputReply = Schema.Struct({
  id: RequestId,
  draftId: Schema.optionalKey(RequestId),
  controlApplied: Schema.optionalKey(Schema.Boolean),
});
export type DesktopWindowInputReply = typeof DesktopWindowInputReply.Type;

export const WindowElementObservation = Schema.Struct({
  observationId: RequestId,
  elements: Schema.Array(Schema.Struct({ ...WindowElement.fields, ref: RequestId })).check(
    Schema.isMaxLength(maxWindowElements),
  ),
  truncated: Schema.Boolean,
});

const ShareConnection = Schema.Struct({ authSessionId: SessionId, mcpSessionId: SessionId });
export type WindowShareConnection = typeof ShareConnection.Type;

export const DesktopWindowCaptureCommand = Schema.Union([
  Schema.TaggedStruct("capture", {
    requestId: RequestId,
    connection: ShareConnection,
    clientLabel: Schema.String.check(Schema.isMaxLength(160)),
    operation: WindowObservationKind,
  }),
  Schema.TaggedStruct("cancel", { requestId: RequestId }),
  Schema.TaggedStruct("input", {
    requestId: RequestId,
    connection: ShareConnection,
    action: DesktopWindowInputAction,
    expiresAt: Schema.Int,
  }),
  Schema.TaggedStruct("endShare", { connection: ShareConnection }),
  Schema.TaggedStruct("endClient", { authSessionId: SessionId }),
]);
export type DesktopWindowCaptureCommand = typeof DesktopWindowCaptureCommand.Type;

export const DesktopWindowCaptureResult = Schema.Union([
  Schema.TaggedStruct("image", {
    imageId: RequestId,
    png: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(maxBase64Length)),
  }),
  Schema.TaggedStruct("elements", WindowElementObservation.fields),
  Schema.TaggedStruct("approval_required", {
    approvalCode: Schema.String.check(Schema.isPattern(/^[0-9]{6}$/u)),
  }),
  Schema.TaggedStruct("share_ended", {}),
  Schema.TaggedStruct("window_unavailable", {}),
  Schema.TaggedStruct("input_result_unknown", {}),
  Schema.TaggedStruct("capture_unsupported", {}),
  Schema.TaggedStruct("input_approval_required", {
    approvalCode: Schema.String.check(Schema.isPattern(/^[0-9]{6}$/u)),
  }),
  Schema.TaggedStruct("input_background_required", {}),
  Schema.TaggedStruct("observation_stale", {}),
  Schema.TaggedStruct("image_stale", {}),
  Schema.TaggedStruct("control_unavailable", {}),
  Schema.TaggedStruct("control_applied", {}),
  Schema.TaggedStruct("draft_unavailable", {}),
  Schema.TaggedStruct("draft_opened", {}),
  Schema.TaggedStruct("draft_filled", {}),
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
  readonly input: "idle" | "pending" | "active";
  readonly expiresAt: number;
}

export interface DesktopWindowCaptureBridge {
  readonly list: () => Promise<ReadonlyArray<DesktopWindowShare>>;
  readonly approve: (id: string) => Promise<void>;
  readonly stop: (id: string) => Promise<void>;
  readonly approveInput: (id: string) => Promise<void>;
  readonly claimInputAction: (id: string) => number | undefined;
  readonly finishInputAction: (reply: DesktopWindowInputReply) => Promise<void>;
  readonly onInputAction: (listener: (request: DesktopWindowInputRequest) => void) => () => void;
  readonly onChanged: (listener: (shares: ReadonlyArray<DesktopWindowShare>) => void) => () => void;
}
