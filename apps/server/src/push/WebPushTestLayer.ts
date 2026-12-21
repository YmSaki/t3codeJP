import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Layer from "effect/Layer";

import * as SecretStorePlatform from "../auth/SecretStorePlatform.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";

export const testLayer = (filename?: string) =>
  ServerSecretStore.layer.pipe(
    Layer.provideMerge(
      filename === undefined
        ? SqlitePersistence.layerMemory
        : SqlitePersistence.layerFromPath(filename),
    ),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-web-push-test-" })),
    Layer.provide(
      Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, SecretStorePlatform.layerMemory()),
    ),
  );
