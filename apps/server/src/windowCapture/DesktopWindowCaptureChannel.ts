// @effect-diagnostics nodeBuiltinImport:off -- The desktop backend inherits its two private pipes.
import * as NodeStream from "@effect/platform-node/NodeStream";
import {
  DesktopWindowCaptureResponse,
  type DesktopWindowCaptureCommand,
  type DesktopWindowCaptureResult,
  type DesktopWindowInputAction,
  type WindowObservationKind,
  type WindowShareConnection,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as NodeCrypto from "node:crypto";
import * as NodeNet from "node:net";

import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import { writeAllToFileDescriptor } from "../resourceTelemetry/DesktopTelemetryReceiver.ts";

const unavailable = { _tag: "window_unavailable" } as const;
const ended = { _tag: "share_ended" } as const;
const decodeResponse = Schema.decodeUnknownOption(
  Schema.fromJsonString(DesktopWindowCaptureResponse),
);

export class DesktopWindowCaptureChannel extends Context.Service<
  DesktopWindowCaptureChannel,
  {
    readonly available: boolean;
    readonly capture: (
      connection: WindowShareConnection,
      clientLabel: string,
      operation: WindowObservationKind,
    ) => Effect.Effect<DesktopWindowCaptureResult>;
    readonly input: (
      connection: WindowShareConnection,
      action: DesktopWindowInputAction,
    ) => Effect.Effect<DesktopWindowCaptureResult>;
    readonly endShare: (connection: WindowShareConnection) => Effect.Effect<void>;
  }
>()("t3/windowCapture/DesktopWindowCaptureChannel") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const input = config.desktopWindowCaptureFd;
  const control = config.desktopWindowCaptureControlFd;
  if (
    config.mode !== "desktop" ||
    input === undefined ||
    control === undefined ||
    input === control
  ) {
    return DesktopWindowCaptureChannel.of({
      available: false,
      capture: Effect.fn("DesktopWindowCaptureChannel.captureDisabled")(() =>
        Effect.succeed(unavailable),
      ),
      input: Effect.fn("DesktopWindowCaptureChannel.inputDisabled")(() =>
        Effect.succeed(unavailable),
      ),
      endShare: Effect.fn("DesktopWindowCaptureChannel.endShareDisabled")(() => Effect.void),
    });
  }

  const sessions = yield* SessionStore.SessionStore;
  const writes = yield* Semaphore.make(1);
  let connected = true;
  const pending = new Map<
    string,
    {
      readonly connection: WindowShareConnection;
      readonly response: Deferred.Deferred<DesktopWindowCaptureResult>;
    }
  >();
  const post = (command: DesktopWindowCaptureCommand) =>
    writes
      .withPermits(1)(
        writeAllToFileDescriptor(control, Buffer.from(JSON.stringify(command) + "\n")),
      )
      .pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
  const cancelPending = Effect.fn("DesktopWindowCaptureChannel.cancelPending")(function* (
    matches: (connection: WindowShareConnection) => boolean,
    result: DesktopWindowCaptureResult,
  ) {
    for (const [id, entry] of pending) {
      if (!matches(entry.connection)) continue;
      pending.delete(id);
      yield* Deferred.succeed(entry.response, result);
    }
  });
  const stream = yield* Effect.acquireRelease(
    Effect.sync(() => new NodeNet.Socket({ fd: input, readable: true, writable: false })),
    (socket) => Effect.sync(() => socket.destroy()),
  );
  yield* NodeStream.fromReadable<Uint8Array, Error>({
    evaluate: () => stream,
    closeOnDone: true,
    onError: (cause) =>
      cause instanceof Error ? cause : new Error("Desktop window capture pipe closed"),
  }).pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.runForEach((line) =>
      Effect.gen(function* () {
        const response = decodeResponse(line);
        if (Option.isNone(response)) return;
        const waiting = pending.get(response.value.requestId);
        if (waiting) yield* Deferred.succeed(waiting.response, response.value.result);
      }),
    ),
    Effect.ignore,
    Effect.ensuring(
      Effect.gen(function* () {
        connected = false;
        yield* cancelPending(() => true, unavailable);
      }),
    ),
    Effect.forkScoped,
  );
  yield* sessions.streamChanges.pipe(
    Stream.runForEach((change) =>
      Effect.gen(function* () {
        if (change.type !== "clientRemoved") return;
        yield* cancelPending((entry) => entry.authSessionId === change.sessionId, ended);
        yield* post({ _tag: "endClient", authSessionId: change.sessionId });
      }),
    ),
    Effect.forkScoped,
  );

  const request = Effect.fn("DesktopWindowCaptureChannel.request")(function* (
    command: Extract<DesktopWindowCaptureCommand, { _tag: "capture" | "input" }>,
  ) {
    if (!connected || pending.size >= 8) return unavailable;
    const { requestId, connection } = command;
    const response = yield* Deferred.make<DesktopWindowCaptureResult>();
    pending.set(requestId, { connection, response });
    const wait = Effect.gen(function* () {
      if (!(yield* post(command))) {
        return unavailable;
      }
      return yield* Deferred.await(response);
    });
    return yield* wait.pipe(
      Effect.timeoutOption("7 seconds"),
      Effect.flatMap(
        Option.match({
          onSome: Effect.succeed,
          onNone: () => post({ _tag: "cancel", requestId }).pipe(Effect.as(unavailable)),
        }),
      ),
      Effect.onInterrupt(() => post({ _tag: "cancel", requestId }).pipe(Effect.asVoid)),
      Effect.ensuring(
        Effect.sync(() => {
          pending.delete(requestId);
        }),
      ),
    );
  });
  return DesktopWindowCaptureChannel.of({
    available: true,
    capture: Effect.fn("DesktopWindowCaptureChannel.capture")(
      (connection, clientLabel, operation) =>
        request({
          _tag: "capture",
          requestId: NodeCrypto.randomUUID(),
          connection,
          clientLabel,
          operation,
        }),
    ),
    input: Effect.fn("DesktopWindowCaptureChannel.input")((connection, action) =>
      request({ _tag: "input", requestId: NodeCrypto.randomUUID(), connection, action }),
    ),
    endShare: Effect.fn("DesktopWindowCaptureChannel.endShare")(function* (connection) {
      yield* cancelPending(
        (entry) =>
          entry.authSessionId === connection.authSessionId &&
          entry.mcpSessionId === connection.mcpSessionId,
        ended,
      );
      yield* post({ _tag: "endShare", connection });
    }),
  });
});

export const layer = Layer.effect(DesktopWindowCaptureChannel, make);
