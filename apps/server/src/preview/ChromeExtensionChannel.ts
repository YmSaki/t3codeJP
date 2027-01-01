import type { MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Deferred from "effect/Deferred";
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
  type ChromeExtensionAction,
  type ChromeExtensionControl,
  type ChromeExtensionStatus,
} from "@t3tools/contracts/chromeExtension";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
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

type ActionResult = "loading" | "ready" | "failed";
type Pending = {
  readonly action: ChromeExtensionAction;
  readonly threadId: ThreadId;
  readonly decision: Deferred.Deferred<boolean>;
  readonly result: Deferred.Deferred<ActionResult>;
  readonly approved?: boolean;
  readonly sent?: boolean;
};
interface Browser {
  readonly id: string;
  readonly replace: Effect.Effect<void>;
  readonly send: (action: ChromeExtensionAction) => Effect.Effect<void, Socket.SocketError>;
}
interface LocalTurn {
  readonly runId: RunId;
  readonly messageId: MessageId;
  readonly tab?: Pick<ChromeExtensionAction, "tabKey" | "url">;
}
interface State {
  readonly status: ChromeExtensionStatus;
  readonly browser?: Browser;
  readonly owner?: symbol;
  readonly turns?: ReadonlyMap<ThreadId, LocalTurn>;
  readonly pending?: Pending | undefined;
}

export interface LocalClient {
  readonly status: Stream.Stream<ChromeExtensionStatus>;
  readonly control: (input: ChromeExtensionControl) => Effect.Effect<boolean>;
  readonly sent: (threadId: ThreadId, messageId: MessageId, runId: RunId) => Effect.Effect<void>;
  readonly disconnect: Effect.Effect<void>;
}

export interface ChromeRequest {
  readonly runId: RunId;
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly action: "open" | "status";
  readonly url?: string | undefined;
  readonly stillActive: Effect.Effect<boolean>;
}

