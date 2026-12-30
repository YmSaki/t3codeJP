// oxlint-disable effecttsgo/node-builtin-import -- The desktop backend inherits its two private pipes.
import * as NodeStream from "@effect/platform-node/NodeStream";
import {
  DesktopWindowCaptureResponse,
  WINDOW_INPUT_RESULT_GRACE_MS,
  type DesktopWindowCaptureCommand,
  type DesktopWindowCaptureResult,
  type DesktopWindowInputAction,
  type WindowObservationKind,
  type WindowShareConnection,
} from "@t3tools/contracts/desktopWindowCapture";
import * as Context from "effect/Context";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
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
const unknownInputResult = { _tag: "input_result_unknown" } as const;
const ended = { _tag: "share_ended" } as const;
const requestTimeoutMillis = 7_000;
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

const openPipes = Effect.fn("DesktopWindowCaptureChannel.openPipes")(function* (
  input: number,
  control: number,
) {
  const stream = yield* Effect.acquireRelease(
    Effect.sync(() => new NodeNet.Socket({ fd: input, readable: true, writable: false })),
    (socket) => Effect.sync(() => socket.destroy()),
  );
  return {
    responses: NodeStream.fromReadable<Uint8Array, Error>({
      evaluate: () => stream,
      closeOnDone: true,
      onError: (cause) =>
        cause instanceof Error ? cause : new Error("Desktop window capture pipe closed"),
    }).pipe(Stream.decodeText(), Stream.splitLines),
    write: (command: DesktopWindowCaptureCommand) =>
      writeAllToFileDescriptor(control, Buffer.from(JSON.stringify(command) + "\n")),
  };
});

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

  return yield* makeWithPipe(yield* openPipes(input, control));
});

export const makeWithPipe = Effect.fn("DesktopWindowCaptureChannel.makeWithPipe")(function* (
  pipe: Effect.Success<ReturnType<typeof openPipes>>,
) {
  const sessions = yield* SessionStore.SessionStore;
  const writes = yield* Semaphore.make(1);
  let connected = true;
  type PendingRequest = {
    readonly connection: WindowShareConnection;
    readonly operation: "capture" | "input";
    readonly response: Deferred.Deferred<DesktopWindowCaptureResult>;
  };
  const pending = new Map<string, PendingRequest>();
  const post = (command: DesktopWindowCaptureCommand) =>
    writes
      .withPermits(1)(pipe.write(command))
      .pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
  const cancelPending = Effect.fn("DesktopWindowCaptureChannel.cancelPending")(function* (
    matches: (entry: PendingRequest) => boolean,
    result: DesktopWindowCaptureResult,
  ) {
    for (const [id, entry] of pending) {
      if (!matches(entry)) continue;
      pending.delete(id);
      yield* Deferred.succeed(
        entry.response,
        entry.operation === "input" && result._tag === "window_unavailable"
          ? unknownInputResult
          : result,
      );
    }
  });
  yield* pipe.responses.pipe(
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
        yield* cancelPending(
          (entry) =>
            entry.operation === "capture" && entry.connection.authSessionId === change.sessionId,
          ended,
        );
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
    pending.set(requestId, { connection, operation: command._tag, response });
    const missingResult = command._tag === "input" ? unknownInputResult : unavailable;
    const responseTimeout =
      requestTimeoutMillis + (command._tag === "input" ? WINDOW_INPUT_RESULT_GRACE_MS : 0);
    const wait = Effect.gen(function* () {
      if (!(yield* post(command))) {
        return missingResult;
      }
      return yield* Deferred.await(response);
    });
    return yield* wait.pipe(
      Effect.timeoutOption(Duration.millis(responseTimeout)),
      Effect.flatMap(
        Option.match({
          onSome: Effect.succeed,
          onNone: () => post({ _tag: "cancel", requestId }).pipe(Effect.as(missingResult)),
        }),
      ),
      Effect.onInterrupt(() => post({ _tag: "cancel", requestId }).pipe(Effect.asVoid)),
      Effect.ensuring(
        Effect.sync(() => pending.delete(requestId)).pipe(
          Effect.andThen(Deferred.succeed(response, missingResult)),
        ),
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
    input: Effect.fn("DesktopWindowCaptureChannel.input")(function* (connection, action) {
      const now = yield* Clock.currentTimeMillis;
      return yield* request({
        _tag: "input",
        requestId: NodeCrypto.randomUUID(),
        connection,
        action,
        expiresAt: now + requestTimeoutMillis,
      });
    }),
    endShare: Effect.fn("DesktopWindowCaptureChannel.endShare")(function* (connection) {
      const matches = (entry: PendingRequest) =>
        entry.connection.authSessionId === connection.authSessionId &&
        entry.connection.mcpSessionId === connection.mcpSessionId;
      const inputs = [...pending.values()].filter(
        (entry) => entry.operation === "input" && matches(entry),
      );
      yield* cancelPending((entry) => entry.operation === "capture" && matches(entry), ended);
      if (!(yield* post({ _tag: "endShare", connection }))) {
        return yield* cancelPending(matches, unavailable);
      }
      // An input that committed first must report its result before DELETE returns.
      yield* Effect.forEach(inputs, (entry) => Deferred.await(entry.response), {
        discard: true,
      });
    }),
  });
});

export const layer = Layer.effect(DesktopWindowCaptureChannel, make);
