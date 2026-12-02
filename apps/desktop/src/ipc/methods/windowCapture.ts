import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as DesktopWindowCapture from "../../windowCapture/DesktopWindowCapture.ts";
import type { DesktopIpcInvokeEvent } from "../DesktopIpc.ts";
import {
  WINDOW_CAPTURE_APPROVE_CHANNEL,
  WINDOW_CAPTURE_LIST_CHANNEL,
  WINDOW_CAPTURE_STOP_CHANNEL,
} from "../channels.ts";

const shareId = Schema.decodeUnknownSync(Schema.String.check(Schema.isUUID()));

export const listWindowShares = {
  channel: WINDOW_CAPTURE_LIST_CHANNEL,
  handler: Effect.fn("desktop.ipc.listWindowShares")(function* (
    _raw: unknown,
    event?: DesktopIpcInvokeEvent,
  ) {
    const service = yield* Effect.serviceOption(DesktopWindowCapture.DesktopWindowCapture);
    return Option.isSome(service) && event ? yield* service.value.list(event.sender.id) : [];
  }),
};

export const approveWindowShare = {
  channel: WINDOW_CAPTURE_APPROVE_CHANNEL,
  handler: Effect.fn("desktop.ipc.approveWindowShare")(function* (
    raw: unknown,
    event?: DesktopIpcInvokeEvent,
  ) {
    const service = yield* Effect.serviceOption(DesktopWindowCapture.DesktopWindowCapture);
    if (Option.isSome(service) && event)
      yield* service.value.approve(shareId(raw), event.sender.id);
  }),
};

export const stopWindowShare = {
  channel: WINDOW_CAPTURE_STOP_CHANNEL,
  handler: Effect.fn("desktop.ipc.stopWindowShare")(function* (
    raw: unknown,
    event?: DesktopIpcInvokeEvent,
  ) {
    const service = yield* Effect.serviceOption(DesktopWindowCapture.DesktopWindowCapture);
    if (Option.isSome(service) && event) yield* service.value.stop(shareId(raw), event.sender.id);
  }),
};
