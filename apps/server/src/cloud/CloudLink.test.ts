// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect's Crypto has no generateKeyPairSync.
import * as NodeCrypto from "node:crypto";
import { EnvironmentId } from "@t3tools/contracts";
import { RELAY_MINT_REQUEST_TYP, signRelayJwt } from "@t3tools/shared/relayJwt";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as DesktopDeviceAccess from "./DesktopDeviceAccess.ts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { HttpClient, HttpClientResponse, HttpServer } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";
import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";

import * as EnvironmentKeys from "./environmentKeys.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as AgentAwarenessRelay from "../relay/AgentAwarenessRelay.ts";
import * as CliTokenManager from "./CliTokenManager.ts";
import * as CloudLink from "./CloudLink.ts";
import * as ConnectReachability from "./ConnectReachability.ts";
import * as ManagedEndpointRuntime from "./ManagedEndpointRuntime.ts";
import {
  CLOUD_LINKED_USER_ID,
  CLOUD_MINT_PUBLIC_KEY,
  encodeActivityDestination,
  encodeRelayConnection,
  HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET,
  PUBLISH_AGENT_ACTIVITY_SECRET,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_URL_SECRET,
} from "./config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";

const encode = (value: string) => new TextEncoder().encode(value);
const storedActivityConsent = encodeActivityDestination({
  relayUrl: "https://relay.test",
  cloudUserId: "cloud-user-1",
});

const cloudMintKeys = NodeCrypto.generateKeyPairSync("ed25519", {
  privateKeyEncoding: { format: "pem", type: "pkcs8" },
  publicKeyEncoding: { format: "pem", type: "spki" },
});