function webPage(raw: string | undefined) {
  if (!raw || raw.length > 4096 || /[\u0000-\u001f\u007f]/u.test(raw)) return;
  const url = URL.parse(raw);
  if (
    !url ||
    !["https:", "http:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.href.length > 4096
  )
    return;
  return url.href;
}

const cancel = (pending: Pending | undefined) =>
  pending
    ? Effect.andThen(
        Deferred.succeed(pending.decision, false),
        Deferred.succeed(pending.result, "failed"),
      )
    : Effect.void;

export class ChromeExtensionChannel extends Context.Service<
  ChromeExtensionChannel,
  {
    readonly status: Stream.Stream<ChromeExtensionStatus>;
    readonly localClient: () => LocalClient;
    readonly perform: (request: ChromeRequest) => Effect.Effect<ActionResult>;
    readonly serve: (socket: Socket.Socket) => Effect.Effect<void, Socket.SocketError, Scope.Scope>;
  }
>()("t3/preview/ChromeExtensionChannel") {}

const make = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const current = yield* SubscriptionRef.make<State>({ status: { state: "disconnected" } });

  const localClient = (): LocalClient => {
    const owner = Symbol();
    const status = SubscriptionRef.changes(current).pipe(
      Stream.map((state): ChromeExtensionStatus => {
        if (
          state.status.state !== "connected" ||
          !state.browser ||
          (state.owner && state.owner !== owner)
        )
          return state.status;
        const pending = state.pending;
        return {
          ...state.status,
          control: {
            connectionId: state.browser.id,
            enabled: state.owner === owner,
            ...(pending && !pending.approved
              ? {
                  pending: {
                    requestId: pending.action.requestId,
                    threadId: pending.threadId,
                    action: pending.action.type,
                    url: pending.action.url,
                  },
                }
              : {}),
          },
        };
      }),
      Stream.changes,
    );
    const clear = (state: State): State => ({
      status: state.status,
      ...(state.browser && { browser: state.browser }),
    });
    const disconnect = SubscriptionRef.updateEffect(current, (state) =>
      state.owner === owner
        ? cancel(state.pending).pipe(Effect.as(clear(state)))
        : Effect.succeed(state),
    );
    const control = Effect.fn("ChromeExtensionChannel.control")(function* (
      input: ChromeExtensionControl,
    ) {
      return yield* SubscriptionRef.modifyEffect(current, (state) =>
        Effect.gen(function* () {
          if (state.browser?.id !== input.connectionId || (state.owner && state.owner !== owner))
            return [false, state] as const;
          if (input.action === "enable") return [true, { ...state, owner }] as const;
          if (state.owner !== owner) return [false, state] as const;
          if (input.action === "disable") {
            yield* cancel(state.pending);
            return [true, clear(state)] as const;
          }
          const pending = state.pending;
          if (
            !("requestId" in input) ||
            !pending ||
            pending.approved ||
            pending.action.requestId !== input.requestId
          )
            return [false, state] as const;
          const approved = input.action === "allow";
          const answered = yield* Deferred.succeed(pending.decision, approved);
          return [
            answered,
            {
              ...state,
              pending: approved && answered ? { ...pending, approved: true } : undefined,
            },
          ] as const;
        }),
      );
    });
    const sent = Effect.fn("ChromeExtensionChannel.sent")(function* (
      threadId: ThreadId,
      messageId: MessageId,
      runId: RunId,
    ) {
      if ((yield* SubscriptionRef.get(current)).owner !== owner) return;
      yield* SubscriptionRef.updateEffect(current, (state) =>
        Effect.gen(function* () {
          if (state.owner !== owner) return state;
          const turns = new Map(state.turns);

          turns.delete(threadId);
          turns.set(threadId, { runId, messageId });
          if (turns.size > 128) turns.delete(turns.keys().next().value!);
          if (
            state.pending &&
            (state.pending.threadId === threadId || !turns.has(state.pending.threadId))
          ) {
            yield* cancel(state.pending);
            return { ...state, turns, pending: undefined };
          }
          return { ...state, turns };
        }),
      );
    });
    return { status, control, sent, disconnect };
  };

  const perform = Effect.fn("ChromeExtensionChannel.perform")(function* (request: ChromeRequest) {
    const { threadId, messageId } = request;
    const state = yield* SubscriptionRef.get(current);
    const turn = state.turns?.get(threadId);
    if (
      !state.owner ||
      !state.browser ||
      state.pending ||
      turn?.messageId !== messageId ||
      turn.runId !== request.runId
    )
      return "failed" as const;
    const url = request.action === "open" ? webPage(request.url) : turn.tab?.url;
    if (!url || !(yield* request.stillActive)) return "failed" as const;
    const requestId = yield* random.uuidV4();
    const action: ChromeExtensionAction = {
      type: request.action,
      url,
      requestId,
      tabKey: request.action === "open" ? yield* random.uuidV4() : turn.tab!.tabKey,
    };
    const decision = yield* Deferred.make<boolean>();
    const result = yield* Deferred.make<ActionResult>();
    const pending: Pending = { threadId, action, decision, result };
    const run = Effect.gen(function* () {
      const reserved = yield* SubscriptionRef.modify(current, (s) =>
        s === state ? ([true, { ...s, pending }] as const) : ([false, s] as const),
      );
      if (!reserved || !(yield* Deferred.await(decision)) || !(yield* request.stillActive))
        return "failed" as const;
      const sent = yield* SubscriptionRef.modifyEffect(current, (s) =>
        Effect.gen(function* () {
          if (
            !s.browser ||
            s.pending?.action !== action ||
            !s.pending.approved ||
            s.turns?.get(threadId) !== turn
          )
            return [false, s] as const;
          yield* s.browser.send(action);
          return [true, { ...s, pending: { ...s.pending, sent: true } }] as const;
        }),
      );
      if (!sent) return "failed" as const;
      const outcome = yield* Deferred.await(result);
      if (outcome === "failed" || !(yield* request.stillActive)) return "failed" as const;
      return yield* SubscriptionRef.modify(current, (s) => {
        if (s.pending?.action !== action) return ["failed" as const, s] as const;
        const turns = new Map(s.turns);
        turns.set(threadId, {
          messageId,
          runId: request.runId,
          tab: { url, tabKey: action.tabKey },
        });
        return [outcome, { ...s, turns, pending: undefined }] as const;
      });
    });
    return yield* run.pipe(
      Effect.timeout("60 seconds"),
      Effect.orElseSucceed(() => "failed" as const),
      Effect.ensuring(
        SubscriptionRef.update(current, (s) =>
          s.pending?.action === action ? { ...s, pending: undefined } : s,
        ),
      ),
    );
  });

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
        state.browser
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
    const browser: Browser = {
      id: yield* random.uuidV4(),
      send: (action) => writer.write(encodeServerMessage(action)),
      replace: writer
        .write(new Socket.CloseEvent(CHROME_EXTENSION_REPLACED_CLOSE_CODE, "replaced"))
        .pipe(Effect.ignore),
    };
    const connection: State = {
      browser,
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
        SubscriptionRef.updateEffect(current, (state) =>
          state.browser === browser
            ? cancel(state.pending).pipe(Effect.as({ status: { state: "disconnected" as const } }))
            : Effect.succeed(state),
        ),
    );
    yield* cancel(previous.pending);
    if (previous.browser) yield* previous.browser.replace;
    yield* writer.write(
      encodeServerMessage({
        type: "welcome",
        protocolVersion: CHROME_EXTENSION_PROTOCOL_VERSION,
        serverVersion: packageJson.version,
      }),
    );
    yield* Stream.fromQueue(inbound).pipe(
      Stream.runForEach((message) =>
        Effect.gen(function* () {
          if (message.type !== "result") return;
          // A fast reply can arrive while the writer is still publishing the sent flag.
          const state = yield* SubscriptionRef.modify(current, (s) => [s, s] as const);
          const pending = state.pending;
          if (
            state.browser === browser &&
            pending?.sent &&
            message.requestId === pending.action.requestId
          )
            yield* Deferred.succeed(pending.result, message.outcome);
        }),
      ),
    );
  });

  return ChromeExtensionChannel.of({
    status: SubscriptionRef.changes(current).pipe(
      Stream.map((state) => state.status),
      Stream.changes,
    ),
    serve,
    localClient,
    perform,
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
