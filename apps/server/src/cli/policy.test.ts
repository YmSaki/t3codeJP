import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import {
  makePersistedServerRuntimeState,
  PersistedServerRuntimeState,
} from "../serverRuntimeState.ts";
import { describePolicy, describeRunningServer } from "./policy.ts";

const encodeState = Schema.encodeEffect(Schema.fromJsonString(PersistedServerRuntimeState));

it("says when the policy is inherited, and when that stops updates", () => {
  const document = {
    schemaVersion: 1 as const,
    organization: "Example Corp",
    limits: { updates: { mode: "auto" as const, feedUrl: "https://mirror.example/t3" } },
  };
  const loaded = {
    source: "/etc/t3code/policy.json",
    organization: "Example Corp",
    fingerprint: "f",
  };
  const inherited = describePolicy({ path: loaded.source, origin: "shared", document }, loaded);
  assert.include(inherited, "Inherited from the location shared with upstream T3 Code");
  assert.include(inherited, "set the feed in this app's own policy");
  const own = describePolicy(
    { path: "/etc/t3codejp/policy.json", origin: "product", document },
    loaded,
  );
  assert.notInclude(own, "Inherited");
  assert.notInclude(own, "set the feed");
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))((it) => {
  it.effect("tells whether the running server loaded the installed policy", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const statePath = (yield* Path.Path).join(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-policy-show-" }),
        "server-runtime.json",
      );
      const loaded = (organization: string, path = "/etc/t3codejp/policy.json") =>
        ManagedPolicy.loadedPolicy({ path, document: { schemaVersion: 1, organization } });
      const installed = yield* loaded("Example Corp");
      // A live server (this process) that loaded `managedPolicy`; undefined is an older server.
      const running = (managedPolicy: typeof installed | undefined, current = installed) =>
        Effect.gen(function* () {
          const state = yield* makePersistedServerRuntimeState({
            config: { host: undefined, devUrl: undefined },
            port: 3773,
            ...(managedPolicy === undefined ? {} : { managedPolicy }),
          });
          yield* fs.writeFileString(statePath, yield* encodeState(state));
          return yield* describeRunningServer(statePath, current);
        });

      assert.include(yield* describeRunningServer(statePath, installed), "No T3 Code server");
      assert.include(yield* running(installed), "loaded this policy.");
      assert.include(
        yield* running(yield* loaded("Other Corp")),
        "loaded Other Corp's policy from /etc/t3codejp/policy.json",
      );
      // The same policy inherited from the shared location is another policy: it can update
      // differently, and the installed one applies only after a restart.
      assert.include(
        yield* running(yield* loaded("Example Corp", "/etc/t3code/policy.json")),
        "loaded Example Corp's policy from /etc/t3code/policy.json",
      );
      assert.include(yield* running(null), "loaded no policy. Restart T3 Code");
      assert.include(yield* running(installed, null), "Restart T3 Code to apply");
      assert.include(yield* running(null, null), "runs without a policy, as installed");
      assert.include(yield* running(undefined), "does not report which policy it loaded");
    }),
  );
});
