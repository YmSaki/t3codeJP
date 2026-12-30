import * as SecretStorePlatform from "../auth/SecretStorePlatform.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ExternalLauncher from "../process/externalLauncher.ts";
import * as CliTokenManager from "./CliTokenManager.ts";
import { cloudCliOAuthConfig } from "./publicConfig.ts";

const deviceAuthorizationLogin = (
  showPrompt: (prompt: CliTokenManager.DeviceAuthorizationPrompt) => Effect.Effect<void>,
) =>
  cloudCliOAuthConfig.pipe(
    Effect.flatMap((oauth) => CliTokenManager.deviceAuthorizationLogin(oauth, showPrompt)),
  );

const TEST_ENV = {
  T3CODE_CLERK_PUBLISHABLE_KEY: "pk_test_Y2xlcmsuZXhhbXBsZS50ZXN0JA==",
  T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "oauth_client_test",
  T3CODE_HOSTED_APP_URL: "https://hosted.example.test",
  T3CODE_RELAY_URL: "https://relay.example.test",
};

const CURRENT_AUTHORITY = {
  issuer: "https://clerk.example.test",
  clientId: "oauth_client_test",
  relayOrigin: "https://relay.example.test",
};

const encodeStoredToken = (record: {
  readonly expiresAtEpochMs: number;
  readonly binding?: typeof CURRENT_AUTHORITY;
}) =>
  new TextEncoder().encode(
    JSON.stringify({
      accessToken: "stored-access",
      refreshToken: "refresh-token-1",
      expiresAtEpochMs: record.expiresAtEpochMs,
      ...(record.binding === undefined ? {} : { version: 2, binding: record.binding }),
    }),
  );

// The record shape binaries before connection binding decode; a rollback must still read new records.
const decodePreBindingStoredToken = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      accessToken: Schema.String,
      refreshToken: Schema.String,
      expiresAtEpochMs: Schema.Number,
      identity: Schema.optional(Schema.String),
    }),
  ),
);
const decodeStoredBindingJson = Schema.decodeSync(
  Schema.fromJsonString(Schema.Struct({ version: Schema.Number, binding: Schema.Unknown })),
);
const decodeStoredBinding = (bytes: Uint8Array) =>
  decodeStoredBindingJson(new TextDecoder().decode(bytes));

interface RecordedTokenRequest {
  readonly url: string;
  readonly params: URLSearchParams;
}

const TestIdTokenHeaderJson = Schema.fromJsonString(Schema.Struct({ alg: Schema.Literal("none") }));
const TestIdTokenPayloadJson = Schema.fromJsonString(Schema.Struct({ email: Schema.String }));
const encodeTestIdTokenHeader = Schema.encodeSync(TestIdTokenHeaderJson);
const encodeTestIdTokenPayload = Schema.encodeSync(TestIdTokenPayloadJson);
const idTokenWithEmail = (() => {
  const header = Base64Url.encode(encodeTestIdTokenHeader({ alg: "none" }));
  const payload = Base64Url.encode(encodeTestIdTokenPayload({ email: "theo@example.test" }));
  return `${header}.${payload}.`;
})();

const TestTokenResponseJson = Schema.fromJsonString(
  Schema.Struct({
    access_token: Schema.String,
    refresh_token: Schema.String,
    id_token: Schema.String,
    expires_in: Schema.Number,
    token_type: Schema.String,
  }),
);
const encodeTestTokenResponse = Schema.encodeSync(TestTokenResponseJson);

const provideTestEnv = Effect.provide(
  ConfigProvider.layer(ConfigProvider.fromEnv({ env: TEST_ENV })),
);

interface DeviceFlowServer {
  readonly requests: Array<RecordedTokenRequest>;
  readonly tokenReplies: Array<{ readonly status: number; readonly body: string } | "stall">;
}

