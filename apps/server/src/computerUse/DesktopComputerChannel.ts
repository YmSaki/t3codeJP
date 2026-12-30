// oxlint-disable effecttsgo/node-builtin-import -- Reads the desktop's Computer Use replies from a bootstrap fd.
/** Computer Use runs in the desktop app, which owns the bundled Cua Driver; this relays tool calls over bootstrap fds. */
import * as NodeStream from "@effect/platform-node/NodeStream";
import {
  DesktopComputerCommand,
  DesktopComputerEvent,
  type ComputerUseToolResult,
  type DesktopComputerCommand as DesktopComputerCommandType,
} from "@t3tools/contracts/desktopComputer";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Ndjson from "effect/encoding/Ndjson";
import * as NodeCrypto from "node:crypto";
import * as NodeNet from "node:net";

import * as ServerConfig from "../config.ts";
import { writeAllToFileDescriptor } from "../resourceTelemetry/DesktopTelemetryReceiver.ts";

const decodeEvent = Schema.decodeUnknownEffect(DesktopComputerEvent);
const encodeCommand = Schema.encodeEffect(Schema.fromJsonString(DesktopComputerCommand));

// Covers a foreground step: up to 5 s of idle wait plus its 60 s cap, on top of the driver's own work.
const CALL_TIMEOUT = Duration.seconds(120);

export const errorResult = (text: string): ComputerUseToolResult => ({
  isError: true,
  content: [{ type: "text", text }],
});

const UNAVAILABLE =
  "Computer Use is off. The user can turn it on in the T3CodeJP desktop app under Settings → Computer Use.";

export class DesktopComputerChannel extends Context.Service<
  DesktopComputerChannel,
  {
    /** Read synchronously while listing MCP tools for each request. */
    readonly enabled: () => boolean;
    readonly changes: Stream.Stream<boolean>;
    readonly listTools: (
      names: ReadonlyArray<string> | undefined,
    ) => Effect.Effect<ComputerUseToolResult>;
    readonly call: (input: {
      readonly threadId: string;
      readonly tool: string;
      readonly arguments: Readonly<Record<string, unknown>>;
    }) => Effect.Effect<ComputerUseToolResult>;
  }
>()("t3/computerUse/DesktopComputerChannel") {}

const refuseUnavailable = Effect.sync(() => errorResult(UNAVAILABLE));

const unavailable = DesktopComputerChannel.of({
  enabled: () => false,
  changes: Stream.empty,
  listTools: Effect.fn("DesktopComputerChannel.listTools")(() => refuseUnavailable),
  call: Effect.fn("DesktopComputerChannel.call")(() => refuseUnavailable),
});

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const inputFd = config.desktopComputerFd;
  const controlFd = config.desktopComputerControlFd;
  if (inputFd === undefined || controlFd === undefined) return unavailable;

  let enabled = false;
  const changes = yield* PubSub.unbounded<boolean>();
  const pending = new Map<string, Deferred.Deferred<ComputerUseToolResult>>();
  const writeLock = yield* Semaphore.make(1);

  const send = (message: DesktopComputerCommandType) =>
    writeLock.withPermits(1)(
      encodeCommand(message).pipe(
        Effect.flatMap((line) => writeAllToFileDescriptor(controlFd, Buffer.from(`${line}\n`))),
      ),
    );

  const closeChannel = Effect.gen(function* () {
    enabled = false;
    yield* PubSub.publish(changes, false);
    for (const deferred of pending.values()) {
      yield* Deferred.succeed(deferred, errorResult("The desktop app stopped Computer Use."));
    }
    pending.clear();
  });

  const readable = yield* Effect.acquireRelease(
    Effect.sync(() => new NodeNet.Socket({ fd: inputFd, readable: true, writable: false })),
    (stream) => Effect.sync(() => stream.destroy()),
  );
  yield* NodeStream.fromReadable<Uint8Array, Error>({
    evaluate: () => readable,
    closeOnDone: true,
    onError: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  }).pipe(
    Stream.pipeThroughChannel(Ndjson.decode({ ignoreEmptyLines: true })),
    Stream.mapEffect((value) => decodeEvent(value).pipe(Effect.option)),
    Stream.runForEach((decoded) => {
      if (Option.isNone(decoded)) return Effect.void;
      const event = decoded.value;
      switch (event.type) {
        case "state":
          if (enabled === event.enabled) return Effect.void;
          enabled = event.enabled;
          return PubSub.publish(changes, enabled);
        case "result": {
          const deferred = pending.get(event.id);
          pending.delete(event.id);
          return deferred ? Deferred.succeed(deferred, event.result) : Effect.void;
        }
      }
    }),
    Effect.catchCause((cause) => Effect.logWarning("desktop computer channel stopped", { cause })),
    Effect.ensuring(closeChannel),
    Effect.forkScoped,
  );

  const request = Effect.fn("DesktopComputerChannel.request")(function* (
    command: (id: string) => DesktopComputerCommandType,
  ) {
    if (!enabled) return errorResult(UNAVAILABLE);
    const id = NodeCrypto.randomUUID();
    const deferred = yield* Deferred.make<ComputerUseToolResult>();
    pending.set(id, deferred);
    return yield* send(command(id)).pipe(
      Effect.andThen(Deferred.await(deferred)),
      Effect.timeoutOption(CALL_TIMEOUT),
      Effect.map(Option.getOrElse(() => errorResult("Computer Use did not answer in time."))),
      Effect.orElseSucceed(() => errorResult("Could not reach the desktop app.")),
      Effect.onExit(() => {
        if (!pending.has(id)) return Effect.void;
        pending.delete(id);
        return send({ type: "cancel", id }).pipe(Effect.ignore);
      }),
    );
  });

  return DesktopComputerChannel.of({
    enabled: () => enabled,
    changes: Stream.fromPubSub(changes),
    listTools: Effect.fn("DesktopComputerChannel.listTools")(function* (names) {
      return yield* request((id) => ({
        type: "listTools",
        id,
        ...(names === undefined ? {} : { names: [...names] }),
      }));
    }),
    call: Effect.fn("DesktopComputerChannel.call")(function* ({ threadId, tool, arguments: args }) {
      return yield* request((id) => ({ type: "call", id, threadId, tool, arguments: { ...args } }));
    }),
  });
});

export const layer = Layer.effect(DesktopComputerChannel, make);
