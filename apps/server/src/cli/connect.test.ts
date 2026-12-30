// oxlint-disable-next-line effecttsgo/node-builtin-import -- CLI integration exercises the Node HTTP boundary.
import * as NodeHttp from "node:http";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as RelayClient from "@t3tools/shared/relayClient";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestConsole from "effect/testing/TestConsole";
import * as Command from "effect/cli/Command";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import * as SecretStorePlatform from "../auth/SecretStorePlatform.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { makeCli } from "../binCli.ts";
import { CLOUD_CLI_DESIRED_LINK_SECRET } from "../cloud/CliState.ts";
import * as CliTokenManager from "../cloud/CliTokenManager.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ExternalLauncher from "../process/externalLauncher.ts";
import {
  CLOUD_ENDPOINT_RUNTIME_CONFIG,
  CLOUD_LINKED_USER_ID,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_URL_SECRET,
} from "../cloud/config.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import { authorizeCli, acquireRelayClientForLink, unlinkRelayEnvironment } from "./connect.ts";
import { resolveHostCliCommand } from "./invocation.ts";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerConfig from "../config.ts";
const layerStore = (overrides: Partial<ServerSecretStore.ServerSecretStore["Service"]>) =>
  Layer.effect(
    ServerSecretStore.ServerSecretStore,
    Effect.map(ServerSecretStore.ServerSecretStore, (store) =>
      ServerSecretStore.ServerSecretStore.of({ ...store, ...overrides }),
    ),
  ).pipe(
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(SecretStorePlatform.layerMemory()),
    Layer.provide(SqlitePersistence.layerMemory),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-cli-connect-" })),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.orDie,
  );
const managedExecutable = {
  status: "available",
  executablePath: "/tmp/cloudflared",
  source: "managed",
  version: RelayClient.CLOUDFLARED_VERSION,
} as const;

it.effect("does not install the relay client when the user declines the managed download", () =>
  Effect.gen(function* () {
    let installCalls = 0;
    const result = yield* acquireRelayClientForLink(
      {
        resolve: Effect.succeed({
          status: "missing",
          version: RelayClient.CLOUDFLARED_VERSION,
        }),
        install: Effect.sync(() => {
          installCalls += 1;
          return managedExecutable;
        }),
        installWithProgress: () =>
          Effect.sync(() => {
            installCalls += 1;
            return managedExecutable;
          }),
        pruneManagedVersions: Effect.void,
      },
      () => Effect.succeed(false),
      () => Effect.void,
    );

    assert.isTrue(Option.isNone(result));
    assert.equal(installCalls, 0);
  }),
);

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, SecretStorePlatform.layerMemory()))(
  "t3 connect unlink relay revocation",
  (it) => {
    const runUnlink = (boundRelayOrigin: string, failSend = false) =>
      Effect.gen(function* () {
        const requests: Array<string> = [];
        const stored = new TextEncoder().encode(
          JSON.stringify({
            accessToken: "cli-access",
            refreshToken: "cli-refresh",
            expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
            version: 2,
            binding: {
              issuer: "https://clerk.example.test",
              clientId: "oauth_client_test",
              relayOrigin: boundRelayOrigin,
            },
          }),
        );
        let persisted: Uint8Array | undefined = stored;
        const fetchOptions: Array<RequestInit | undefined> = [];
        let writes = 0;
        const result = yield* unlinkRelayEnvironment().pipe(
          Effect.provide(
            CliTokenManager.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  layerStore({
                    get: () => Effect.sync(() => Option.fromNullishOr(persisted)),
                    set: (_name, value) =>
                      Effect.sync(() => {
                        persisted = new Uint8Array(value);
                        writes++;
                      }),
                    remove: () =>
                      Effect.sync(() => {
                        persisted = undefined;
                        writes++;
                      }),
                  }),
                  ExternalLauncher.layer,
                ),
              ),
            ),
          ),
          Effect.result,
          Effect.provide(FetchHttpClient.layer),
          Effect.provideService(FetchHttpClient.Fetch, async (input, init) => {
            fetchOptions.push(init);
            const headers = new Headers(init?.headers);
            requests.push(`${init?.method} ${String(input)} ${headers.get("authorization")}`);
            if (failSend) throw new TypeError("fetch failed: redirect rejected");
            return Response.json({ ok: true });
          }),
          Effect.provideService(
            ServerEnvironment.ServerEnvironmentIdentity,
            ServerEnvironment.ServerEnvironmentIdentity.of({
              getEnvironmentId: Effect.succeed(EnvironmentId.make("env_123")),
            }),
          ),
          Effect.provide(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({
                env: {
                  T3CODE_CLERK_PUBLISHABLE_KEY: "pk_test_Y2xlcmsuZXhhbXBsZS50ZXN0JA==",
                  T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "oauth_client_test",
                  T3CODE_RELAY_URL: "https://relay.example.test",
                },
              }),
            ),
          ),
        );
        assert.deepEqual(persisted, stored);
        assert.equal(writes, 0);
        return { result, requests, fetchOptions };
      });

    it.effect("revokes through the relay the credential is bound to", () =>
      Effect.gen(function* () {
        const { result, requests, fetchOptions } = yield* runUnlink("https://relay.example.test");

        assert.equal(result._tag, "Success");
        if (result._tag === "Success") assert.deepEqual(result.success, { status: "revoked" });
        assert.equal(fetchOptions[0]?.redirect, "error");
        assert.deepEqual(requests, [
          "DELETE https://relay.example.test/v1/client/environment-links/env_123 Bearer cli-access",
        ]);
      }),
    );

    it.effect(
      "rejects redirects at the Fetch boundary on unlink without changing credentials",
      () =>
        Effect.gen(function* () {
          const { result, requests, fetchOptions } = yield* runUnlink(
            "https://relay.example.test",
            true,
          );
          assert.equal(result._tag, "Failure");
          assert.lengthOf(requests, 1);
          assert.equal(fetchOptions[0]?.redirect, "error");
        }),
    );

    it.effect("sends nothing when the credential is bound to another relay", () =>
      Effect.gen(function* () {
        const { result, requests } = yield* runUnlink("https://relay.other.test");

        assert.equal(result._tag, "Success");
        if (result._tag === "Success")
          assert.deepEqual(result.success, { status: "not-authenticated" });
        assert.deepEqual(requests, []);
      }),
    );
  },
);