const DEVICE_AUTHORIZATION_BODY = JSON.stringify({
  device_code: "device-code-1",
  user_code: "BCDF-GHJK",
  verification_uri: "https://accounts.example.test/device",
  verification_uri_complete: "https://accounts.example.test/device?user_code=BCDF-GHJK",
  expires_in: 600,
  interval: 5,
});

const oauthError = (error: string) => ({ status: 400, body: JSON.stringify({ error }) });
const tokenGranted = {
  status: 200,
  body: encodeTestTokenResponse({
    access_token: "access-token-1",
    refresh_token: "refresh-token-1",
    id_token: idTokenWithEmail,
    expires_in: 3600,
    token_type: "bearer",
  }),
};

const layerDeviceFlow = (server: DeviceFlowServer) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.suspend(() => {
        const body =
          request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
        server.requests.push({ url: request.url, params: new URLSearchParams(body) });
        const reply = request.url.endsWith("/oauth/device_authorization")
          ? { status: 200, body: DEVICE_AUTHORIZATION_BODY }
          : ((server.tokenReplies.length > 1
              ? server.tokenReplies.shift()
              : server.tokenReplies[0]) ?? oauthError("invalid_grant"));
        if (reply === "stall") return Effect.never;
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(reply.body, {
              status: reply.status,
              headers: { "content-type": "application/json" },
            }),
          ),
        );
      }),
    ),
  );

const tokenRequests = (requests: ReadonlyArray<RecordedTokenRequest>) =>
  requests.filter((request) => request.url.endsWith("/oauth/token"));

const expiredStoredToken = encodeStoredToken({ expiresAtEpochMs: 0, binding: CURRENT_AUTHORITY });

function makeMemorySecrets(initial: Uint8Array | undefined) {
  const state = { stored: initial, writes: 0 };
  const layer = Layer.effect(
    ServerSecretStore.ServerSecretStore,
    Effect.map(ServerSecretStore.ServerSecretStore, (real) =>
      ServerSecretStore.ServerSecretStore.of({
        ...real,
        get: () => Effect.sync(() => Option.fromNullishOr(state.stored)),
        set: (_name, value) =>
          Effect.sync(() => {
            state.writes++;
            state.stored = new Uint8Array(value);
          }),
        remove: () =>
          Effect.sync(() => {
            state.writes++;
            state.stored = undefined;
          }),
      }),
    ),
  ).pipe(Layer.provide(layerSeededSecretStore));
  return { state, layer };
}

const recordingHttpClient = (requests: Array<string>) =>
  HttpClient.make((request) =>
    Effect.sync(() => {
      requests.push(request.url);
      return HttpClientResponse.fromWeb(
        request,
        Response.json({
          access_token: "refreshed-access",
          refresh_token: "refreshed-refresh",
          expires_in: 3600,
          token_type: "bearer",
        }),
      );
    }),
  );

const layerSeededSecretStore = ServerSecretStore.layer.pipe(
  Layer.provide(SecretStorePlatform.layerMemory()),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.tap((context) =>
    Context.get(context, ServerSecretStore.ServerSecretStore).set(
      "cloud-cli-oauth-token",
      expiredStoredToken,
    ),
  ),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-cli-token-manager-" })),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  Layer.orDie,
);

const provideRefreshManager = (
  httpClient: HttpClient.HttpClient,
  secrets = layerSeededSecretStore,
  env: Record<string, string> = TEST_ENV,
) =>
  Effect.provide(
    CliTokenManager.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(HttpClient.HttpClient, httpClient),
          secrets,
          ExternalLauncher.layer.pipe(Layer.provide(NodeServices.layer)),
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
      Layer.provideMerge(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
    ),
  );

