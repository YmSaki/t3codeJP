import { beforeEach, vi } from "vite-plus/test";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Layer from "effect/Layer";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { RelayMobileClientId } from "@t3tools/contracts/relay";
import {
  EnvironmentSupervisor,
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
} from "@t3tools/client-runtime/connection";
import { ManagedRelay } from "@t3tools/client-runtime/relay";
import { layerRemoteHttpClient, type RpcSession } from "@t3tools/client-runtime/rpc";
import * as HttpClient from "effect/http/HttpClient";

import * as MobileStorage from "../../persistence/mobile-storage";

import {
  linkEnvironmentToCloudWithPreference,
  updateLinkedEnvironmentLiveActivityPreference,
} from "./linkEnvironment";

vi.mock("expo-constants", () => ({
  default: {
    expoConfig: {
      extra: {
        relay: {
          url: "https://relay.example.test",
        },
      },
    },
  },
}));

vi.mock("expo-device", () => ({
  deviceType: 1,
  DeviceType: {
    UNKNOWN: 0,
    PHONE: 1,
    TABLET: 2,
    DESKTOP: 3,
    TV: 4,
  },
  osVersion: "18.4.1",
  modelName: "iPhone 15 Pro",
}));

vi.mock("react-native", () => ({
  Platform: {
    OS: "ios",
  },
}));

vi.mock("expo-secure-store", () => ({
  deleteItemAsync: vi.fn(),
  getItemAsync: vi.fn(),
  setItemAsync: vi.fn(),
}));

const savedConnection = {
  environmentId: EnvironmentId.make("env-1"),
  environmentLabel: "Desktop",
  pairingUrl: "https://desktop.example.test/",
  displayUrl: "https://desktop.example.test/",
  httpBaseUrl: "https://desktop.example.test/",
  wsBaseUrl: "wss://desktop.example.test/ws",
  bearerToken: "local-bearer",
};

const createProofMock = vi.fn(
  (input: { readonly method: string; readonly url: string; readonly accessToken?: string }) =>
    Effect.succeed(`dpop:${input.method}:${input.url}`),
);
const layerTestDpopSigner = Layer.succeed(
  ManagedRelay.ManagedRelayDpopSigner,
  ManagedRelay.ManagedRelayDpopSigner.of({
    thumbprint: Effect.succeed("client-proof-key-thumbprint"),
    createProof: (input) => createProofMock(input),
  }),
);

function layerCloudClient() {
  const layerHttpClient = layerRemoteHttpClient((input, init) => globalThis.fetch(input, init));
  return Layer.mergeAll(
    layerHttpClient,
    Layer.succeed(
      MobileStorage.MobileStorage,
      MobileStorage.MobileStorage.of({
        loadOrCreateAnalyticsDeviceId: Effect.die("Analytics must not participate in linking"),
        loadOrCreateAgentAwarenessDeviceId: Effect.succeed("device-1"),
        loadAgentAwarenessDeviceId: Effect.succeed("device-1"),
        loadAgentAwarenessRegistrationRecord: Effect.succeed(null),
        saveAgentAwarenessRegistrationRecord: () => Effect.void,
        clearAgentAwarenessRegistrationRecord: Effect.void,
        loadRecentThreadShortcuts: Effect.succeed([]),
        saveRecentThreadShortcuts: () => Effect.void,
      }),
    ),
    ManagedRelay.layer({
      relayUrl: "https://relay.example.test",
      clientId: RelayMobileClientId,
    }).pipe(Layer.provideMerge(layerTestDpopSigner), Layer.provide(layerHttpClient)),
  );
}

const withCloudServices = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    | HttpClient.HttpClient
    | ManagedRelay.ManagedRelayClient
    | ManagedRelay.ManagedRelayDpopSigner
    | MobileStorage.MobileStorage
  >,
) => effect.pipe(Effect.provide(layerCloudClient()));

