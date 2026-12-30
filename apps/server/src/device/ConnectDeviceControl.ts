import {
  type ConnectDeviceExchange,
  type ConnectDeviceFrame,
  type ConnectDeviceOperation,
  type ConnectDeviceRequest,
  DeviceToolUnavailableError,
} from "@t3tools/contracts/device";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SecureRandom from "effect/crypto/SecureRandom";

const unavailable = () =>
  new DeviceToolUnavailableError({
    reason:
      "No authorized, visible T3 Connect device in this thread. Ask the user to allow agent control in the Device panel.",
  });

const make = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const listeners = new Map<
    ThreadId,
    { grantId: string; ready: Deferred.Deferred<ConnectDeviceRequest | null> }
  >();
  const pending = new Map<
    ThreadId,
    { grantId: string; requestId: string; result: Deferred.Deferred<ConnectDeviceFrame | null> }
  >();

  const exchange = Effect.fn("ConnectDeviceControl.exchange")(function* (
    input: ConnectDeviceExchange,
  ) {
    const { threadId, grantId, reply } = input;
    const current = pending.get(threadId);
    if (reply && current?.grantId === grantId && current.requestId === reply.requestId) {
      yield* Deferred.succeed(
        current.result,
        reply.frame?.grantId === grantId ? reply.frame : null,
      );
    }
    const ready = yield* Deferred.make<ConnectDeviceRequest | null>();
    const previous = listeners.get(threadId);
    if (previous) return { request: null, conflict: true };
    listeners.set(threadId, { grantId, ready });
    const request = yield* Deferred.await(ready).pipe(
      Effect.timeoutOption("12 seconds"),
      Effect.ensuring(
        Effect.sync(() => {
          if (listeners.get(threadId)?.ready === ready) listeners.delete(threadId);
        }),
      ),
    );
    return { request: Option.getOrNull(request), conflict: false };
  });

  const invoke = Effect.fn("ConnectDeviceControl.invoke")(function* (
    threadId: ThreadId,
    operation: ConnectDeviceOperation,
  ) {
    const result = yield* Deferred.make<ConnectDeviceFrame | null>();
    const requestId = yield* random.uuidV4();
    const listener = listeners.get(threadId);
    if (
      !listener ||
      pending.has(threadId) ||
      (operation.action !== "screen" && listener.grantId !== operation.grantId)
    )
      return yield* unavailable();
    listeners.delete(threadId);
    pending.set(threadId, { grantId: listener.grantId, requestId, result });
    const answer = yield* Deferred.succeed(listener.ready, { requestId, operation }).pipe(
      Effect.andThen(Deferred.await(result)),
      Effect.timeoutOption("8 seconds"),
      Effect.ensuring(Effect.sync(() => pending.delete(threadId))),
    );
    const frame = Option.getOrNull(answer);
    if (!frame)
      return yield* new DeviceToolUnavailableError({
        reason:
          "Device response lost. An input may have been delivered. Check the screen before doing anything else.",
      });
    return frame;
  });
  return { exchange, invoke };
});
export class ConnectDeviceControl extends Context.Service<
  ConnectDeviceControl,
  Effect.Success<typeof make>
>()("t3/device/ConnectDeviceControl") {}
export const layer = Layer.effect(ConnectDeviceControl, make).pipe(Layer.provide(NodeCrypto.layer));
