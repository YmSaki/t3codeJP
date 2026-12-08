import {
  hasCompleteProviderWorkspaceSnapshot,
  providerReportsPlugins,
  resolveProviderPluginsForCwd,
} from "@t3tools/client-runtime/providerSkills";
import type {
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ServerProvider,
  ServerProviderPlugin,
} from "@t3tools/contracts";

export interface PluginCatalogEntry {
  readonly key: string;
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly providerDisplayName: string | undefined;
  readonly plugin: ServerProviderPlugin;
}

export interface PluginCatalog {
  /** False when no usable provider in the environment reports plugins at all. */
  readonly supported: boolean;
  /** True while a reporting provider has not yet scanned this workspace. */
  readonly pending: boolean;
  readonly entries: ReadonlyArray<PluginCatalogEntry>;
}

export function buildPluginCatalog(
  providers: ReadonlyArray<ServerProvider>,
  cwd: string,
): PluginCatalog {
  const reporting = providers.filter(providerReportsPlugins);
  const entries = reporting.flatMap((provider) =>
    resolveProviderPluginsForCwd(provider, cwd).map((plugin) => ({
      key: `${provider.instanceId}\u0000${plugin.id}`,
      instanceId: provider.instanceId,
      driver: provider.driver,
      providerDisplayName: provider.displayName,
      plugin,
    })),
  );
  return {
    supported: reporting.length > 0,
    pending: reporting.some((provider) => !hasCompleteProviderWorkspaceSnapshot(provider, cwd)),
    entries: entries.toSorted(
      (left, right) =>
        left.plugin.displayName.localeCompare(right.plugin.displayName) ||
        left.key.localeCompare(right.key),
    ),
  };
}

interface PluginWorkspaceRef {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}

/** The chosen workspace while it still exists, otherwise the first (most recent) one. */
export function resolvePluginWorkspace<TWorkspace extends PluginWorkspaceRef>(
  workspaces: ReadonlyArray<TWorkspace>,
  chosen: PluginWorkspaceRef | null,
): TWorkspace | null {
  const match =
    chosen &&
    workspaces.find(
      (workspace) =>
        workspace.environmentId === chosen.environmentId &&
        workspace.projectId === chosen.projectId,
    );
  return match || (workspaces[0] ?? null);
}

export function filterPluginCatalog(
  entries: ReadonlyArray<PluginCatalogEntry>,
  filter: {
    readonly query: string;
    readonly marketplace: string | null;
    readonly pluginKey: string | null;
  },
): ReadonlyArray<PluginCatalogEntry> {
  const query = filter.query.trim().toLowerCase();
  return entries.filter(
    ({ key, plugin }) =>
      (filter.pluginKey === null || key === filter.pluginKey) &&
      (filter.marketplace === null || plugin.marketplace === filter.marketplace) &&
      (query === "" ||
        [plugin.displayName, plugin.name, plugin.id, plugin.description ?? ""].some((value) =>
          value.toLowerCase().includes(query),
        )),
  );
}

export function listPluginMarketplaces(entries: ReadonlyArray<PluginCatalogEntry>): string[] {
  return [...new Set(entries.map((entry) => entry.plugin.marketplace))].toSorted((left, right) =>
    left.localeCompare(right),
  );
}