const linkedSupervisor = Effect.gen(function* () {
  const target = new PrimaryConnectionTarget({
    environmentId: savedConnection.environmentId,
    label: savedConnection.environmentLabel,
    httpBaseUrl: savedConnection.httpBaseUrl,
    wsBaseUrl: savedConnection.wsBaseUrl,
  });
  return EnvironmentSupervisor.EnvironmentSupervisor.of({
    target,
    state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
    session: yield* SubscriptionRef.make(Option.none<RpcSession>()),
    prepared: yield* SubscriptionRef.make(
      Option.some<PreparedConnection>({
        environmentId: savedConnection.environmentId,
        label: savedConnection.environmentLabel,
        httpBaseUrl: savedConnection.httpBaseUrl,
        socketUrl: savedConnection.wsBaseUrl,
        httpAuthorization: { _tag: "Bearer", token: "local-bearer" },
        target,
      }),
    ),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  });
});

const linkPreparedEnvironment = (confirmPublishing = () => Promise.resolve(true)) =>
  Effect.flatMap(linkedSupervisor, (supervisor) =>
    withCloudServices(
      linkEnvironmentToCloudWithPreference({
        clerkToken: "clerk-token",
        cloudUserId: "user_123",
        confirmPublishing,
      }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor)),
    ),
  );

function validLinkProof() {
  return "signed-environment-link-jwt";
}

function validLinkResponse(environmentId = "env-1") {
  return {
    ok: true,
    environmentId,
    endpoint: {
      httpBaseUrl: "https://desktop.example.test/",
      wsBaseUrl: "wss://desktop.example.test/ws",
      providerKind: "manual",
    },
    endpointRuntime: null,
    relayIssuer: "https://relay.example.test",
    cloudUserId: "user_123",
    environmentCredential: "environment-credential",
    cloudMintPublicKey: "cloud-mint-public-key",
  };
}

function linkStateResponse(linked: boolean, publishAgentActivity: boolean) {
  return {
    linked,
    cloudUserId: linked ? "user_123" : null,
    relayUrl: linked ? "https://relay.example.test" : null,
    relayIssuer: linked ? "https://relay.example.test" : null,
    scopedActivityPublishing: true,
    publishAgentActivity,
  };
}

function validLinkChallengeResponse() {
  return {
    challenge: "link-challenge",
    expiresAt: "2026-05-25T00:05:00.000Z",
  };
}

function requestBodyText(body: BodyInit | null | undefined): string {
  return body instanceof Uint8Array ? new TextDecoder().decode(body) : String(body ?? "");
}

function installLinkFixture(options: {
  readonly initialPreference?: boolean;
  readonly failStage?: "relay-registration" | "configure-host" | "save-preferences";
  readonly mismatchedEnvironment?: boolean;
  readonly onChallenge?: () => void;
}) {
  const paths: string[] = [];
  let linked = false;
  let publish = options.initialPreference ?? false;
  let failStage = options.failStage;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = new URL(String(input)).pathname;
    paths.push(path);
    switch (path) {
      case "/api/connect/link-state":
        return Response.json(linkStateResponse(linked, publish));
      case "/api/connect/link-proof":
        return Response.json(validLinkProof());
      case "/v1/client/environment-link-challenges":
        if (options.onChallenge) {
          options.onChallenge();
          return new Promise<Response>((_, reject) =>
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
              once: true,
            }),
          );
        }
        return Response.json(validLinkChallengeResponse());
      case "/v1/client/environment-links":
        return failStage === "relay-registration"
          ? new Response("unavailable", { status: 503 })
          : Response.json(validLinkResponse(options.mismatchedEnvironment ? "other" : "env-1"));
      case "/api/connect/relay-config":
        if (failStage === "configure-host") return new Response("unavailable", { status: 500 });
        linked = true;
        return Response.json({ ok: true, endpointRuntimeStatus: { status: "disabled" } });
      case "/api/connect/preferences": {
        expect(linked).toBe(true);
        expect(JSON.parse(requestBodyText(init?.body))).toEqual({
          publishAgentActivity: true,
          expectedActivityDestination: {
            relayUrl: "https://relay.example.test",
            cloudUserId: "user_123",
          },
        });
        if (failStage === "save-preferences") return new Response("unavailable", { status: 500 });
        publish = true;
        return Response.json(linkStateResponse(linked, publish));
      }
      default:
        throw new Error(`Unexpected request: ${path}`);
    }
  });
  return {
    paths,
    preference: () => publish,
    changePreference: (value: boolean) => {
      publish = value;
    },
    allowAllRequests: () => {
      failStage = undefined;
    },
  };
}