const withService = <A, E>(
  options: {
    readonly officialConnectEnabled?: boolean;
    readonly discover?: () => Response;
    readonly storedRelay?: string;
    readonly failHoldWrite?: boolean;
    readonly failActivityWrite?: boolean;
    readonly relayFails?: boolean;
    readonly failActivityRead?: boolean;
    readonly failHoldRead?: boolean;
    readonly holdFirstRelayCall?: {
      readonly started: () => void;
      readonly released: Promise<void>;
    };
    readonly configuredRelayUrl?: string;
  },
  body: (input: {
    readonly link: CloudLink.CloudLink["Service"];
    readonly preferences: { readonly update: CloudLink.CloudLink["Service"]["updatePreferences"] };
    readonly updateLiveActivityPreference: CloudLink.CloudLink["Service"]["updateLiveActivityPreference"];
    readonly mintCredential: CloudLink.CloudLink["Service"]["mintCredential"];
    readonly stored: Map<string, Uint8Array>;
    readonly relayCalls: Array<boolean>;
    readonly connectCredentialRequests: Array<
      Parameters<EnvironmentAuth.EnvironmentAuth["Service"]["issueConnectCredential"]>[0]
    >;
  }) => Effect.Effect<A, E, never>,
) =>
  Effect.gen(function* () {
    const stored = new Map<string, Uint8Array>([
      [CliTokenManager.DESKTOP_DEVICE_TOKEN_SECRET, encode("desktop")],
      ["cloud-cli-oauth-token", encode("private")],
      [RELAY_URL_SECRET, encode(options.storedRelay ?? "https://relay.test")],
      [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, encode("credential")],
      [HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET, encode("false")],
      [PUBLISH_AGENT_ACTIVITY_SECRET, encode("false")],
      [CLOUD_MINT_PUBLIC_KEY, encode(cloudMintKeys.publicKey)],
      [CLOUD_LINKED_USER_ID, encode("cloud-user-1")],
    ]);
    const relayCalls: Array<boolean> = [];
    const connectCredentialRequests: Array<
      Parameters<EnvironmentAuth.EnvironmentAuth["Service"]["issueConnectCredential"]>[0]
    > = [];
    const fetch: typeof globalThis.fetch = Object.assign(
      (_input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
        const payload = JSON.parse(String(init?.body)) as { holdWebhooksWhileOffline: boolean };
        relayCalls.push(payload.holdWebhooksWhileOffline);
        if (relayCalls.length === 1 && options.holdFirstRelayCall) {
          options.holdFirstRelayCall.started();
          return options.holdFirstRelayCall.released.then(() => Response.json(payload));
        }
        return options.relayFails
          ? Promise.resolve(new Response("unavailable", { status: 503 }))
          : Promise.resolve(Response.json(payload));
      },
      { preconnect: () => {} },
    );
    const linkStateLock = yield* Semaphore.make(1);
    const layerDependencies = Layer.mergeAll(
      ServerSettings.ServerSettingsService.layerTest(),
      Layer.mock(ServerSecretStore.ServerSecretStore)({
        get: (name) =>
          (options.failActivityRead && name === PUBLISH_AGENT_ACTIVITY_SECRET) ||
          (options.failHoldRead && name === HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET)
            ? Effect.fail(
                new ServerSecretStore.SecretStoreReadError({
                  resource: name,
                  cause: new Error("busy"),
                }),
              )
            : Effect.succeed(Option.fromNullishOr(stored.get(name))),
        set: (name, value) =>
          (options.failHoldWrite && name === HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET) ||
          (options.failActivityWrite && name === PUBLISH_AGENT_ACTIVITY_SECRET)
            ? Effect.fail(
                new ServerSecretStore.SecretStorePersistError({
                  resource: name,
                  cause: new Error("read-only"),
                }),
              )
            : Effect.sync(() => void stored.set(name, value)),
        remove: (name) => Effect.sync(() => void stored.delete(name)),
        create: (name, value) => Effect.sync(() => void stored.set(name, value)),
      }),
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-1")),
      }),
      Layer.mock(AgentAwarenessRelay.AgentAwarenessRelay)({ requestCatchUp: () => Effect.void }),
      Layer.mock(ManagedEndpointRuntime.CloudManagedEndpointRuntime)({
        withLinkStateLock: linkStateLock.withPermits(1),
        applyConfig: () => Effect.succeed({ status: "disabled" as const }),
      }),
      ManagedPolicy.layerTest(),
      Layer.mock(ConnectReachability.ConnectReachability)({
        latest: Effect.succeedNone,
      }),
      Layer.mock(EnvironmentAuth.EnvironmentAuth)({
        issueConnectCredential: (input) =>
          Effect.sync(() => {
            connectCredentialRequests.push(input);
            return { credential: "pairing-credential", expiresAt: DateTime.makeUnsafe(120_000) };
          }),
      }),
      Layer.mock(CliTokenManager.CloudCliTokenManager)({
        getExistingForRelay: (relayOrigin) =>
          Effect.succeedSome({
            relayOrigin,
            token: {
              accessToken: "device-access",
              refreshToken: "refresh",
              expiresAtEpochMs: 300000,
            },
          }),
      }),
      Layer.mock(HttpServer.HttpServer)({
        address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 3773),
      }),
      Layer.mock(ServerConfig.ServerConfig)({
        officialConnectEnabled: options.officialConnectEnabled === true,
      } as ServerConfig.ServerConfig["Service"]),
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.sync(() => {
            assert.equal(request.method, "GET");
            assert.equal(request.url, "https://relay.t3.codes/v1/environments");
            assert.equal(request.headers.authorization, "Bearer device-access");
            if (!options.discover) throw new Error("unexpected discovery");
            return HttpClientResponse.fromWeb(request, options.discover());
          }),
        ),
      ),
      NodeServices.layer,
      NodePlatformCrypto.layer,
    );
    return yield* Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      return yield* body({
        link,
        preferences: { update: link.updatePreferences },
        updateLiveActivityPreference: link.updateLiveActivityPreference,
        mintCredential: link.mintCredential,
        stored,
        relayCalls,
        connectCredentialRequests,
      });
    }).pipe(
      Effect.provide(
        CloudLink.layer.pipe(
          // The mocked secret store cannot create a key pair, and no test reads the signature.
          Layer.provide(
            Layer.mock(EnvironmentKeys.EnvironmentSigningKey)({
              publicKey: "",
              sign: () => Effect.succeed("environment-signed-proof"),
            }),
          ),
          Layer.provide(layerDependencies),
        ),
      ),
      Effect.provideService(FetchHttpClient.Fetch, fetch),
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnv({
            env: { T3CODE_RELAY_URL: options.configuredRelayUrl ?? "https://relay.test" },
          }),
        ),
      ),
    );
  });

