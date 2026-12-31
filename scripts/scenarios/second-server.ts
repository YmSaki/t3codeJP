// oxlint-disable effecttsgo/process-env-in-effect -- Vite's config loader reads its backend port from the process startup environment.
// A second T3 server for scenarios that need another machine: its own T3 home, the replay
// agent, and a pairing token for Settings > Connections > Add environment.
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Path from "effect/Path";
import { createServer, loadConfigFromFile } from "vite-plus";

import { APP_DIR, T3_HOME } from "../e2e.config.ts";
import { ScenarioError } from "./shell.ts";
import { prepareHome, SCENARIO_MACHINE_ENV, start } from "./start-app.ts";

/** Inside the first home, so its Git repositories go when the app stops. */
export const SECOND_HOME = `${T3_HOME}/second-environment`;

/** A second server on its own T3 home, running until interrupted. `--dev-url` admits the web
 * origin through CORS and registers the replay agent; `paired` gets the Add environment input. */
const runSecondServer = Effect.fn("scenario.secondServer")(function* (
  devUrl: string,
  paired: (target: { readonly host: string; readonly token: string }) => void,
  viaVite: boolean,
) {
  const path = yield* Path.Path;
  const node = yield* HostProcess.ExecutablePath;
  const hostEnvironment = yield* HostProcess.Environment;
  const port = yield* (yield* NetService.NetService).reserveLoopbackPort();
  yield* prepareHome(SECOND_HOME);
  const token = yield* Deferred.make<string>();
  const server = yield* start({
    cwd: APP_DIR,
    command: node,
    args: [
      "apps/server/src/bin.ts",
      "serve",
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
      "--base-dir",
      SECOND_HOME,
      "--dev-url",
      devUrl,
    ],
    env: {
      PATH: `${path.join(SECOND_HOME, "bin")}:${hostEnvironment.PATH ?? ""}`,
      HOME: hostEnvironment.HOME,
      T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "0",
      ...SCENARIO_MACHINE_ENV,
    },
    onLine: (line) => {
      const value = /^Token:\s*(\S+)/.exec(line)?.[1];
      return value === undefined ? Effect.void : Deferred.succeed(token, value).pipe(Effect.asVoid);
    },
  });
  // A server that exits before printing its token never will: fail instead of waiting forever.
  const exited = server.exitCode.pipe(
    Effect.flatMap(
      (code) =>
        new ScenarioError({ message: `The second server exited with code ${code} at startup.` }),
    ),
  );
  const pairingToken = yield* Effect.raceFirst(Deferred.await(token), exited);
  const host = viaVite
    ? yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: async () => {
            const previousPort = process.env.T3CODE_PORT;
            let loaded;
            try {
              process.env.T3CODE_PORT = String(port);
              loaded = await loadConfigFromFile(
                { command: "serve", mode: "development" },
                path.join(APP_DIR, "apps/web/vite.config.ts"),
              );
            } finally {
              if (previousPort === undefined) delete process.env.T3CODE_PORT;
              else process.env.T3CODE_PORT = previousPort;
            }
            if (!loaded?.config.server?.proxy) throw new Error("Missing application Vite proxy");
            const proxy = await createServer({
              configFile: false,
              server: {
                host: "127.0.0.1",
                port: 0,
                proxy: loaded.config.server.proxy,
              },
            });
            try {
              await proxy.listen();
              const address = proxy.httpServer?.address();
              if (!address || typeof address === "string") throw new Error("Missing Vite address");
              return { proxy, origin: `http://127.0.0.1:${address.port}` };
            } catch (error) {
              await proxy.close();
              throw error;
            }
          },
          catch: (cause) =>
            new ScenarioError({ message: `Could not start the Vite peer: ${cause}` }),
        }),
        ({ proxy }) => Effect.promise(() => proxy.close()),
      ).pipe(Effect.map(({ origin }) => origin))
    : `http://127.0.0.1:${port}`;
  paired({ host, token: pairingToken });
  return yield* Effect.never;
});

/** Starts the second server for the web app at `devUrl`. `ready` settles with its pairing input. */
export function startSecondServer(devUrl: string, options?: { readonly viaVite: boolean }) {
  const pairing = Promise.withResolvers<{ readonly host: string; readonly token: string }>();
  const server = Effect.runFork(
    runSecondServer(devUrl, pairing.resolve, options?.viaVite ?? false).pipe(
      Effect.scoped,
      Effect.provide([NodeServices.layer, NetService.layer]),
    ),
  );
  server.addObserver((exit) =>
    pairing.reject(
      Exit.isFailure(exit) ? Cause.squash(exit.cause) : new Error("The second server stopped."),
    ),
  );
  return { ready: pairing.promise, stop: () => Effect.runPromise(Fiber.interrupt(server)) };
}