it.effect.each(["refresh", "device exchange"] as const)(
  "rejects redirects at the Fetch boundary during $0 and preserves the stored record",
  (operation) => {
    const original = expiredStoredToken;
    const secrets = makeMemorySecrets(original);
    const requests: Array<{ url: string; init: RequestInit | undefined }> = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const url = String(input);
      requests.push({ url, init });
      if (url.endsWith("/device_authorization")) {
        return new Response(DEVICE_AUTHORIZATION_BODY, {
          headers: { "content-type": "application/json" },
        });
      }
      throw new TypeError("fetch failed: redirect rejected");
    };
    return Effect.gen(function* () {
      const httpClient = yield* HttpClient.HttpClient;
      yield* Effect.gen(function* () {
        const manager = yield* CliTokenManager.CloudCliTokenManager;
        if (operation === "refresh") {
          const error = yield* manager.getExisting.pipe(Effect.flip);
          assert.instanceOf(error, CliTokenManager.CloudCliCredentialRefreshError);
          assert.isFalse(error.requiresLogin);
        } else {
          // End the device flow after the first rejected poll, without waiting for expiry.
          const requested = yield* Deferred.make<void>();
          const fiber = yield* manager
            .loginHeadless(() => Deferred.succeed(requested, undefined))
            .pipe(Effect.forkChild);
          yield* Deferred.await(requested);
          yield* TestClock.adjust("5 seconds");
          yield* Fiber.interrupt(fiber);
        }
        const tokenRequests = requests.filter(({ url }) => url.endsWith("/oauth/token"));
        assert.lengthOf(tokenRequests, 1);
        assert.equal(tokenRequests[0]!.init?.redirect, "error");
        assert.equal(
          new URLSearchParams(String(tokenRequests[0]!.init?.body)).get("grant_type"),
          operation === "refresh"
            ? "refresh_token"
            : "urn:ietf:params:oauth:grant-type:device_code",
        );
        assert.equal(secrets.state.writes, 0);
        assert.deepEqual(secrets.state.stored, original);
      }).pipe(provideRefreshManager(httpClient, secrets.layer));
    }).pipe(
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.Fetch, fetch),
    );
  },
);

it.effect(
  "persists rotated credentials under the lock despite shutdown, while queued callers can cancel",
  () =>
    Effect.gen(function* () {
      const requestStarted = yield* Deferred.make<void>();
      const releaseRequest = yield* Deferred.make<void>();
      const persistStarted = yield* Deferred.make<void>();
      const releasePersist = yield* Deferred.make<void>();
      let reads = 0;
      let tokenExchangeRequests = 0;
      const httpClient = HttpClient.make((request) =>
        Effect.gen(function* () {
          if (request.url.endsWith("/oauth/token")) {
            tokenExchangeRequests++;
            if (tokenExchangeRequests > 1) {
              return yield* Effect.die("unexpected second /oauth/token request");
            }
          }
          yield* Deferred.succeed(requestStarted, undefined);
          yield* Deferred.await(releaseRequest);
          return HttpClientResponse.fromWeb(
            request,
            Response.json({
              access_token: "rotated-access",
              refresh_token: "rotated-refresh",
              expires_in: 3600,
              token_type: "bearer",
            }),
          );
        }),
      );
      let stored: Uint8Array = expiredStoredToken;
      const secrets = Layer.effect(
        ServerSecretStore.ServerSecretStore,
        Effect.gen(function* () {
          const real = yield* ServerSecretStore.ServerSecretStore;
          return ServerSecretStore.ServerSecretStore.of({
            ...real,
            get: (name) =>
              Effect.sync(() => {
                reads++;
              }).pipe(Effect.andThen(real.get(name))),
            set: (name, value) =>
              Effect.gen(function* () {
                yield* Deferred.succeed(persistStarted, undefined);
                yield* Deferred.await(releasePersist);
                yield* real.set(name, value);
                stored = value;
              }),
          });
        }),
      ).pipe(Layer.provide(layerSeededSecretStore));

      yield* Effect.gen(function* () {
        const manager = yield* CliTokenManager.CloudCliTokenManager;
        const refresh = yield* manager.getExisting.pipe(Effect.forkChild);
        assert.isTrue(
          yield* Effect.raceFirst(
            Deferred.await(requestStarted).pipe(Effect.as(true)),
            Fiber.await(refresh).pipe(Effect.as(false)),
          ),
          "refresh failed before reaching the endpoint",
        );
        const waiter = yield* manager.getExisting.pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Fiber.interrupt(waiter);
        assert.equal(reads, 1, "queued caller must not read credentials during refresh");
        const interruption = yield* Fiber.interrupt(refresh).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Deferred.succeed(releaseRequest, undefined);
        const reachedPersist = yield* Effect.raceFirst(
          Deferred.await(persistStarted).pipe(Effect.as(true)),
          Fiber.await(refresh).pipe(Effect.as(false)),
        );
        assert.isTrue(reachedPersist, "shutdown discarded the rotated credential");
        const reader = yield* manager.getExisting.pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        assert.equal(reads, 1, "credential lock must cover persistence");
        yield* Deferred.succeed(releasePersist, undefined);
        yield* Fiber.join(interruption);
        const credential = Option.getOrThrow(yield* Fiber.join(reader));
        assert.equal(credential.token.refreshToken, "rotated-refresh");
        assert.equal(credential.token.accessToken, "rotated-access");
        assert.equal(credential.relayOrigin, "https://relay.example.test");
        assert.deepEqual(decodeStoredBinding(stored), { version: 2, binding: CURRENT_AUTHORITY });
      }).pipe(
        Effect.ensuring(Deferred.succeed(releaseRequest, undefined)),
        Effect.ensuring(Deferred.succeed(releasePersist, undefined)),
        provideRefreshManager(httpClient, secrets),
      );
    }),
);

