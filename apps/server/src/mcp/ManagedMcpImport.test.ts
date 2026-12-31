import type { ManagedMcpServer } from "@t3tools/contracts/managedMcp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { assert, describe, it } from "@effect/vitest";

import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { ProviderInstanceRegistry } from "../provider/ProviderInstanceRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as ManagedMcpImport from "./ManagedMcpImport.ts";

const codex = ProviderInstanceId.make("codex");
const stdio = { type: "stdio", command: "node", args: [] } as const;
const instance: Pick<ProviderInstance, "instanceId" | "nativeMcpServers"> = {
  instanceId: codex,
  nativeMcpServers: Effect.succeed([{ name: "docs", transport: stdio, environment: [] }]),
};

it.effect("preserves a concurrent registration under the imported server's name", () =>
  Effect.gen(function* () {
    const settings = yield* ServerSettingsService;
    const importer = yield* ManagedMcpImport.ManagedMcpImport;
    const release = yield* Deferred.make<void>();
    const snapshot = yield* settings
      .withSettingsSnapshot(() => Deferred.await(release))
      .pipe(Effect.forkChild({ startImmediately: true }));
    const manual = { enabled: true, transport: { ...stdio, command: "manual", env: [] } };
    const edit = yield* settings
      .updateSettings({
        mcpServers: { docs: manual, keep: { ...manual, enabled: false }, remove: null },
      })
      .pipe(Effect.forkChild({ startImmediately: true }));
    const importing = yield* importer
      .importFromProvider(codex)
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(snapshot);
    yield* Fiber.join(edit);
    assert.deepStrictEqual((yield* Fiber.join(importing)).imported, ["docs"]);
    const { mcpServers } = yield* settings.getSettings;
    assert.deepStrictEqual(mcpServers.docs, manual);
    assert.isFalse(mcpServers.keep?.enabled);
    assert.isUndefined(mcpServers.remove);
    assert.equal(mcpServers["docs-2"]?.relay?.id, "docs");
    assert.deepStrictEqual((yield* importer.importFromProvider(codex)).imported, []);
  }).pipe(
    Effect.provide(
      ManagedMcpImport.layer.pipe(
        Layer.provide(
          Layer.mock(ProviderInstanceRegistry)({
            getInstance: () => Effect.succeed(instance as ProviderInstance),
          }),
        ),
        Layer.provideMerge(
          ServerSettingsService.layerTest({
            mcpServers: {
              keep: { enabled: true, transport: { ...stdio, env: [] } },
              remove: { enabled: true, transport: { ...stdio, env: [] } },
            },
          }),
        ),
      ),
    ),
  ),
);

describe("planManagedMcpImport", () => {
  it("adds new servers under valid unique ids and skips the ones already managed", () => {
    const existing: ReadonlyArray<ManagedMcpServer> = [
      { id: "github", enabled: true, transport: stdio, environment: [] },
      {
        id: "docs",
        enabled: false,
        transport: stdio,
        environment: [],
        source: { providerInstanceId: codex, name: "docs" },
      },
    ];
    const { added, result } = ManagedMcpImport.planManagedMcpImport(existing, codex, [
      { name: "github", transport: stdio, environment: [] },
      { name: "docs", transport: stdio, environment: [] },
      { name: "1password tools", transport: stdio, environment: [] },
      { name: "a".repeat(30), transport: stdio, environment: [] },
      { name: "remote", unsupported: "It signs in with OAuth." },
    ]);

    assert.deepStrictEqual(result, {
      imported: ["github-2", "mcp-1password-tools", "a".repeat(24)],
      skipped: [
        { name: "docs", reason: "T3CodeJP already manages this server." },
        { name: "remote", reason: "It signs in with OAuth." },
      ],
    });
    assert.deepStrictEqual(added[0], {
      id: "github-2",
      enabled: true,
      transport: stdio,
      environment: [],
      source: { providerInstanceId: codex, name: "github" },
    });
  });
});