it.effect("sends no preference to a linked relay that is not the configured one", () =>
  withService(
    { configuredRelayUrl: "https://new-relay.test" },
    ({ preferences, updateLiveActivityPreference, stored, relayCalls }) =>
      Effect.gen(function* () {
        const error = yield* preferences
          .update({ publishAgentActivity: true, holdWebhooksWhileOffline: true })
          .pipe(Effect.flip);
        assert.equal(error._tag, "CloudLinkRelayMismatchError");
        assert.deepEqual(yield* updateLiveActivityPreference(true), { ok: false });
        assert.deepEqual(relayCalls, []);
        assert.equal(
          new TextDecoder().decode(stored.get(HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET)),
          "false",
        );
      }),
  ),
);

it.effect("refuses to enable publication after the environment is unlinked", () =>
  withService({}, ({ preferences, stored }) =>
    Effect.gen(function* () {
      stored.delete(CLOUD_LINKED_USER_ID);
      const error = yield* preferences.update({ publishAgentActivity: true }).pipe(Effect.flip);
      assert.equal(error._tag, "CloudLinkNotLinkedError");
      assert.equal(new TextDecoder().decode(stored.get(PUBLISH_AGENT_ACTIVITY_SECRET)), "false");
    }),
  ),
);

it.effect("rejects writes intended for a different activity destination", () =>
  withService({}, ({ preferences, stored }) =>
    Effect.gen(function* () {
      const error = yield* preferences
        .update({
          publishAgentActivity: true,
          expectedActivityDestination: {
            relayUrl: "https://old-relay.test",
            cloudUserId: "cloud-user-1",
          },
        })
        .pipe(Effect.flip);
      assert.equal(error._tag, "CloudLinkActivityDestinationChangedError");
      assert.equal(new TextDecoder().decode(stored.get(PUBLISH_AGENT_ACTIVITY_SECRET)), "false");
    }),
  ),
);

it.effect("tells the relay before saving the hold setting locally", () =>
  withService({}, ({ preferences, stored, relayCalls }) =>
    Effect.gen(function* () {
      yield* preferences.update({ publishAgentActivity: true, holdWebhooksWhileOffline: true });
      assert.deepEqual(relayCalls, [true]);
      assert.equal(
        new TextDecoder().decode(stored.get(HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET)),
        "true",
      );
    }),
  ),
);

it.effect("puts the relay back when the local save fails", () =>
  withService({ failHoldWrite: true }, ({ preferences, stored, relayCalls }) =>
    Effect.gen(function* () {
      const error = yield* preferences
        .update({ publishAgentActivity: true, holdWebhooksWhileOffline: true })
        .pipe(Effect.flip);
      assert.deepInclude(error, {
        _tag: "CloudLinkInternalError",
        operation: "persist-preferences",
      });
      assert.deepEqual(relayCalls, [true, false]);
      assert.equal(
        new TextDecoder().decode(stored.get(HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET)),
        "false",
      );
    }),
  ),
);

it.effect("leaves the relay untouched when the activity setting can't be saved", () =>
  withService({ failActivityWrite: true }, ({ preferences, stored, relayCalls }) =>
    Effect.gen(function* () {
      const error = yield* preferences
        .update({ publishAgentActivity: true, holdWebhooksWhileOffline: true })
        .pipe(Effect.flip);
      assert.deepInclude(error, {
        _tag: "CloudLinkInternalError",
        operation: "persist-preferences",
      });
      assert.deepEqual(relayCalls, []);
      assert.equal(
        new TextDecoder().decode(stored.get(HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET)),
        "false",
      );
    }),
  ),
);

it.effect("keeps both settings unchanged when the relay refuses the hold change", () =>
  withService({ relayFails: true }, ({ preferences, stored }) =>
    Effect.gen(function* () {
      yield* preferences
        .update({ publishAgentActivity: true, holdWebhooksWhileOffline: true })
        .pipe(Effect.flip);
      assert.equal(new TextDecoder().decode(stored.get(PUBLISH_AGENT_ACTIVITY_SECRET)), "false");
      assert.equal(
        new TextDecoder().decode(stored.get(HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET)),
        "false",
      );
    }),
  ),
);