it.effect.each([
  { status: 400, code: "invalid_grant", requiresLogin: true, diagnostic: true },
  { status: 403, code: "private-provider-secret", requiresLogin: true, diagnostic: false },
  { status: 429, code: "invalid_grant", requiresLogin: false, diagnostic: false },
])(
  "refresh HTTP $status exposes only a safe login diagnostic",
  ({ status, code, requiresLogin, diagnostic }) =>
    Effect.gen(function* () {
      const manager = yield* CliTokenManager.CloudCliTokenManager;
      const error = yield* manager.getExisting.pipe(Effect.flip);
      assert.instanceOf(error, CliTokenManager.CloudCliCredentialRefreshError);
      assert.equal(error.requiresLogin, requiresLogin);
      assert.equal(error.message.includes("t3 connect login"), requiresLogin);
      assert.equal(error.message.includes("OAuth error: invalid_grant"), diagnostic);
      assert.notInclude(error.message, "private");
      assert.equal(error.message.includes("OAuth error:"), diagnostic);
      assert.equal(yield* manager.credentialStatus, "usable");
    }).pipe(
      provideRefreshManager(
        HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json(
                {
                  error: code,
                  error_description: "private-description",
                  refresh_token: "private-refresh-token",
                },
                { status },
              ),
            ),
          ),
        ),
      ),
    ),
);

it.effect("reuses an unexpired credential bound to the current authority without a request", () => {
  const requests: Array<string> = [];
  const secrets = makeMemorySecrets(
    encodeStoredToken({ expiresAtEpochMs: Number.MAX_SAFE_INTEGER, binding: CURRENT_AUTHORITY }),
  );
  return Effect.gen(function* () {
    const manager = yield* CliTokenManager.CloudCliTokenManager;
    const credential = Option.getOrThrow(yield* manager.getExisting);
    assert.equal(credential.token.accessToken, "stored-access");
    assert.equal(credential.relayOrigin, "https://relay.example.test");
    assert.deepEqual(requests, []);
    assert.equal(secrets.state.writes, 0);
  }).pipe(provideRefreshManager(recordingHttpClient(requests), secrets.layer));
});