it.layer(
  Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    SecretStorePlatform.layerMemory(),
    NetService.layer,
    FetchHttpClient.layer,
  ),
)("t3 connect next steps", (it) => {
  it.effect.each([
    { subcommand: "status", hint: "connect link" },
    { subcommand: "publish", hint: "connect login" },
  ])("t3 connect $subcommand names `t3 $hint` with --base-dir", ({ subcommand, hint }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-connect-hint-test-" });

      yield* Command.runWith(yield* makeCli({ cloudEnabled: true }), { version: "0.0.0" })([
        "connect",
        subcommand,
        "--base-dir",
        baseDir,
      ]);

      const { command } = yield* resolveHostCliCommand(hint, ["--base-dir", baseDir]);
      assert.include((yield* TestConsole.logLines).join("\n"), `\`${command}\``);
    }).pipe(
      Effect.scoped,
      Effect.provideService(HostProcess.Environment, {}),
      Effect.provide(
        Layer.mergeAll(
          ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
          Layer.fresh(TestConsole.layer),
        ),
      ),
    ),
  );
});

it.layer(
  Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    SecretStorePlatform.layerMemory(),
    NetService.layer,
    FetchHttpClient.layer,
  ),
)("t3 connect unlink and status", (it) => {
  const runConnect = (
    recordedPid: number,
    options?: {
      readonly portFreed?: boolean;
      readonly command?: "unlink" | "status" | "publish";
      readonly linkMode?: "managed" | "publish_only";
      /** Linked from desktop, web, or mobile: no CLI-desired link is stored. */
      readonly linkedByApp?: boolean;
      readonly appLinkRelayUrl?: string;
      /** A stored CLI sign-in bound to this relay, or a pre-binding record when `"unbound"`. */
      readonly cliTokenRelay?: string;
    },
  ) =>
    Effect.gen(function* () {
      const requests: Array<string> = [];
      const warnings: Array<string> = [];
      const server = yield* Effect.acquireRelease(
        Effect.callback<NodeHttp.Server>((resume) => {
          const listening = NodeHttp.createServer((request, response) => {
            requests.push(`${request.method} ${request.url}`);
            response.writeHead(200, { "content-type": "application/json" });
            response.end(JSON.stringify({ ok: true, endpointRuntimeStatus: null }));
          });
          listening.listen(0, "127.0.0.1", () => resume(Effect.succeed(listening)));
        }),
        (listening) => Effect.sync(() => listening.close()),
      );
      const address = server.address();
      if (address === null || typeof address === "string") {
        return yield* Effect.die(new Error("Expected a TCP address"));
      }
      if (options?.portFreed) {
        yield* Effect.callback<void>((resume) => {
          server.close(() => resume(Effect.void));
        });
      }

      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-connect-unlink-test-" });
      const state = yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: address.port,
      });
      yield* persistServerRuntimeState({
        path: `${baseDir}/userdata/server-runtime.json`,
        state: { ...state, pid: recordedPid },
      });
      if (options?.command === "status" || options?.command === "publish") {
        // Status asks the server for reachability only for a managed link.
        yield* fs.makeDirectory(`${baseDir}/userdata/secrets`, { recursive: true });
        yield* options.linkedByApp
          ? Effect.all([
              fs.writeFileString(
                `${baseDir}/userdata/secrets/${CLOUD_LINKED_USER_ID}.bin`,
                "user_app_linked",
              ),
              fs.writeFileString(
                `${baseDir}/userdata/secrets/${CLOUD_ENDPOINT_RUNTIME_CONFIG}.bin`,
                "{}",
              ),
              fs.writeFileString(
                `${baseDir}/userdata/secrets/${RELAY_ENVIRONMENT_CREDENTIAL_SECRET}.bin`,
                "relay_credential",
              ),
              fs.writeFileString(
                `${baseDir}/userdata/secrets/${RELAY_URL_SECRET}.bin`,
                options.appLinkRelayUrl ?? "https://relay.example.test",
              ),
            ])
          : fs.writeFileString(
              `${baseDir}/userdata/secrets/${CLOUD_CLI_DESIRED_LINK_SECRET}.bin`,
              options.linkMode ?? "managed",
            );
        if (options.cliTokenRelay !== undefined) {
          yield* fs.writeFileString(
            `${baseDir}/userdata/secrets/cloud-cli-oauth-token.bin`,
            JSON.stringify({
              accessToken: "stored-access",
              refreshToken: "stored-refresh",
              expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
              ...(options.cliTokenRelay === "unbound"
                ? {}
                : {
                    version: 2,
                    binding: {
                      issuer: "https://clerk.example.test",
                      clientId: "oauth_client_test",
                      relayOrigin: options.cliTokenRelay,
                    },
                  }),
            }),
          );
        }
      }

      yield* Command.runWith(yield* makeCli({ cloudEnabled: true }), { version: "0.0.0" })([
        "connect",
        options?.command ?? "unlink",
        "--base-dir",
        baseDir,
      ]).pipe(
        // TestConsole has no reader for Console.warn.
        Effect.updateService(Console.Console, (console) => ({
          ...console,
          warn: (...args: ReadonlyArray<unknown>) => {
            warnings.push(args.join(" "));
          },
        })),
      );

      return { requests, warnings, printed: (yield* TestConsole.logLines).join("\n") };
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env: {
                T3CODE_RELAY_URL: "https://relay.example.test",
                T3CODE_CLERK_PUBLISHABLE_KEY: "pk_test_Y2xlcmsuZXhhbXBsZS50ZXN0JA==",
                T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "oauth_client_test",
              },
            }),
          ),
          Layer.fresh(TestConsole.layer),
        ),
      ),
    );

  // Above Linux's PID ceiling, as in pair.test.ts: no process can hold it.
  const deadPid = 4_194_305;

  it.effect("does not tell the user to restart a server that is gone", () =>
    Effect.gen(function* () {
      const { printed, warnings } = yield* runConnect(deadPid, { portFreed: true });

      assert.include(printed, "T3 Connect is disabled locally.");
      assert.notInclude(warnings.join("\n"), "Restart that server");
    }),
  );

  it.effect("warns that a server that is gone may have left its connector running", () =>
    Effect.gen(function* () {
      const { warnings } = yield* runConnect(deadPid, { portFreed: true });

      assert.include(warnings.join("\n"), "its cloudflared process may still be running");
    }),
  );

  it.effect("does not send a token to whatever took over a dead server's port", () =>
    Effect.gen(function* () {
      const { requests } = yield* runConnect(deadPid);

      assert.deepEqual(requests, []);
    }),
  );

  it.effect("status does not send a token to whatever took over a dead server's port", () =>
    Effect.gen(function* () {
      const { requests } = yield* runConnect(deadPid, { command: "status" });

      assert.deepEqual(requests, []);
    }),
  );

  it.effect("status asks a running server to check reachability", () =>
    Effect.gen(function* () {
      const { requests } = yield* runConnect(process.pid, { command: "status" });

      assert.deepEqual(requests, ["POST /api/connect/reachability"]);
    }),
  );

  it.effect("status checks reachability for an environment linked from the app", () =>
    Effect.gen(function* () {
      const { requests, printed } = yield* runConnect(process.pid, {
        command: "status",
        linkedByApp: true,
      });

      assert.deepEqual(requests, ["POST /api/connect/reachability"]);
      assert.notInclude(printed, "Exposure: disabled");
      assert.notInclude(printed, "Authorization: missing");
      assert.notInclude(printed, "Next:");
    }),
  );

  it.effect.each([
    { cliTokenRelay: "https://relay.example.test", authorization: "stored credential" },
    {
      cliTokenRelay: "https://old-relay.example.test",
      authorization: "sign in again (the stored sign-in is for a different T3 Connect relay)",
    },
    {
      cliTokenRelay: "unbound",
      authorization: "sign in again (the stored sign-in predates connection binding)",
    },
  ])("status reports a CLI sign-in for $cliTokenRelay as $authorization", (row) =>
    Effect.gen(function* () {
      const { printed } = yield* runConnect(deadPid, {
        command: "status",
        cliTokenRelay: row.cliTokenRelay,
      });

      assert.include(printed, `Authorization: ${row.authorization}`);
    }),
  );

  it.effect("status reports an app link through another relay as suspended", () =>
    Effect.gen(function* () {
      const { printed } = yield* runConnect(deadPid, {
        command: "status",
        linkedByApp: true,
        appLinkRelayUrl: "https://old-relay.example.test",
      });

      assert.include(
        printed,
        "Environment link: suspended (linked through a different relay than this host is configured for)",
      );
      assert.include(printed, "Authorization: missing");
      assert.include(printed, "Next:");
    }),
  );

  it.effect("publish does not relink a suspended app link as publish-only", () =>
    Effect.gen(function* () {
      const { printed } = yield* runConnect(deadPid, {
        command: "publish",
        linkedByApp: true,
        appLinkRelayUrl: "https://old-relay.example.test",
        cliTokenRelay: "https://relay.example.test",
      });

      assert.include(printed, "T3 Connect link is suspended");
      assert.notInclude(printed, "Restart T3 to finish authorizing");
    }),
  );

  it.effect("status does not report a publish-only link as exposed", () =>
    Effect.gen(function* () {
      const { printed } = yield* runConnect(process.pid, {
        command: "status",
        linkMode: "publish_only",
      });

      assert.include(printed, "Exposure: publish-only");
      assert.notInclude(printed, "Other devices can reach this machine");
    }),
  );

  it.effect("asks a running server to stop its tunnel", () =>
    Effect.gen(function* () {
      const { requests, printed, warnings } = yield* runConnect(process.pid);

      assert.deepEqual(requests, ["POST /api/connect/unlink"]);
      assert.include(printed, "T3 Connect is disabled locally.");
      assert.notInclude(warnings.join("\n"), "cloudflared process");
    }),
  );
});