it.effect("two overlapping updates are applied one after the other", () => {
  let release!: () => void;
  let started!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const firstAtRelay = new Promise<void>((resolve) => {
    started = resolve;
  });
  return withService({ holdFirstRelayCall: { started, released } }, ({ preferences, stored }) =>
    Effect.gen(function* () {
      const first = yield* preferences
        .update({ publishAgentActivity: true, holdWebhooksWhileOffline: true })
        .pipe(Effect.forkChild);
      yield* Effect.promise(() => firstAtRelay);
      const second = yield* preferences
        .update({ publishAgentActivity: false, holdWebhooksWhileOffline: false })
        .pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      assert.equal(
        new TextDecoder().decode(stored.get(PUBLISH_AGENT_ACTIVITY_SECRET)),
        storedActivityConsent,
      );
      release();
      yield* Fiber.join(first);
      yield* Fiber.join(second);
      assert.equal(new TextDecoder().decode(stored.get(PUBLISH_AGENT_ACTIVITY_SECRET)), "false");
      assert.equal(
        new TextDecoder().decode(stored.get(HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET)),
        "false",
      );
    }),
  );
});

it.effect("an update the client walks away from still finishes", () => {
  let release!: () => void;
  let started!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const atRelay = new Promise<void>((resolve) => {
    started = resolve;
  });
  return withService({ holdFirstRelayCall: { started, released } }, ({ preferences, stored }) =>
    Effect.gen(function* () {
      const update = yield* preferences
        .update({ publishAgentActivity: true, holdWebhooksWhileOffline: true })
        .pipe(Effect.forkChild);
      yield* Effect.promise(() => atRelay);
      const interrupted = yield* Fiber.interrupt(update).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      release();
      yield* Fiber.join(interrupted);
      assert.equal(
        new TextDecoder().decode(stored.get(PUBLISH_AGENT_ACTIVITY_SECRET)),
        storedActivityConsent,
      );
      assert.equal(
        new TextDecoder().decode(stored.get(HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET)),
        "true",
      );
    }),
  );
});

it.effect("mints a T3 Connect credential under the host's device approval setting", () =>
  withService({}, ({ mintCredential, connectCredentialRequests, stored }) =>
    Effect.gen(function* () {
      const before = new Set(stored.keys());
      const proof = yield* signRelayJwt({
        privateKey: cloudMintKeys.privateKey,
        typ: RELAY_MINT_REQUEST_TYP,
        payload: {
          iss: "https://relay.test",
          aud: "t3-env:environment-1",
          sub: "cloud-user-1",
          // Longer than a file name can be, and not one: the marker is named by a digest.
          jti: "../mint-jti-1".padEnd(300, "x"),
          iat: 0,
          exp: 60,
          environmentId: "environment-1",
          clientProofKeyThumbprint: "client-jkt",
          cnf: { jkt: "client-jkt" },
          nonce: "mint-nonce-1",
          scope: ["environment:connect"],
        },
      }).pipe(Effect.provide(NodePlatformCrypto.layerSignature));
      yield* mintCredential({ proof });
      assert.deepEqual(connectCredentialRequests, [
        { proofKeyThumbprint: "client-jkt", requireApproval: false },
      ]);
      const markers = [...stored.keys()].filter((name) => !before.has(name)).toSorted();
      assert.lengthOf(markers, 2);
      assert.match(markers[0]!, /^cloud-mint-jti-[0-9a-f]{64}$/);
      assert.match(markers[1]!, /^cloud-mint-nonce-[0-9a-f]{64}$/);
    }),
  ),
);

it.effect("drops stored official credentials on opt-out and rejects relinking", () =>
  withService({ storedRelay: "https://relay.t3.codes" }, ({ link, stored }) =>
    Effect.gen(function* () {
      assert.isFalse(stored.has(RELAY_URL_SECRET));
      assert.isFalse(stored.has(RELAY_ENVIRONMENT_CREDENTIAL_SECRET));
      assert.isFalse(stored.has(CliTokenManager.DESKTOP_DEVICE_TOKEN_SECRET));
      assert.deepEqual(stored.get("cloud-cli-oauth-token"), encode("private"));
      assert.deepEqual(yield* link.deviceAccess("start"), { status: "unavailable" });
      assert.deepEqual(yield* link.deviceAccess("discover"), { status: "unavailable" });
      const error = yield* link
        .applyRelayConfig({
          relayUrl: "https://relay.t3.codes",
          environmentCredential: "credential",
          cloudUserId: "user",
          cloudMintPublicKey: cloudMintKeys.publicKey,
          endpointRuntime: null,
        })
        .pipe(Effect.flip);
      assert.equal(error._tag, "CloudLinkOriginInvalidError");
    }),
  ),
);