describe("mobile cloud link environment client", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    createProofMock.mockClear();
  });

  it.effect("skips Live Activity updates when the environment has no prepared connection", () =>
    Effect.gen(function* () {
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: new PrimaryConnectionTarget({
          environmentId: savedConnection.environmentId,
          label: savedConnection.environmentLabel,
          httpBaseUrl: savedConnection.httpBaseUrl,
          wsBaseUrl: savedConnection.wsBaseUrl,
        }),
        state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
        session: yield* SubscriptionRef.make(Option.none<RpcSession>()),
        prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      });
      const result = yield* updateLinkedEnvironmentLiveActivityPreference(true).pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die("unexpected HTTP request")),
        ),
      );
      expect(result).toBe("disconnected");
    }),
  );

  it.effect.each([false, true])(
    "keeps host publication at %s when the relay rejects the link",
    (initialPreference) =>
      Effect.gen(function* () {
        const fixture = installLinkFixture({ initialPreference, failStage: "relay-registration" });
        const failure = yield* linkPreparedEnvironment().pipe(Effect.flip);
        expect(failure.linkProgress).toBeUndefined();
        expect(fixture.preference()).toBe(initialPreference);
        expect(fixture.paths).not.toContain("/api/connect/preferences");
      }),
  );

  it.effect("skips host and Relay mutations when the user declines activity publishing", () =>
    Effect.gen(function* () {
      const fixture = installLinkFixture({});
      yield* linkPreparedEnvironment(() => Promise.resolve(false));
      expect(fixture.paths).toEqual(["/api/connect/link-state"]);
    }),
  );

  it.effect("does not apply credentials issued for a different environment", () =>
    Effect.gen(function* () {
      const fixture = installLinkFixture({ mismatchedEnvironment: true });
      const failure = yield* linkPreparedEnvironment().pipe(Effect.flip);
      expect(failure.cause).toMatchObject({ stage: "invalid-registration" });
      expect(fixture.paths).not.toContain("/api/connect/relay-config");
      expect(fixture.preference()).toBe(false);
    }),
  );

  it.effect("leaves host publication off when the host did not confirm the link", () =>
    Effect.gen(function* () {
      const fixture = installLinkFixture({ failStage: "configure-host" });
      const failure = yield* linkPreparedEnvironment().pipe(Effect.flip);
      expect(failure.linkProgress).toBe("relay-registered");
      expect(fixture.paths).not.toContain("/api/connect/preferences");
      expect(fixture.preference()).toBe(false);
    }),
  );

  it.effect("retries just the activity setting after the host has confirmed its link", () =>
    Effect.gen(function* () {
      const fixture = installLinkFixture({ failStage: "save-preferences" });
      const failure = yield* linkPreparedEnvironment().pipe(Effect.flip);
      expect(failure.linkProgress).toBe("host-linked");
      expect(fixture.preference()).toBe(false);
      expect(fixture.paths).toContain("/api/connect/relay-config");
      fixture.paths.length = 0;
      fixture.allowAllRequests();

      expect(yield* linkPreparedEnvironment()).toBe("existing");
      expect(fixture.paths).toEqual([
        "/api/connect/link-state",
        "/api/connect/link-state",
        "/api/connect/preferences",
      ]);
      expect(fixture.preference()).toBe(true);
    }),
  );

  it.effect("does not overwrite a concurrent preference change on cancellation", () =>
    Effect.gen(function* () {
      const challengeStarted = Promise.withResolvers<void>();
      const fixture = installLinkFixture({ onChallenge: challengeStarted.resolve });
      const linking = yield* linkPreparedEnvironment().pipe(Effect.forkChild);
      yield* Effect.promise(() => challengeStarted.promise);
      fixture.changePreference(true);
      yield* Fiber.interrupt(linking);
      expect(fixture.paths).not.toContain("/api/connect/preferences");
      expect(fixture.preference()).toBe(true);
    }),
  );
});