it.effect("headless login persists the authority resolved before device authorization", () =>
  Effect.gen(function* () {
    const env = {
      T3CODE_CLERK_PUBLISHABLE_KEY: "pk_test_Y2xlcmsuZXhhbXBsZS50ZXN0JA==",
      T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "oauth_client_test",
      T3CODE_RELAY_URL: "https://relay.example.test",
    };
    let stored: Uint8Array | undefined;
    const requests: string[] = [];
    const dependencies = Layer.mergeAll(
      layerStore({
        get: () => Effect.sync(() => Option.fromNullishOr(stored)),
        set: (_name, value) =>
          Effect.sync(() => {
            stored = new Uint8Array(value);
          }),
      }),
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.sync(() => {
            requests.push(request.url);
            const params = new URLSearchParams(
              request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "",
            );
            assert.equal(params.get("client_id"), "oauth_client_test");
            if (request.url.endsWith("/device_authorization")) {
              env.T3CODE_RELAY_URL = "https://other-relay.example.test";
              env.T3CODE_CLERK_CLI_OAUTH_CLIENT_ID = "other-client";
              return HttpClientResponse.fromWeb(
                request,
                Response.json({
                  device_code: "synthetic-device",
                  user_code: "TEST-CODE",
                  verification_uri: "https://clerk.example.test/device",
                  expires_in: 600,
                  interval: 1,
                }),
              );
            }
            return HttpClientResponse.fromWeb(
              request,
              Response.json({
                access_token: "synthetic-access",
                refresh_token: "synthetic-refresh",
                expires_in: 3600,
                token_type: "bearer",
              }),
            );
          }),
        ),
      ),
      ExternalLauncher.layer.pipe(Layer.provide(NodeServices.layer)),
      ConfigProvider.layer(ConfigProvider.fromEnv({ env })),
      NodeServices.layer,
      NodeCrypto.layer,
      SecretStorePlatform.layerMemory(),
    );
    yield* Effect.gen(function* () {
      const fiber = yield* authorizeCli({ headless: true }).pipe(Effect.forkChild);
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(fiber);
    }).pipe(Effect.provide(CliTokenManager.layer.pipe(Layer.provideMerge(dependencies))));
    assert.deepEqual(requests, [
      "https://clerk.example.test/oauth/device_authorization",
      "https://clerk.example.test/oauth/token",
    ]);
    assert.isDefined(stored);
    assert.deepEqual(JSON.parse(new TextDecoder().decode(stored)).binding, {
      issuer: "https://clerk.example.test",
      clientId: "oauth_client_test",
      relayOrigin: "https://relay.example.test",
    });
  }),
);
