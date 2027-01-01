import { AuthPreviewOperateScope } from "@t3tools/contracts/auth";
import {
  CHROME_EXTENSION_INCOMPATIBLE_CLOSE_CODE,
  CHROME_EXTENSION_PROTOCOL_VERSION,
  CHROME_EXTENSION_REPLACED_CLOSE_CODE,
  CHROME_EXTENSION_ROUTE,
} from "@t3tools/contracts/chromeExtensionProtocol";
import {
  ChromeExtensionMessage,
  ChromeExtensionServerMessage,
  type ChromeExtensionStatus,
} from "@t3tools/contracts/chromeExtension";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Socket from "effect/socket/Socket";

import packageJson from "../../package.json" with { type: "json" };
import { authenticateMediaRequest, failEnvironmentInternal } from "../auth/http.ts";
import { CHROME_EXTENSION_SUBJECT } from "../persistence/AuthPairingLinks.ts";
import * as SessionStore from "../auth/SessionStore.ts";

const decodeMessage = Schema.decodeUnknownOption(Schema.fromJsonString(ChromeExtensionMessage));
const encodeServerMessage = Schema.encodeSync(Schema.fromJsonString(ChromeExtensionServerMessage));

export class ChromeExtensionChannel extends Context.Service<
  ChromeExtensionChannel,
  {
    readonly status: Stream.Stream<ChromeExtensionStatus>;
    readonly serve: (socket: Socket.Socket) => Effect.Effect<void, Socket.SocketError, Scope.Scope>;
  }
>()("t3/preview/ChromeExtensionChannel") {}

const make = Effect.gen(function* () {
  const current = yield* SubscriptionRef.make<{
    readonly status: ChromeExtensionStatus;
    readonly replace?: Effect.Effect<void>;
  }>({ status: { state: "disconnected" as const } });

  const serve = Effect.fn("ChromeExtensionChannel.serve")(function* (socket: Socket.Socket) {
    const writer = yield* socket.writer;
    const reader = yield* socket.reader;
    const inbound = yield* Queue.bounded<ChromeExtensionMessage>(1);
    const decoder = new TextDecoder();
    yield* reader.pull.pipe(
      Effect.flatMap((frames) =>
        Effect.forEach(
          frames,
          (frame) => {
            const decoded = decodeMessage(
              typeof frame === "string" ? frame : decoder.decode(frame),
            );
            return Option.isSome(decoded) ? Queue.offer(inbound, decoded.value) : Effect.void;
          },
          { discard: true },
        ),
      ),
      Effect.forever,
      Effect.ensuring(Queue.shutdown(inbound)),
      Effect.forkScoped,
    );
    const first = yield* Queue.take(inbound).pipe(
      Effect.option,
      Effect.timeoutOption("10 seconds"),
    );
    const hello = Option.getOrUndefined(Option.flatten(first));
    if (hello?.type !== "hello") return;
    if (hello.protocolVersion !== CHROME_EXTENSION_PROTOCOL_VERSION) {
      yield* SubscriptionRef.update(current, (state) =>
        state.replace
          ? state
          : {
              status: {
                state: "incompatible" as const,
                extensionVersion: hello.extensionVersion,
                extensionProtocolVersion: hello.protocolVersion,
                serverProtocolVersion: CHROME_EXTENSION_PROTOCOL_VERSION,
              },
            },
      );
      yield* writer.write(
        new Socket.CloseEvent(CHROME_EXTENSION_INCOMPATIBLE_CLOSE_CODE, "protocol mismatch"),
      );
      return;
    }
    const connection = {
      replace: writer
        .write(new Socket.CloseEvent(CHROME_EXTENSION_REPLACED_CLOSE_CODE, "replaced"))
        .pipe(Effect.ignore),
      status: {
        state: "connected" as const,
        extensionVersion: hello.extensionVersion,
        browser: hello.browser,
        connectedAt: DateTime.formatIso(yield* DateTime.now),
      },
    };
    const previous = yield* Effect.acquireRelease(
      SubscriptionRef.getAndSet(current, connection),
      () =>
        SubscriptionRef.update(current, (state) =>
          state === connection ? { status: { state: "disconnected" as const } } : state,
        ),
    );
    if (previous.replace) yield* previous.replace;
    yield* writer.write(
      encodeServerMessage({
        type: "welcome",
        protocolVersion: CHROME_EXTENSION_PROTOCOL_VERSION,
        serverVersion: packageJson.version,
      }),
    );
    yield* Stream.fromQueue(inbound).pipe(Stream.runDrain);
  });

  return ChromeExtensionChannel.of({
    status: SubscriptionRef.changes(current).pipe(
      Stream.map((state) => state.status),
      Stream.changes,
    ),
    serve,
  });
});

export const layer = Layer.effect(ChromeExtensionChannel, make);

// Request middleware owns tracing, including this long-lived socket.
const handler = Effect.fnUntraced(function* (channel: ChromeExtensionChannel["Service"]) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (request.headers.upgrade?.toLowerCase() !== "websocket")
    return HttpServerResponse.text("Not Found", { status: 404 });
  const session = yield* authenticateMediaRequest(AuthPreviewOperateScope);
  if (session.subject !== CHROME_EXTENSION_SUBJECT)
    return HttpServerResponse.empty({ status: 403 });
  const sessions = yield* SessionStore.SessionStore;
  const socket = yield* request.upgrade;
  return yield* Effect.raceFirst(
    channel.serve(socket).pipe(Effect.scoped, Effect.as(HttpServerResponse.empty())),
    sessions.awaitInvalidation(session.sessionId).pipe(
      Effect.as(HttpServerResponse.empty()),
      Effect.catchTags({
        SessionCredentialVerificationError: (error) =>
          failEnvironmentInternal("internal_error", error),
      }),
    ),
  ).pipe(Effect.orElseSucceed(() => HttpServerResponse.empty()));
});

export const routeLayer = HttpRouter.use((router) =>
  ChromeExtensionChannel.pipe(
    Effect.flatMap((channel) => router.add("GET", CHROME_EXTENSION_ROUTE, handler(channel))),
  ),
);
