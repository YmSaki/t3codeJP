import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ManagedPolicyDocument } from "@t3tools/contracts/managedPolicy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpServer from "effect/http/HttpServer";
import * as NetAddress from "effect/net/NetAddress";
import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as EnvironmentKeys from "./environmentKeys.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ExternalLauncher from "../process/externalLauncher.ts";
import * as CliTokenManager from "./CliTokenManager.ts";
import * as CloudLink from "./CloudLink.ts";
import * as ConnectReachability from "./ConnectReachability.ts";
import * as ManagedEndpointRuntime from "./ManagedEndpointRuntime.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Semaphore from "effect/Semaphore";
const layerTestServerEnvironment = Layer.succeed(
  ServerEnvironment.ServerEnvironment,
  ServerEnvironment.ServerEnvironment.of({
    getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-1")),
    getDescriptor: Effect.succeed({
      environmentId: EnvironmentId.make("environment-1"),
      label: "test-host",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.0",
      capabilities: { repositoryIdentity: false },
    }),
  }),
);

const layerTestHttpServer = Layer.succeed(
  HttpServer.HttpServer,
  HttpServer.HttpServer.of({
    address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 3773),
    serve: () => Effect.void,
  }),
);

const makeEndpointRuntimeLayer = (appliedConfigs: Array<unknown>, lock: Semaphore.Semaphore) =>
  Layer.succeed(
    ManagedEndpointRuntime.CloudManagedEndpointRuntime,
    ManagedEndpointRuntime.CloudManagedEndpointRuntime.of({
      applyConfig: (config) =>
        Effect.sync(() => {
          appliedConfigs.push(config);
          return { status: "disabled" };
        }),
      inspectConnector: Effect.succeed(null),
      readinessChanged: Stream.never,
      recoveryRequests: Stream.never,
      requestRecovery: () => Effect.void,
      restartConnector: () => Effect.succeed(false),
      tunnelConnected: Stream.never,
      tunnelWanted: Stream.empty,
      withLinkStateLock: lock.withPermits(1),
    }),
  );

const makeBaseLayer = (policy?: ManagedPolicyDocument, officialConnectEnabled = false) => {
  const layerConfig = ServerConfig.layerTest(process.cwd(), { prefix: "t3-cloud-link-" }).pipe(
    Layer.provide(NodeServices.layer),
  );
  return Layer.mergeAll(
    NodeServices.layer,
    NodePlatformCrypto.layer,
    Layer.effect(
      ServerConfig.ServerConfig,
      Effect.map(ServerConfig.ServerConfig, (config) =>
        ServerConfig.ServerConfig.of({ ...config, officialConnectEnabled }),
      ),
    ).pipe(Layer.provide(layerConfig)),
    ServerSettings.ServerSettingsService.layerTest(),
    ManagedPolicy.layerTest(policy),
    SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer)),
    ServerEnvironment.layerIdentity.pipe(
      Layer.provide(layerConfig),
      Layer.provide(NodeServices.layer),
      Layer.provide(NodePlatformCrypto.layer),
    ),
  );
};

export const layerTestLink = (options: {
  readonly secrets: ServerSecretStore.ServerSecretStore["Service"];
  readonly http: HttpClient.HttpClient;
  readonly policy?: ManagedPolicyDocument;
  readonly officialConnectEnabled?: boolean;
  readonly requestCatchUp?: () => Effect.Effect<void>;
  readonly appliedConfigs?: Array<unknown>;
  readonly credentialRequests?: Array<
    Parameters<EnvironmentAuth.EnvironmentAuth["Service"]["issueConnectCredential"]>[0]
  >;
  readonly account?: CliTokenManager.CloudCliTokenManager["Service"]["getExistingForRelay"];
}) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const lock = yield* Semaphore.make(1);
      const base = makeBaseLayer(options.policy, options.officialConnectEnabled);
      const store = Layer.succeed(ServerSecretStore.ServerSecretStore, options.secrets);
      const runtime = makeEndpointRuntimeLayer(options.appliedConfigs ?? [], lock);
      const dependencies = Layer.mergeAll(
        base,
        store,
        runtime,
        layerTestServerEnvironment,
        layerTestHttpServer,
        Layer.succeed(HttpClient.HttpClient, options.http),
      );
      const tokens = CliTokenManager.layer.pipe(Layer.provide(ExternalLauncher.layer));
      const auth = Layer.effect(
        EnvironmentAuth.EnvironmentAuth,
        Effect.map(EnvironmentAuth.EnvironmentAuth, (real) =>
          EnvironmentAuth.EnvironmentAuth.of({
            ...real,
            issueConnectCredential: (input) =>
              Effect.sync(() => options.credentialRequests?.push(input)).pipe(
                Effect.andThen(real.issueConnectCredential(input)),
              ),
          }),
        ),
      ).pipe(Layer.provide(EnvironmentAuth.layer));
      return CloudLink.layerWithAwarenessCatchUp(
        options.requestCatchUp ?? (() => Effect.void),
      ).pipe(
        Layer.provide(EnvironmentKeys.layer),
        Layer.provide(auth),
        Layer.provide(ConnectReachability.layer),
        Layer.provide(
          Layer.effect(
            CliTokenManager.CloudCliTokenManager,
            Effect.map(CliTokenManager.CloudCliTokenManager, (real) =>
              CliTokenManager.CloudCliTokenManager.of({
                ...real,
                getExistingForRelay: options.account ?? real.getExistingForRelay,
              }),
            ),
          ).pipe(Layer.provide(tokens)),
        ),
        Layer.provide(dependencies),
      );
    }),
  );
