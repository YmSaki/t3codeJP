// @effect-diagnostics nodeBuiltinImport:off - The loopback relay secret, as in DesktopBrowserChannel.
/**
 * The user's own Chrome, reached through the T3 Code extension. The extension only opens tabs and
 * passes `chrome.debugger` traffic through; the CDP relay that lets Playwright drive a tab runs
 * here, so fixing it never waits on an extension update.
 */
import * as NodeSocketServer from "@effect/platform-node/NodeSocketServer";
import {
  AuthPreviewOperateScope,
  CHROME_EXTENSION_INCOMPATIBLE_CLOSE_CODE,
  CHROME_EXTENSION_PROTOCOL_VERSION,
  CHROME_EXTENSION_REPLACED_CLOSE_CODE,
  CHROME_EXTENSION_ROUTE,
  ChromeExtensionMessage,
  ChromeExtensionServerMessage,
  ChromeExtensionTabInfo,
  type ChromeExtensionRequest,
  type ChromeExtensionStatus,
} from "@t3tools/contracts";
import { createCdpRelayConnection } from "@t3tools/shared/cdpRelay";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Socket from "effect/socket/Socket";
import * as NodeCrypto from "node:crypto";

import packageJson from "../../package.json" with { type: "json" };
import { authenticateMediaRequest, failEnvironmentInternal } from "../auth/http.ts";
import * as SessionStore from "../auth/SessionStore.ts";

const REQUEST_TIMEOUT = "30 seconds";
const decodeMessage = Schema.decodeUnknownOption(Schema.fromJsonString(ChromeExtensionMessage));
const encodeServerMessage = Schema.encodeSync(Schema.fromJsonString(ChromeExtensionServerMessage));
const decodeTabInfo = Schema.decodeUnknownEffect(ChromeExtensionTabInfo);

export class ChromeExtensionError extends Schema.TaggedError<ChromeExtensionError>()(
  "ChromeExtensionError",
  { message: Schema.String },
) {}

export const notConnectedMessage =
  "The user's Chrome is not connected to T3 Code. Ask the user to connect the T3 Code Chrome extension (Settings → Browser → Google Chrome). Do not drive Chrome by other means, such as AppleScript.";

const notConnected = () => new ChromeExtensionError({ message: notConnectedMessage });

type RequestBody = ChromeExtensionRequest extends infer R
  ? R extends { readonly id: number }
    ? Omit<R, "id">
    : never
  : never;

type CdpEventListener = (method: string, params: unknown, sessionId: string | undefined) => void;

interface Connection {
  readonly send: (message: string) => Effect.Effect<void>;
  readonly close: (code: number, reason: string) => Effect.Effect<void>;
  readonly pending: Map<number, Deferred.Deferred<unknown, ChromeExtensionError>>;
  /** CDP event listeners by Chrome tab id, one per Playwright connection to that tab. */
  readonly relays: Map<number, Set<CdpEventListener>>;
  nextId: number;
}

export class ChromeExtensionChannel extends Context.Service<
  ChromeExtensionChannel,
  {
    readonly status: Stream.Stream<ChromeExtensionStatus>;
    readonly isConnected: Effect.Effect<boolean>;
    /** Opens a background tab in the user's Chrome and returns its Chrome tab id. */
    readonly openTab: (url: string) => Effect.Effect<number, ChromeExtensionError>;
    readonly closeTab: (tabId: number) => Effect.Effect<void>;
    /** A loopback CDP endpoint for Playwright, attached to one tab until the scope closes. */
    readonly endpoint: (tabId: number) => Effect.Effect<string, ChromeExtensionError, Scope.Scope>;
    /** Tabs whose debugger let go, or every attached tab when the extension disconnects. */
    readonly detached: Stream.Stream<number>;
    readonly serve: (socket: Socket.Socket) => Effect.Effect<void, Socket.SocketError, Scope.Scope>;
  }
>()("t3/preview/ChromeExtensionChannel") {}