it.effect.each(
  [
    { mismatch: "issuer", binding: { ...CURRENT_AUTHORITY, issuer: "https://clerk.other.test" } },
    { mismatch: "client", binding: { ...CURRENT_AUTHORITY, clientId: "oauth_client_other" } },
    {
      mismatch: "relay",
      binding: { ...CURRENT_AUTHORITY, relayOrigin: "https://relay.other.test" },
    },
    { mismatch: "unbound", binding: undefined },
  ].flatMap((row) => [
    { ...row, expiry: "unexpired", expiresAtEpochMs: Number.MAX_SAFE_INTEGER },
    { ...row, expiry: "expired", expiresAtEpochMs: 0 },
  ]),
)(
  "withholds an $expiry credential with a $mismatch mismatch and keeps it",
  ({ mismatch, binding, expiresAtEpochMs }) => {
    const requests: Array<string> = [];
    const original = encodeStoredToken({
      expiresAtEpochMs,
      ...(binding === undefined ? {} : { binding }),
    });
    const secrets = makeMemorySecrets(original);
    // A fresh layer per attempt stands in for a restart or retry.
    const attempt = Effect.gen(function* () {
      const manager = yield* CliTokenManager.CloudCliTokenManager;
      assert.equal(yield* manager.credentialStatus, mismatch);
      return yield* manager.getExisting.pipe(Effect.flip);
    }).pipe(provideRefreshManager(recordingHttpClient(requests), secrets.layer));
    return Effect.gen(function* () {
      for (const error of [yield* attempt, yield* attempt]) {
        assert.instanceOf(error, CliTokenManager.CloudCliCredentialBindingError);
        assert.equal(error.reason, mismatch);
        assert.include(error.message, "t3 connect login");
      }
      assert.deepEqual(requests, []);
      assert.equal(secrets.state.writes, 0);
      assert.deepEqual(secrets.state.stored, original);
    });
  },
);

it.effect.each([
  { expiry: "unexpired", expiresAtEpochMs: Number.MAX_SAFE_INTEGER },
  { expiry: "expired", expiresAtEpochMs: 0 },
])("withholds an $expiry credential while no relay is configured", ({ expiresAtEpochMs }) => {
  const requests: Array<string> = [];
  const original = encodeStoredToken({ expiresAtEpochMs, binding: CURRENT_AUTHORITY });
  const secrets = makeMemorySecrets(original);
  const { T3CODE_RELAY_URL: _relay, ...envWithoutRelay } = TEST_ENV;
  return Effect.gen(function* () {
    const manager = yield* CliTokenManager.CloudCliTokenManager;
    assert.equal(yield* manager.credentialStatus, "unconfigured");
    const error = yield* manager.getExisting.pipe(Effect.flip);
    assert.instanceOf(error, CliTokenManager.CloudCliCredentialRefreshError);
    assert.isFalse(error.requiresLogin);
    assert.deepEqual(requests, []);
    assert.equal(secrets.state.writes, 0);
    assert.deepEqual(secrets.state.stored, original);
  }).pipe(provideRefreshManager(recordingHttpClient(requests), secrets.layer, envWithoutRelay));
});

