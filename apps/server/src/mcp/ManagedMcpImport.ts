import { relayServerAdditions, relayServers } from "./managedMcpSettings.ts";
import {
  ManagedMcpImportError,
  type ManagedMcpImportResult,
  type ManagedMcpServer,
} from "@t3tools/contracts/managedMcp";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { NativeMcpServer } from "@t3tools/provider-core/server/driver";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ProviderInstanceRegistry } from "../provider/ProviderInstanceRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";

const ID_MAX_LENGTH = 24;

/** A managed id close to the provider's name: letters first, no other characters, unique. */
const managedIdFor = (name: string, taken: ReadonlySet<string>): string => {
  const cleaned = name.replace(/[^a-zA-Z0-9_-]+/g, "-");
  const base = (/^[a-zA-Z]/.test(cleaned) ? cleaned : `mcp-${cleaned}`).slice(0, ID_MAX_LENGTH);
  for (let suffix = 2, id = base; ; suffix++) {
    if (!taken.has(id)) return id;
    id = `${base.slice(0, ID_MAX_LENGTH - String(suffix).length - 1)}-${suffix}`;
  }
};

/** Adds a provider's own servers to the managed list, each remembering the registration it replaces. */
export const planManagedMcpImport = (
  existing: ReadonlyArray<ManagedMcpServer>,
  providerInstanceId: ProviderInstanceId,
  native: ReadonlyArray<NativeMcpServer>,
): {
  readonly added: ReadonlyArray<ManagedMcpServer>;
  readonly result: ManagedMcpImportResult;
} => {
  const taken = new Set(existing.map((server) => server.id));
  const replaced = new Set(
    existing.flatMap((server) =>
      server.source?.providerInstanceId === providerInstanceId ? [server.source.name] : [],
    ),
  );
  const added: Array<ManagedMcpServer> = [];
  const skipped: Array<{ name: string; reason: string }> = [];
  for (const server of native) {
    if ("unsupported" in server) {
      skipped.push({ name: server.name, reason: server.unsupported });
      continue;
    }
    if (replaced.has(server.name)) {
      skipped.push({ name: server.name, reason: "T3CodeJP already manages this server." });
      continue;
    }
    const id = managedIdFor(server.name, taken);
    taken.add(id);
    added.push({
      id,
      enabled: true,
      transport: server.transport,
      environment: server.environment,
      source: { providerInstanceId, name: server.name },
    });
  }
  return {
    added,
    result: { imported: added.map((server) => server.id), skipped },
  };
};

export class ManagedMcpImport extends Context.Service<
  ManagedMcpImport,
  {
    readonly importFromProvider: (
      providerInstanceId: ProviderInstanceId,
    ) => Effect.Effect<ManagedMcpImportResult, ManagedMcpImportError>;
  }
>()("t3/mcp/ManagedMcpImport") {}

export const layer = Layer.effect(
  ManagedMcpImport,
  Effect.gen(function* () {
    const registry = yield* ProviderInstanceRegistry;
    const settings = yield* ServerSettingsService;
    return {
      importFromProvider: Effect.fn("ManagedMcpImport.importFromProvider")(
        function* (providerInstanceId) {
          const fail = (detail: string) =>
            new ManagedMcpImportError({ providerInstanceId, detail });
          const instance = yield* registry.getInstance(providerInstanceId);
          if (instance === undefined) return yield* fail("This provider is not available.");
          if (instance.nativeMcpServers === undefined) {
            return yield* fail("T3CodeJP can't replace this provider's MCP servers yet.");
          }
          const native = yield* instance.nativeMcpServers.pipe(
            Effect.mapError((cause) => fail(cause.detail)),
          );
          return yield* settings
            .addMcpServers((mcpServers) => {
              const { added, result } = planManagedMcpImport(
                relayServers({ mcpServers }),
                providerInstanceId,
                native,
              );
              return {
                result,
                additions: relayServerAdditions(mcpServers, added),
              };
            })
            .pipe(Effect.mapError((cause) => fail(cause.message)));
        },
      ),
    };
  }),
);