const make = Effect.gen(function* () {
  const statusRef = yield* SubscriptionRef.make<ChromeExtensionStatus>({ state: "disconnected" });
  const detachedHub = yield* PubSub.unbounded<number>();
  let current: Connection | null = null;

  // Every CDP command passes through here; the relay's Playwright session owns the tracing.
  const request = Effect.fnUntraced(function* (body: RequestBody) {
    const connection = current;
    if (connection === null) return yield* notConnected();
    const id = ++connection.nextId;
    const deferred = yield* Deferred.make<unknown, ChromeExtensionError>();
    connection.pending.set(id, deferred);
    yield* connection.send(
      encodeServerMessage({
        type: "request",
        request: { ...body, id } as ChromeExtensionRequest,
      }),
    );
    return yield* Deferred.await(deferred).pipe(
      Effect.timeoutOrElse({
        duration: REQUEST_TIMEOUT,
        orElse: () =>
          Effect.fail(
            new ChromeExtensionError({ message: `Chrome did not answer ${body.type} in time.` }),
          ),
      }),
      Effect.ensuring(Effect.sync(() => connection.pending.delete(id))),
    );
  });

  const dropConnection = Effect.fn("ChromeExtensionChannel.dropConnection")(function* (
    connection: Connection,
  ) {
    for (const deferred of connection.pending.values())
      yield* Deferred.fail(deferred, notConnected());
    connection.pending.clear();
    const tabs = [...connection.relays.keys()];
    connection.relays.clear();
    for (const tabId of tabs) yield* PubSub.publish(detachedHub, tabId);
  });

  // One call per CDP event, far too frequent for a span each.
  const handleMessage = Effect.fnUntraced(function* (
    connection: Connection,
    message: ChromeExtensionMessage,
  ) {
    switch (message.type) {
      case "result": {
        const deferred = connection.pending.get(message.id);
        if (!deferred) return;
        connection.pending.delete(message.id);
        yield* message.error === undefined
          ? Deferred.succeed(deferred, message.result)
          : Deferred.fail(deferred, new ChromeExtensionError({ message: message.error }));
        return;
      }
      case "cdpEvent":
        for (const listener of connection.relays.get(message.tabId) ?? [])
          listener(message.method, message.params, message.sessionId);
        return;
      case "detached":
        connection.relays.delete(message.tabId);
        yield* PubSub.publish(detachedHub, message.tabId);
        return;
      case "hello":
      case "ping":
        return;
    }
  });

  const serve = Effect.fn("ChromeExtensionChannel.serve")(function* (socket: Socket.Socket) {
    const writer = yield* socket.writer;
    const reader = yield* socket.reader;
    const inbound = yield* Queue.unbounded<ChromeExtensionMessage>();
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
    const hello = yield* Queue.take(inbound).pipe(Effect.option);
    if (Option.isNone(hello) || hello.value.type !== "hello") return;
    if (hello.value.protocolVersion !== CHROME_EXTENSION_PROTOCOL_VERSION) {
      yield* SubscriptionRef.set(statusRef, {
        state: "incompatible",
        extensionVersion: hello.value.extensionVersion,
        extensionProtocolVersion: hello.value.protocolVersion,
        serverProtocolVersion: CHROME_EXTENSION_PROTOCOL_VERSION,
      });
      yield* writer
        .write(
          new Socket.CloseEvent(
            CHROME_EXTENSION_INCOMPATIBLE_CLOSE_CODE,
            `protocol ${CHROME_EXTENSION_PROTOCOL_VERSION}`,
          ),
        )
        .pipe(Effect.ignore);
      return;
    }
    const connection: Connection = {
      send: (message) => writer.write(message).pipe(Effect.ignore),
      close: (code, reason) =>
        writer.write(new Socket.CloseEvent(code, reason)).pipe(Effect.ignore),
      pending: new Map(),
      relays: new Map(),
      nextId: 0,
    };
    // One Chrome is driven at a time; a newer extension instance replaces the older one.
    const previous = current;
    current = connection;
    if (previous) {
      yield* dropConnection(previous);
      yield* previous.close(CHROME_EXTENSION_REPLACED_CLOSE_CODE, "replaced");
    }
    yield* connection.send(
      encodeServerMessage({
        type: "welcome",
        protocolVersion: CHROME_EXTENSION_PROTOCOL_VERSION,
        serverVersion: packageJson.version,
      }),
    );
    yield* SubscriptionRef.set(statusRef, {
      state: "connected",
      extensionVersion: hello.value.extensionVersion,
      browser: hello.value.browser,
      connectedAt: DateTime.formatIso(yield* DateTime.now),
    });
    yield* Stream.fromQueue(inbound).pipe(
      Stream.runForEach((message) => handleMessage(connection, message)),
      Effect.ensuring(
        Effect.suspend(() => {
          if (current !== connection) return Effect.void;
          current = null;
          return dropConnection(connection).pipe(
            Effect.andThen(SubscriptionRef.set(statusRef, { state: "disconnected" })),
          );
        }),
      ),
    );
  });

  const cdp = (
    tabId: number,
    method: string,
    params: Record<string, unknown>,
    sessionId: string | undefined,
  ) =>
    request({
      type: "cdp",
      tabId,
      method,
      params,
      ...(sessionId === undefined ? {} : { sessionId }),
    });

  // Chrome stops rendering a background tab, which stalls screenshots and Playwright's
  // actionability checks. A captured tab keeps rendering, so while Playwright runs no screencast
  // of its own, a tiny one runs; the relay acknowledges its frames and Playwright never sees them.
  const KEEP_RENDERING_SCREENCAST = {
    format: "jpeg",
    quality: 1,
    maxWidth: 32,
    maxHeight: 32,
    everyNthFrame: 30,
  };

  const endpoint = Effect.fn("ChromeExtensionChannel.endpoint")(function* (tabId: number) {
    const connection = current;
    if (connection === null) return yield* notConnected();
    yield* request({ type: "attach", tabId });
    yield* Effect.addFinalizer(() => request({ type: "detach", tabId }).pipe(Effect.ignore));
    const info = yield* request({ type: "tabInfo", tabId }).pipe(
      Effect.flatMap((result) =>
        decodeTabInfo(result).pipe(
          Effect.mapError(() => new ChromeExtensionError({ message: "Chrome sent bad tab info." })),
        ),
      ),
    );
    let url = info.url;
    const services = yield* Effect.context<never>();
    const runPromise = <A, E>(effect: Effect.Effect<A, E>) =>
      Effect.runPromiseWith(services)(effect);
    const secret = NodeCrypto.randomBytes(24).toString("base64url");
    const server = yield* NodeSocketServer.makeWebSocket({
      host: "127.0.0.1",
      port: 0,
      path: `/${secret}`,
    }).pipe(Effect.orDie);
    let served = false;
    yield* server
      .run((socket) =>
        Effect.gen(function* () {
          // One Playwright connection per endpoint; a second would see the first's sessions.
          if (served) return;
          served = true;
          const writer = yield* socket.writer;
          const reader = yield* socket.reader;
          const outbound = yield* Queue.unbounded<string>();
          const closed = yield* Deferred.make<void>();
          let playwrightCasts = false;
          const keepRendering = () =>
            runPromise(cdp(tabId, "Page.startScreencast", KEEP_RENDERING_SCREENCAST, undefined));
          const relay = createCdpRelayConnection(
            {
              send: (method, params, sessionId) => {
                const forward = () => runPromise(cdp(tabId, method, params, sessionId));
                // Chrome runs one screencast per tab and refuses to start a second.
                if (sessionId === undefined && method === "Page.startScreencast") {
                  playwrightCasts = true;
                  return runPromise(cdp(tabId, "Page.stopScreencast", {}, undefined)).then(forward);
                }
                if (sessionId === undefined && method === "Page.stopScreencast") {
                  playwrightCasts = false;
                  return forward().then(async (result) => {
                    await keepRendering().catch(() => undefined);
                    return result;
                  });
                }
                return forward();
              },
              receivesScreencast: () => playwrightCasts,
              ackScreencastFrame: (frameId) =>
                void runPromise(
                  cdp(tabId, "Page.screencastFrameAck", { sessionId: frameId }, undefined),
                ).catch(() => {}),
              targetId: () =>
                runPromise(cdp(tabId, "Target.getTargetInfo", {}, undefined)).then(
                  (result) => (result as { targetInfo: { targetId: string } }).targetInfo.targetId,
                ),
              url: () => url,
              title: () => info.title,
              userAgent: () => info.userAgent,
              product: "Chrome",
              // The user's Chrome saves downloads where the user told it to.
              setDownloadDirectory: () => {},
              keepsOwnDownloads: true,
              // Agent tabs stay in the background; pages should still act focused.
              emulatesFocus: true,
            },
            (message) => Queue.offerUnsafe(outbound, message),
            () => Deferred.doneUnsafe(closed, Effect.void),
          );
          const listener: CdpEventListener = (method, params, sessionId) => {
            if (method === "Page.frameNavigated" && sessionId === undefined) {
              const frame = (params as { frame?: { parentId?: string; url?: string } }).frame;
              if (frame?.parentId === undefined && typeof frame?.url === "string") url = frame.url;
            }
            relay.event(method, params, sessionId);
          };
          const listeners = connection.relays.get(tabId) ?? new Set<CdpEventListener>();
          listeners.add(listener);
          connection.relays.set(tabId, listeners);
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              listeners.delete(listener);
              if (listeners.size === 0 && connection.relays.get(tabId) === listeners)
                connection.relays.delete(tabId);
            }),
          );
          yield* Effect.promise(() => keepRendering().catch(() => undefined));
          const decoder = new TextDecoder();
          const toChrome = reader.pull.pipe(
            Effect.flatMap((frames) =>
              Effect.sync(() => {
                for (const frame of frames)
                  relay.receive(typeof frame === "string" ? frame : decoder.decode(frame));
              }),
            ),
            Effect.forever,
          );
          const toPlaywright = Stream.fromQueue(outbound).pipe(
            Stream.runForEach((message) => writer.write(message)),
          );
          const gone = PubSub.subscribe(detachedHub).pipe(
            Effect.flatMap((subscription) =>
              Stream.fromSubscription(subscription).pipe(
                Stream.filter((detachedTab) => detachedTab === tabId),
                Stream.runHead,
              ),
            ),
          );
          return yield* Effect.raceAll([toChrome, toPlaywright, Deferred.await(closed), gone]);
        }).pipe(Effect.scoped, Effect.ignore),
      )
      .pipe(Effect.forkScoped);
    const address = server.address;
    if (address._tag !== "InetAddressV4") return yield* Effect.die("Unexpected relay address.");
    return `ws://127.0.0.1:${address.port}/${secret}`;
  });

  return ChromeExtensionChannel.of({
    status: SubscriptionRef.changes(statusRef),
    isConnected: Effect.sync(() => current !== null),
    openTab: Effect.fn("ChromeExtensionChannel.openTab")(function* (url: string) {
      const result = yield* request({ type: "openTab", url });
      const tabId = (result as { tabId?: unknown } | undefined)?.tabId;
      if (typeof tabId !== "number")
        return yield* new ChromeExtensionError({ message: "Chrome did not open the tab." });
      return tabId;
    }),
    closeTab: Effect.fn("ChromeExtensionChannel.closeTab")(function* (tabId: number) {
      yield* request({ type: "closeTab", tabId }).pipe(Effect.ignore);
    }),
    endpoint,
    detached: Stream.fromPubSub(detachedHub),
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