it.effect(
  "a new login replaces a mismatched record with one bound to the current authority",
  () => {
    const secrets = makeMemorySecrets(
      encodeStoredToken({
        expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
        binding: { ...CURRENT_AUTHORITY, relayOrigin: "https://relay.other.test" },
      }),
    );
    return Effect.gen(function* () {
      const manager = yield* CliTokenManager.CloudCliTokenManager;
      const login = yield* manager.loginHeadless(() => Effect.void).pipe(Effect.forkChild);
      yield* TestClock.adjust("5 seconds");
      yield* Fiber.join(login);
      const stored = secrets.state.stored;
      assert.isDefined(stored);
      assert.deepEqual(decodeStoredBinding(stored), { version: 2, binding: CURRENT_AUTHORITY });
      const rolledBack = yield* decodePreBindingStoredToken(new TextDecoder().decode(stored));
      assert.equal(rolledBack.accessToken, "access-token-1");
      const credential = Option.getOrThrow(yield* manager.getExisting);
      assert.equal(credential.token.accessToken, "access-token-1");
      assert.equal(credential.relayOrigin, CURRENT_AUTHORITY.relayOrigin);
    }).pipe(
      provideRefreshManager(
        HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              request.url.endsWith("/device_authorization")
                ? Response.json(JSON.parse(DEVICE_AUTHORIZATION_BODY))
                : new Response(tokenGranted.body, {
                    headers: { "content-type": "application/json" },
                  }),
            ),
          ),
        ),
        secrets.layer,
      ),
    );
  },
);

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))(
  "CliTokenManager.deviceAuthorizationLogin",
  (it) => {
    it.effect("requests a device code, shows it, and polls until Clerk grants the token", () =>
      Effect.gen(function* () {
        const server: DeviceFlowServer = {
          requests: [],
          tokenReplies: [oauthError("authorization_pending"), tokenGranted],
        };
        const prompts: Array<CliTokenManager.DeviceAuthorizationPrompt> = [];

        const fiber = yield* deviceAuthorizationLogin((prompt) =>
          Effect.sync(() => {
            prompts.push(prompt);
          }),
        ).pipe(Effect.provide(layerDeviceFlow(server)), provideTestEnv, Effect.forkChild);

        yield* TestClock.adjust(Duration.seconds(10));
        const { token, identity } = yield* Fiber.join(fiber);

        assert.deepEqual(prompts, [
          {
            verificationUri: "https://accounts.example.test/device",
            verificationUriComplete: "https://accounts.example.test/device?user_code=BCDF-GHJK",
            userCode: "BCDF-GHJK",
            expiresIn: Duration.seconds(600),
          },
        ]);
        assert.equal(token.accessToken, "access-token-1");
        assert.equal(token.refreshToken, "refresh-token-1");
        assert.equal(token.identity, "theo@example.test");
        assert.equal(identity, "theo@example.test");

        const authorization = server.requests[0]!;
        assert.equal(authorization.url, "https://clerk.example.test/oauth/device_authorization");
        assert.equal(authorization.params.get("client_id"), "oauth_client_test");
        assert.equal(authorization.params.get("scope"), "openid profile email offline_access");

        const polls = tokenRequests(server.requests);
        assert.lengthOf(polls, 2);
        for (const poll of polls) {
          assert.equal(poll.url, "https://clerk.example.test/oauth/token");
          assert.equal(
            poll.params.get("grant_type"),
            "urn:ietf:params:oauth:grant-type:device_code",
          );
          assert.equal(poll.params.get("device_code"), "device-code-1");
          assert.equal(poll.params.get("client_id"), "oauth_client_test");
        }
      }),
    );

    it.effect("retries a poll that never answers instead of waiting out the device code", () =>
      Effect.gen(function* () {
        const server: DeviceFlowServer = { requests: [], tokenReplies: ["stall", tokenGranted] };

        const fiber = yield* deviceAuthorizationLogin(() => Effect.void).pipe(
          Effect.provide(layerDeviceFlow(server)),
          provideTestEnv,
          Effect.forkChild,
        );
        // 5 s interval, a 10 s request timeout, then the 10 s slowed-down interval.
        yield* TestClock.adjust(Duration.seconds(25));

        assert.lengthOf(tokenRequests(server.requests), 2);
        const { token } = yield* Fiber.join(fiber);
        assert.equal(token.accessToken, "access-token-1");
      }),
    );

    it.effect("fails with a denied error when the user rejects the request", () =>
      Effect.gen(function* () {
        const server: DeviceFlowServer = {
          requests: [],
          tokenReplies: [oauthError("access_denied")],
        };

        const fiber = yield* deviceAuthorizationLogin(() => Effect.void).pipe(
          Effect.provide(layerDeviceFlow(server)),
          provideTestEnv,
          Effect.flip,
          Effect.forkChild,
        );
        yield* TestClock.adjust(Duration.seconds(5));
        const result = yield* Fiber.join(fiber);

        assert.instanceOf(result, CliTokenManager.CloudCliAuthorizationDeniedError);
        assert.lengthOf(tokenRequests(server.requests), 1);
      }),
    );
  },
);
