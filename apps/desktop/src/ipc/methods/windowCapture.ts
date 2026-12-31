import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { DesktopWindowInputReply } from "@t3tools/contracts/desktopWindowCapture";

import * as DesktopWindowCapture from "../../windowCapture/DesktopWindowCapture.ts";
import type { DesktopIpcInvokeEvent, DesktopIpcSyncEvent } from "../DesktopIpc.ts";
import {
  WINDOW_CAPTURE_APPROVE_CHANNEL,
  WINDOW_CAPTURE_LIST_CHANNEL,
  WINDOW_CAPTURE_STOP_CHANNEL,
  WINDOW_INPUT_APPROVE_CHANNEL,
  WINDOW_INPUT_CLAIM_CHANNEL,
  WINDOW_INPUT_FINISH_CHANNEL,
} from "../channels.ts";

const shareId = Schema.decodeUnknownSync(Schema.String.check(Schema.isUUID()));
const inputRequestId = Schema.decodeUnknownOption(Schema.String.check(Schema.isUUID()));
const decodeInputReply = Schema.decodeUnknownSync(DesktopWindowInputReply);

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

export const approveWindowInput = {
  channel: WINDOW_INPUT_APPROVE_CHANNEL,
  handler: Effect.fn("desktop.ipc.approveWindowInput")(function* (
    raw: unknown,
    event?: DesktopIpcInvokeEvent,
  ) {
    const service = yield* Effect.serviceOption(DesktopWindowCapture.DesktopWindowCapture);
    if (Option.isSome(service) && event)
      yield* service.value.approveInput(shareId(raw), event.sender.id);
  }),
};

export const claimInputAction = {
  channel: WINDOW_INPUT_CLAIM_CHANNEL,
  handler: Effect.fn("desktop.ipc.claimInputAction")(function* (
    raw: unknown,
    event?: DesktopIpcSyncEvent,
  ) {
    const id = inputRequestId(raw);
    const service = yield* Effect.serviceOption(DesktopWindowCapture.DesktopWindowCapture);
    return Option.isSome(service) && Option.isSome(id) && event
      ? yield* service.value.claimInputAction(id.value, event.sender.id)
      : undefined;
  }),
};

export const finishInputAction = {
  channel: WINDOW_INPUT_FINISH_CHANNEL,
  handler: Effect.fn("desktop.ipc.finishInputAction")(function* (
    raw: unknown,
    event?: DesktopIpcInvokeEvent,
  ) {
    const service = yield* Effect.serviceOption(DesktopWindowCapture.DesktopWindowCapture);
    if (Option.isSome(service) && event)
      yield* service.value.finishInputAction(decodeInputReply(raw), event.sender.id);
  }),
};
