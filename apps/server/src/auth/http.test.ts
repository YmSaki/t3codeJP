// oxlint-disable effecttsgo/global-fetch -- The network fixture drives the real Vite proxy with browser-compatible Requests.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthTokenExchangeGrantType,
  AuthAccessWriteScope,
  AuthPairingCredentialResult,
  AuthPreviewOperateScope,
  AuthEnvironmentBootstrapTokenType,
  AuthAccessTokenType,
  AuthAccessTokenResult,
  AuthWebSocketTicketResult,
} from "@t3tools/contracts/auth";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as Etag from "effect/http/Etag";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpRouter from "effect/http/HttpRouter";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Network fixture bridges the real proxy to the auth web handler.
import * as NodeHttp from "node:http";
import * as NodeURL from "node:url";
import { createServer, loadConfigFromFile } from "vite-plus";

import * as HttpServer from "effect/http/HttpServer";
import {
  CHROME_EXTENSION_ROUTE,
  CHROME_EXTENSION_PROTOCOL_VERSION,
} from "@t3tools/contracts/chromeExtensionProtocol";
import * as ChromeExtensionChannel from "../preview/ChromeExtensionChannel.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EnvironmentAuth from "./EnvironmentAuth.ts";
import { makeDpopKey } from "./dpop.testkit.ts";
import * as SecretStorePlatform from "./SecretStorePlatform.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";
import * as AuthHttp from "./http.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";

const DEV_TOKEN = "reusable-dev-auth-token-that-is-long-enough";
class AuthTestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.auth) {}

const layerConfig = Layer.effect(
  ServerConfig.ServerConfig,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    return {
      ...config,
      mode: "web",
      devUrl: new URL("http://127.0.0.1:5173"),
      devAuthToken: Redacted.make(DEV_TOKEN),
    } satisfies ServerConfig.ServerConfig["Service"];
  }),
).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-auth-http-test-" })));

const makeAuthLayer = (policy = ManagedPolicy.layerTest()) =>
  EnvironmentAuth.layer.pipe(
    Layer.provide(policy),
    Layer.provide(SqlitePersistence.layerMemory),
    Layer.provide(ServerSecretStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory))),
    Layer.provide(SecretStorePlatform.layerMemory()),
    Layer.provide(ServerEnvironment.layerIdentity),
    Layer.provide(layerConfig),
  );
const layerEnvironmentAuth = makeAuthLayer();
const makeRoutes = (auth = layerEnvironmentAuth) =>
  HttpApiBuilder.layer(AuthTestApi).pipe(
    Layer.provide(AuthHttp.layer),
    Layer.provide(AuthHttp.layerAuthenticatedAuth),
    Layer.provideMerge(auth),
    Layer.provide(layerConfig),
    Layer.provideMerge(
      HttpPlatform.layer.pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        Layer.provideMerge(Etag.layerWeak),
      ),
    ),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