it.effect("discovers other managed PCs on the desktop account and forgets them on unlink", () => {
  let offline = true;
  const machine = (environmentId: string, url: string, providerKind = "cloudflare_tunnel") => ({
    environmentId,
    label: "Laptop",
    linkedAt: "2026-01-01T00:00:00Z",
    endpoint: { httpBaseUrl: url, wsBaseUrl: "wss://remote.example", providerKind },
  });
  return withService(
    {
      officialConnectEnabled: true,
      storedRelay: "https://relay.t3.codes",
      discover: () =>
        offline
          ? new Response(null, { status: 503 })
          : Response.json({
              environments: [
                machine("environment-1", "https://self.example"),
                machine("environment-2", "https://remote.example/"),
                machine("environment-2", "https://remote.example/"),
                machine("environment-3", "https://other.example"),
                machine("environment-4", "http://insecure.example"),
                machine("environment-5", "https://not-a-tunnel.example", "manual"),
              ],
            }),
    },
    ({ link }) =>
      Effect.gen(function* () {
        assert.deepEqual(yield* link.deviceAccess("discover"), { status: "unavailable" });
        offline = false;
        assert.deepEqual(yield* link.deviceAccess("discover"), {
          status: "discovered",
          environments: [
            {
              environmentId: EnvironmentId.make("environment-2"),
              label: "Laptop",
              host: "https://remote.example",
            },
            {
              environmentId: EnvironmentId.make("environment-3"),
              label: "Laptop",
              host: "https://other.example",
            },
          ],
        });
        yield* link.unlink();
        assert.deepEqual(yield* link.deviceAccess("discover"), { status: "idle" });
      }),
  );
});

it.effect("keeps an opted-in link across restarts and rejects a mixed issuer", () =>
  withService(
    { officialConnectEnabled: true, storedRelay: "https://relay.t3.codes" },
    ({ link, stored }) =>
      Effect.gen(function* () {
        assert.isTrue(stored.has(RELAY_ENVIRONMENT_CREDENTIAL_SECRET));
        const result = yield* link.applyRelayConfig({
          relayUrl: "https://relay.t3.codes",
          environmentCredential: "updated",
          cloudUserId: "cloud-user-1",
          cloudMintPublicKey: cloudMintKeys.publicKey,
          endpointRuntime: null,
        });
        assert.isTrue(result.ok);
        assert.deepEqual(
          stored.get(RELAY_ENVIRONMENT_CREDENTIAL_SECRET),
          encode(
            encodeRelayConnection({
              url: "https://relay.t3.codes",
              issuer: "https://relay.t3.codes",
              environmentCredential: "updated",
            }),
          ),
        );
        const error = yield* link
          .applyRelayConfig({
            relayUrl: "https://relay.t3.codes",
            relayIssuer: "https://relay.test",
            environmentCredential: "credential",
            cloudUserId: "user",
            cloudMintPublicKey: cloudMintKeys.publicKey,
            endpointRuntime: null,
          })
          .pipe(Effect.flip);
        assert.equal(error._tag, "CloudLinkOriginInvalidError");
      }),
  ),
);

