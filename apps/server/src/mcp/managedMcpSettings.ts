import { type ManagedMcpServer, isReplacingProviderMcp } from "@t3tools/contracts/managedMcp";
import {
  type McpServers,
  McpServerName,
  type McpServerConfig,
} from "@t3tools/contracts/agentTools";
import type { ServerSettings } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";
import { namesEnvironmentVariables } from "./mcpEnvironmentReferences.ts";

const isMcpServerName = Schema.is(McpServerName);

// The key may change to satisfy the new schema. The original id still owns the old secret slots and tool names.
export function addRelayServers(
  existing: McpServers,
  servers: readonly ManagedMcpServer[],
): McpServers {
  return { ...existing, ...relayServerAdditions(existing, servers) };
}

export function relayServerAdditions(
  existing: McpServers,
  servers: readonly ManagedMcpServer[],
): McpServers {
  const result: Record<string, McpServerConfig> = {};
  for (const { id, enabled, transport, environment, source } of servers) {
    const lower = id.toLowerCase();
    const base = isMcpServerName(lower) ? lower : "legacy-" + lower;
    let name = base;
    for (let n = 2; Object.hasOwn(existing, name) || Object.hasOwn(result, name); n++)
      name = base + "-" + n;
    result[name] = {
      enabled,
      relay: { id, environment },
      ...(source === undefined ? {} : { source }),
      transport:
        transport.type === "stdio"
          ? { ...transport, env: [] }
          : {
              ...transport,
              headers: Object.entries(transport.headers).map(([name, value]) => ({
                name,
                value,
                sensitive: !namesEnvironmentVariables(value),
              })),
            },
    };
  }
  return result as McpServers;
}

export function relayServers(settings: Pick<ServerSettings, "mcpServers">): ManagedMcpServer[] {
  return Object.values(settings.mcpServers).flatMap(
    ({ relay, enabled, source, transport }): ManagedMcpServer[] => {
      if (!relay) return [];
      return [
        {
          ...relay,
          enabled,
          ...(source === undefined ? {} : { source }),
          transport:
            transport.type === "stdio"
              ? {
                  type: "stdio",
                  command: transport.command,
                  args: transport.args,
                  ...(transport.cwd === undefined ? {} : { cwd: transport.cwd }),
                }
              : {
                  ...transport,
                  headers: Object.fromEntries(transport.headers.map((v) => [v.name, v.value])),
                },
        },
      ];
    },
  );
}

// Suppression belongs to the environment registration, before any project or thread switches.
// A local switch must never restore the provider's own copy.
export function replacedNativeNames(
  settings: Pick<ServerSettings, "mcpServers">,
  instanceId: string,
): string[] {
  return Object.values(settings.mcpServers).flatMap((server) =>
    server.source !== undefined && isReplacingProviderMcp(server, instanceId)
      ? [server.source.name]
      : [],
  );
}