const layerRoutes = makeRoutes();
const decodeCredential = Schema.decodeUnknownEffect(
  Schema.toCodecJson(AuthPairingCredentialResult),
);
const decodeAccess = Schema.decodeUnknownEffect(AuthAccessTokenResult);
const decodeTicket = Schema.decodeUnknownEffect(Schema.toCodecJson(AuthWebSocketTicketResult));
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const withDevProxy = async (
  handler: (request: Request) => Promise<Response>,
  use: (publicOrigin: string, backendOrigin: string) => Promise<void>,
) => {
  await using resources = new AsyncDisposableStack();
  const backend = NodeHttp.createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const result = await handler(
        new Request(`http://${request.headers.host}${request.url}`, {
          method: request.method ?? "GET",
          headers: request.headers as Record<string, string>,
          ...(chunks.length ? { body: Buffer.concat(chunks) } : {}),
        }),
      );
      response.statusCode = result.status;
      for (const [name, value] of result.headers) response.setHeader(name, value);
      if (result.headers.has("set-cookie"))
        response.setHeader("set-cookie", result.headers.getSetCookie());
      response.end(Buffer.from(await result.arrayBuffer()));
    } catch {
      response.writeHead(500).end();
    }
  });
  resources.defer(async () => {
    backend.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      backend.close((error) => (error ? reject(error) : resolve())),
    );
  });
  await new Promise<void>((resolve) => backend.listen(0, "127.0.0.1", resolve));
  const address = backend.address();
  if (!address || typeof address === "string") throw new Error("Missing backend address");
  const previousEnv = { ...process.env };
  let loaded;
  try {
    process.env.T3CODE_PORT = String(address.port);
    loaded = await loadConfigFromFile(
      { command: "serve", mode: "development" },
      NodeURL.fileURLToPath(new URL("../../../web/vite.config.ts", import.meta.url)),
    );
  } finally {
    for (const name of Object.keys(process.env)) {
      if (!(name in previousEnv)) delete process.env[name];
    }
    Object.assign(process.env, previousEnv);
  }
  if (!loaded?.config.server?.proxy) throw new Error("Missing web dev proxy configuration");
  const proxy = await createServer({
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, hmr: false, watch: null, proxy: loaded.config.server.proxy },
  });
  resources.defer(() => proxy.close());
  const frontend = NodeHttp.createServer(proxy.middlewares);
  resources.defer(async () => {
    frontend.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      frontend.close((error) => (error ? reject(error) : resolve())),
    );
  });
  await new Promise<void>((resolve) => frontend.listen(0, "localhost", resolve));
  const publicAddress = frontend.address();
  if (!publicAddress || typeof publicAddress === "string") throw new Error("Missing proxy address");
  await use(`http://localhost:${publicAddress.port}`, `http://127.0.0.1:${address.port}`);
};
const postJson = (path: string, body: unknown, headers?: Readonly<Record<string, string>>) =>
  new Request(`http://127.0.0.1${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: encodeJson(body),
  });

it.effect("sets the selected browser session cookies through the HTTP route", () =>
  Effect.gen(function* () {
    const random = yield* SecureRandom.SecureRandom;
    const secretStore = yield* ServerSecretStore.ServerSecretStore;
    const requestContext = Context.make(SecureRandom.SecureRandom, random).pipe(
      Context.add(ServerSecretStore.ServerSecretStore, secretStore),
    );
    return yield* Effect.acquireUseRelease(
      Effect.sync(
        () =>
          [
            HttpRouter.toWebHandler(layerRoutes, { disableLogger: true }),
            HttpRouter.toWebHandler(layerRoutes, { disableLogger: true }),
          ] as const,
      ),
      ([environmentA, environmentB]) =>
        Effect.promise(async () => {
          const devResponse = await environmentA.handler(
            postJson("/api/auth/browser-session", { credential: DEV_TOKEN }),
            requestContext,
          );
          expect(devResponse.status).toBe(200);
          const retiredScopeResponse = await environmentA.handler(
            new Request("http://127.0.0.1/oauth/token", {
              method: "POST",
              body: new URLSearchParams({
                grant_type: AuthTokenExchangeGrantType,
                subject_token: DEV_TOKEN,
                subject_token_type: AuthEnvironmentBootstrapTokenType,
                requested_token_type: AuthAccessTokenType,
                scope: "review:write",
              }),
            }),
            requestContext,
          );
          expect(retiredScopeResponse.status).toBe(400);
          expect(await retiredScopeResponse.json()).toMatchObject({ reason: "invalid_scope" });

          const devCookies = devResponse.headers.getSetCookie();
          const devCookie = devCookies.find((cookie) => cookie.startsWith("t3_dev_session_"));
          expect(devCookie).toContain("HttpOnly");
          expect(devCookie).toContain(`=${DEV_TOKEN};`);
          expect(devCookies).toContainEqual(
            expect.stringMatching(/^t3_session_[^=]*=;.*Max-Age=0/),
          );
          expect(devCookies.filter((cookie) => /;\s*Secure/i.test(cookie))).toEqual([]);
          const httpsResponse = await environmentA.handler(
            postJson(
              "/api/auth/browser-session",
              { credential: DEV_TOKEN },
              { "x-forwarded-proto": "https" },
            ),
            requestContext,
          );
          const httpsCookies = httpsResponse.headers.getSetCookie();
          expect(httpsCookies).toHaveLength(2);
          for (const cookie of httpsCookies) expect(cookie).toMatch(/;\s*Secure/i);
          const devCookieHeader = devCookie?.split(";", 1)[0] ?? "";
          const environmentBSession = await environmentB.handler(
            new Request("http://127.0.0.1/api/auth/session", {
              headers: { cookie: devCookieHeader },
            }),
            requestContext,
          );
          expect(environmentBSession.status).toBe(200);
          expect(await environmentBSession.json()).toMatchObject({ authenticated: true });

          const pairingResponse = await environmentA.handler(
            postJson(
              "/api/auth/pairing-token",
              { scopes: ["orchestration:read"] },
              { cookie: devCookieHeader },
            ),
            requestContext,
          );
          expect(pairingResponse.status).toBe(200);
          // Only a session with a proof key can bind a code to it.
          const unboundKeyResponse = await environmentA.handler(
            postJson(
              "/api/auth/pairing-token",
              { bindToSessionKey: true },
              { cookie: devCookieHeader },
            ),
            requestContext,
          );
          expect(unboundKeyResponse.status).toBe(400);
          expect(await unboundKeyResponse.json()).toMatchObject({ reason: "session_key_required" });
          const pairing = (await pairingResponse.json()) as { credential: string };
          const restrictedResponse = await environmentA.handler(
            postJson("/api/auth/browser-session", { credential: pairing.credential }),
            requestContext,
          );
          expect(restrictedResponse.status).toBe(200);
          const restrictedCookies = restrictedResponse.headers.getSetCookie();
          expect(restrictedCookies).toHaveLength(1);
          expect(restrictedCookies[0]).toMatch(/^t3_session_/);
          expect(restrictedCookies[0]).not.toContain("t3_dev_session_");
        }),
      ([environmentA, environmentB]) =>
        Effect.promise(() => Promise.all([environmentA.dispose(), environmentB.dispose()])),
    );
  }).pipe(
    Effect.provide(
      ServerSecretStore.layer.pipe(
        Layer.provide(SqlitePersistence.layerMemory),
        Layer.provide(SecretStorePlatform.layerMemory()),
        Layer.provide(layerConfig),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);

// The web handler runs on its own runtime, so proofs need wall-clock time.
it.live("checks token-endpoint DPoP proofs without writing replay state", () =>
  Effect.gen(function* () {
    const random = yield* SecureRandom.SecureRandom;
    const baseSecretStore = yield* ServerSecretStore.ServerSecretStore;
    const written: Array<string> = [];
    const recordingSecretStore = ServerSecretStore.ServerSecretStore.of({
      ...baseSecretStore,
      create: (name, value) =>
        Effect.sync(() => void written.push(name)).pipe(
          Effect.andThen(baseSecretStore.create(name, value)),
        ),
    });
    const requestContext = Context.make(SecureRandom.SecureRandom, random).pipe(
      Context.add(ServerSecretStore.ServerSecretStore, recordingSecretStore),
    );
    const url = "http://127.0.0.1/oauth/token";
    const key = makeDpopKey();
    const iat = Math.floor((yield* DateTime.now).epochMilliseconds / 1_000);
    const tokenRequest = (subjectToken: string, proof: string) =>
      new Request(url, {
        method: "POST",
        headers: { host: "127.0.0.1", dpop: proof },
        body: new URLSearchParams({
          grant_type: AuthTokenExchangeGrantType,
          subject_token: subjectToken,
          subject_token_type: AuthEnvironmentBootstrapTokenType,
          requested_token_type: AuthAccessTokenType,
        }),
      });
    return yield* Effect.acquireUseRelease(
      Effect.sync(() => HttpRouter.toWebHandler(layerRoutes, { disableLogger: true })),
      (environment) =>
        Effect.promise(async () => {
          const unknownToken = await environment.handler(
            tokenRequest("not-a-pairing-token", key.sign({ method: "POST", url, token: "", iat })),
            requestContext,
          );
          expect(unknownToken.status).toBe(401);
          expect(await unknownToken.json()).not.toHaveProperty("dpopFailureReason");

          const accepted = await environment.handler(
            tokenRequest(DEV_TOKEN, key.sign({ method: "POST", url, token: "", iat })),
            requestContext,
          );
          expect(accepted.status).toBe(200);
          expect(await accepted.json()).toMatchObject({ token_type: "DPoP" });

          const badProof = await environment.handler(
            tokenRequest(DEV_TOKEN, "not-a-proof"),
            requestContext,
          );
          expect(badProof.status).toBe(401);
          expect(badProof.headers.get("www-authenticate")).toBe("DPoP");
          expect(written).toEqual([]);

          await withDevProxy(
            (request) => environment.handler(request, requestContext),
            async (publicOrigin, backendOrigin) => {
              const exchange = await fetch(`${publicOrigin}/oauth/token`, {
                method: "POST",
                headers: {
                  dpop: key.sign({
                    method: "POST",
                    url: `${publicOrigin}/oauth/token`,
                    token: "",
                    iat,
                  }),
                },
                body: new URLSearchParams({
                  grant_type: AuthTokenExchangeGrantType,
                  subject_token: DEV_TOKEN,
                  subject_token_type: AuthEnvironmentBootstrapTokenType,
                  requested_token_type: AuthAccessTokenType,
                }),
              });
              expect(exchange.status).toBe(200);
              const token = (await exchange.json()) as { access_token: string };
              const ticketUrl = `${publicOrigin}/api/auth/websocket-ticket/rpc`;
              const proof = key.sign({
                method: "POST",
                url: ticketUrl,
                token: token.access_token,
                iat,
              });
              const ticket = (dpop: string) =>
                fetch(ticketUrl, {
                  method: "POST",
                  headers: { authorization: `DPoP ${token.access_token}`, dpop },
                });
              const valid = await ticket(proof);
              const validBody = (await valid.json()) as {
                dpopFailureReason?: string;
                ticket?: string;
              };
              expect({ status: valid.status, reason: validBody.dpopFailureReason }).toEqual({
                status: 200,
                reason: undefined,
              });
              expect(validBody).toHaveProperty("ticket");
              for (const invalidProof of [
                proof,
                key.sign({
                  method: "POST",
                  url: `${backendOrigin}/api/auth/websocket-ticket/rpc`,
                  token: token.access_token,
                  iat,
                }),
                makeDpopKey().sign({
                  method: "POST",
                  url: ticketUrl,
                  token: token.access_token,
                  iat,
                }),
              ]) {
                expect((await ticket(invalidProof)).status).toBe(401);
              }
              const browser = await fetch(`${publicOrigin}/api/auth/browser-session`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: encodeJson({ credential: DEV_TOKEN }),
              });
              expect(browser.status).toBe(200);
              const cookie = browser.headers
                .getSetCookie()
                .find((value) => value.startsWith("t3_dev_session_"))
                ?.split(";")[0];
              expect(cookie).toBeDefined();
              for (const [origin, status] of [
                [publicOrigin, 200],
                ["http://untrusted.invalid", 401],
                [
                  `http://localhost:${new URL(publicOrigin).port === "3000" ? "3001" : "3000"}`,
                  401,
                ],
              ] as const) {
                expect(
                  (
                    await fetch(ticketUrl, {
                      method: "POST",
                      headers: { cookie: cookie!, origin },
                    })
                  ).status,
                ).toBe(status);
              }
              expect(
                (
                  await fetch(`${backendOrigin}/api/auth/websocket-ticket/rpc`, {
                    method: "POST",
                    headers: {
                      authorization: `DPoP ${token.access_token}`,
                      dpop: key.sign({
                        method: "POST",
                        url: `${backendOrigin}/api/auth/websocket-ticket/rpc`,
                        token: token.access_token,
                        iat,
                      }),
                    },
                  })
                ).status,
              ).toBe(200);
            },
          );
        }),
      (environment) => Effect.promise(() => environment.dispose()),
    );
  }).pipe(
    Effect.provide(
      ServerSecretStore.layer.pipe(
        Layer.provide(SqlitePersistence.layerMemory),
        Layer.provide(SecretStorePlatform.layerMemory()),
        Layer.provide(layerConfig),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);

it.effect("reports expired and revoked sessions on 401 without revealing unverified tokens", () =>
  Effect.gen(function* () {
    const services = yield* Layer.build(
      HttpRouter.serve(layerRoutes, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.provideMerge(layerEnvironmentAuth),
        Layer.provide(
          ServerSecretStore.layer.pipe(
            Layer.provide(SqlitePersistence.layerMemory),
            Layer.provide(SecretStorePlatform.layerMemory()),
            Layer.provide(layerConfig),
          ),
        ),
        Layer.provideMerge(NodeHttpServer.layerTest),
      ),
    );
    const serverAuth = Context.get(services, EnvironmentAuth.EnvironmentAuth);
    const client = Context.get(services, HttpClient.HttpClient);

    const expired = yield* serverAuth.issueSession();
    const revoked = yield* serverAuth.issueSession();
    yield* serverAuth.revokeSession(revoked.sessionId);

    const ticket = (authorization: string) =>
      client
        .execute(
          HttpClientRequest.post("/api/auth/websocket-ticket/rpc").pipe(
            HttpClientRequest.setHeader("authorization", authorization),
          ),
        )
        .pipe(
          Effect.flatMap((response) =>
            response.json.pipe(Effect.map((body) => ({ status: response.status, body }))),
          ),
        );

    const revokedReply = yield* ticket(`Bearer ${revoked.token}`);
    expect(revokedReply.status).toBe(401);
    expect(revokedReply.body).toMatchObject({
      code: "auth_invalid",
      reason: "invalid_credential",
      credentialFailureReason: "session_revoked",
    });

    yield* TestClock.adjust("31 days");
    const expiredReply = yield* ticket(`Bearer ${expired.token}`);
    expect(expiredReply.status).toBe(401);
    expect(expiredReply.body).toMatchObject({
      code: "auth_invalid",
      reason: "invalid_credential",
      credentialFailureReason: "session_expired",
    });

    const forgedReply = yield* ticket("Bearer forged.token");
    expect(forgedReply.status).toBe(401);
    expect(forgedReply.body).toMatchObject({
      code: "auth_invalid",
      reason: "invalid_credential",
    });
    expect(forgedReply.body).not.toHaveProperty("credentialFailureReason");
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.live(
  "pairs Chrome only over loopback when remote clients are disabled and disconnects on revocation",
  () =>
    Effect.gen(function* () {
      const localAuth = makeAuthLayer(
        ManagedPolicy.layerTest({
          schemaVersion: 1,
          organization: "Example",
          limits: { clients: ["desktop", "local-browser"] },
        }),
      );
      const services = yield* Layer.build(
        HttpRouter.serve(Layer.merge(makeRoutes(localAuth), ChromeExtensionChannel.routeLayer), {
          disableListenLog: true,
          disableLogger: true,
        }).pipe(
          Layer.provideMerge(ChromeExtensionChannel.layer),
          Layer.provideMerge(localAuth),
          Layer.provide(
            ServerSecretStore.layer.pipe(
              Layer.provide(SqlitePersistence.layerMemory),
              Layer.provide(SecretStorePlatform.layerMemory()),
              Layer.provide(layerConfig),
            ),
          ),
          Layer.provideMerge(NodeHttpServer.layerTest),
        ),
      );
      const auth = Context.get(services, EnvironmentAuth.EnvironmentAuth);
      const origin = HttpServer.formatAddress(Context.get(services, HttpServer.HttpServer).address);
      const client = Context.get(services, HttpClient.HttpClient);
      const admin = yield* auth.issueSession({
        scopes: [AuthAccessWriteScope, AuthPreviewOperateScope],
      });
      const issue = (payload: object) =>
        HttpClientRequest.post("/api/auth/pairing-token").pipe(
          HttpClientRequest.setHeader("authorization", `Bearer ${admin.token}`),
          HttpClientRequest.bodyJsonUnsafe(payload),
        );
      const forwarded = HttpClientRequest.setHeader("x-forwarded-for", "192.0.2.42");
      const ordinary = { label: "Chrome extension", scopes: [AuthPreviewOperateScope] };
      expect((yield* client.execute(issue(ordinary))).status).toBe(403);
      const pairing = issue({ ...ordinary, purpose: "chrome-extension" });
      const issued = yield* client.execute(pairing);
      expect(issued.status).toBe(200);
      expect((yield* client.execute(forwarded(pairing))).status).toBe(401);
      const link = yield* decodeCredential(yield* issued.json);
      const tokenRequest = HttpClientRequest.post("/oauth/token").pipe(
        HttpClientRequest.bodyUrlParams({
          grant_type: AuthTokenExchangeGrantType,
          subject_token: link.credential,
          subject_token_type: AuthEnvironmentBootstrapTokenType,
          requested_token_type: AuthAccessTokenType,
        }),
      );
      expect((yield* client.execute(forwarded(tokenRequest))).status).toBe(401);
      const exchange = yield* client.execute(tokenRequest);
      expect(exchange.status).toBe(200);
      const token = yield* decodeAccess(yield* exchange.json);
      expect((yield* client.execute(tokenRequest)).status).toBe(401);
      const ticketRequest = (bearer: string) =>
        HttpClientRequest.post("/api/auth/websocket-ticket/media").pipe(
          HttpClientRequest.setHeader("authorization", `Bearer ${bearer}`),
        );
      expect((yield* client.execute(forwarded(ticketRequest(token.access_token)))).status).toBe(
        401,
      );
      for (const bearer of [admin.token, token.access_token]) {
        const response = yield* client.execute(ticketRequest(bearer));
        expect(response.status).toBe(200);
        const ticket = yield* decodeTicket(yield* response.json);
        const socket = yield* Effect.acquireRelease(
          Effect.sync(
            () =>
              new WebSocket(
                origin.replace(/^http/, "ws") +
                  CHROME_EXTENSION_ROUTE +
                  "?wsTicket=" +
                  encodeURIComponent(Redacted.value(ticket.ticket)),
              ),
          ),
          (socket) => Effect.sync(() => socket.close()),
        );
        const closed = Promise.withResolvers<void>();
        const reply = Promise.withResolvers<string>();
        socket.addEventListener("close", () => closed.resolve());
        socket.addEventListener("error", () => reply.resolve("denied"));
        socket.addEventListener("message", (event) =>
          reply.resolve(JSON.parse(String(event.data)).type),
        );
        socket.addEventListener("open", () =>
          socket.send(
            JSON.stringify({
              type: "hello",
              protocolVersion: CHROME_EXTENSION_PROTOCOL_VERSION,
              extensionVersion: "0.1.0",
              browser: { name: "Chromium", version: "125" },
            }),
          ),
        );
        expect(yield* Effect.promise(() => reply.promise)).toBe(
          bearer === admin.token ? "denied" : "welcome",
        );
        if (bearer === token.access_token) {
          const sessions = (yield* auth.listSessions()).filter(
            (session) =>
              session.method === "bearer-access-token" && session.subject === "chrome-extension",
          );
          expect(sessions).toHaveLength(1);
          expect(yield* auth.revokeSession(sessions[0]!.sessionId)).toBe(true);
          yield* Effect.promise(() => closed.promise);
        }
      }
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