it.effect("unlinks on startup and refuses to link when the policy turns Connect off", () =>
  Effect.gen(function* () {
    const stored = new Map<string, Uint8Array>([
      [CLOUD_LINKED_USER_ID, encode("user-1")],
      [RELAY_URL_SECRET, encode("https://relay.test")],
    ]);
    const appliedConfigs: Array<unknown> = [];
    const layerDependencies = Layer.mergeAll(
      ServerSettings.ServerSettingsService.layerTest(),
      Layer.mock(ServerSecretStore.ServerSecretStore)({
        get: (name) => Effect.succeed(Option.fromNullishOr(stored.get(name))),
        set: (name, value) => Effect.sync(() => void stored.set(name, value)),
        remove: (name) => Effect.sync(() => void stored.delete(name)),
      }),
      Layer.mock(ServerEnvironment.ServerEnvironment)({}),
      Layer.mock(AgentAwarenessRelay.AgentAwarenessRelay)({}),
      Layer.mock(ManagedEndpointRuntime.CloudManagedEndpointRuntime)({
        withLinkStateLock: (effect) => effect,
        applyConfig: (config) =>
          Effect.sync(() => {
            appliedConfigs.push(config);
            return { status: "disabled" as const };
          }),
      }),
      ManagedPolicy.layerTest({
        schemaVersion: 1,
        organization: "Example Corp",
        limits: { connect: false },
      }),
      Layer.mock(ConnectReachability.ConnectReachability)({}),
      Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
      Layer.mock(CliTokenManager.CloudCliTokenManager)({}),
      Layer.mock(HttpServer.HttpServer)({
        address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 3773),
      }),
      Layer.mock(ServerConfig.ServerConfig)({} as ServerConfig.ServerConfig["Service"]),
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.die("unused")),
      ),
      NodeServices.layer,
      NodePlatformCrypto.layer,
    );
    yield* Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      assert.isFalse(stored.has(CLOUD_LINKED_USER_ID));
      assert.deepEqual(appliedConfigs, [null]);

      const applyError = yield* link.applyRelayConfig({} as never).pipe(Effect.flip);
      const mintError = yield* link.mintCredential({} as never).pipe(Effect.flip);
      assert.equal(applyError.message, "Example Corp's policy does not allow T3 Connect.");
      assert.equal(mintError._tag, "ManagedPolicyRefusedError");
    }).pipe(
      Effect.provide(
        CloudLink.layer.pipe(
          // These tests never sign proofs; the mocked secret store cannot create a key pair.
          Layer.provide(Layer.mock(EnvironmentKeys.EnvironmentSigningKey)({ publicKey: "" })),
          Layer.provide(layerDependencies),
        ),
      ),
    );
  }),
);

it.effect("requires device approval, cancels a pending grant and retries failed removal", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const prompted = yield* Deferred.make<void>();
      const approved = yield* Deferred.make<void>();
      const linked = yield* Deferred.make<void>();
      let shared = false;
      let cleared = false;
      let attempts = 0;
      let offline = true;
      const access = yield* DesktopDeviceAccess.make({
        discover: Effect.die("unexpected discovery"),
        tokens: {
          loginHeadless: (prompt) =>
            Effect.gen(function* () {
              attempts++;
              yield* prompt({
                verificationUri: "https://accounts.t3.codes/device",
                verificationUriComplete: undefined,
                userCode: "TEST-CODE",
                expiresIn: Duration.minutes(10),
              });
              yield* Deferred.succeed(prompted, undefined);
              yield* Deferred.await(approved);
              return { accessToken: "access", refreshToken: "refresh", expiresAtEpochMs: 300000 };
            }),
          clear: Effect.sync(() => {
            cleared = true;
          }),
        },
        read: Effect.sync(() => ({ status: shared ? ("linked" as const) : ("idle" as const) })),
        link: Effect.gen(function* () {
          shared = true;
          yield* Deferred.succeed(linked, undefined);
        }),
        disconnect: Effect.gen(function* () {
          shared = false;
          if (offline) return yield* Effect.fail("offline");
        }),
      });
      yield* access("start");
      yield* Deferred.await(prompted);
      assert.deepEqual(yield* access("discover"), { status: "idle" });
      assert.deepEqual(yield* access("start"), {
        status: "pending",
        verificationUrl: "https://accounts.t3.codes/device",
        userCode: "TEST-CODE",
      });
      assert.equal(attempts, 1);
      assert.deepEqual(yield* access("cancel"), { status: "idle" });
      assert.isFalse(shared);
      yield* access("start");
      yield* Deferred.succeed(approved, undefined);
      yield* Deferred.await(linked);
      assert.equal(attempts, 2);
      assert.isTrue(shared);
      assert.deepEqual(yield* access("disconnect"), { status: "unlink-failed" });
      assert.isFalse(shared);
      assert.isFalse(cleared);
      offline = false;
      assert.deepEqual(yield* access("disconnect"), { status: "idle" });
      assert.isTrue(cleared);
    }),
  ),
);
