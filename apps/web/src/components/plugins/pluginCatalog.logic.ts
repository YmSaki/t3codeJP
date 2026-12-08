import {
  hasCompleteProviderWorkspaceSnapshot,
  providerReportsPlugins,
  resolveProviderPluginsForCwd,
  resolveProviderPluginsStatusForCwd,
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
  /** False when no usable provider in the environment can list plugins. */
  readonly supported: boolean;
  /** Every such provider has a finished scan of this workspace whose plugin read succeeded. */
  readonly complete: boolean;
  readonly entries: ReadonlyArray<PluginCatalogEntry>;
}

export function buildPluginCatalog(
  providers: ReadonlyArray<ServerProvider>,
  cwd: string,
): PluginCatalog {
  const reporting = providers.filter(
    (provider) =>
      providerReportsPlugins(provider) &&
      resolveProviderPluginsStatusForCwd(provider, cwd) !== "unsupported",
  );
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
    complete: reporting.every(
      (provider) =>
        hasCompleteProviderWorkspaceSnapshot(provider, cwd) &&
        resolveProviderPluginsStatusForCwd(provider, cwd) === undefined,
    ),
    entries: entries.toSorted(
      (left, right) =>
        left.plugin.displayName.localeCompare(right.plugin.displayName) ||
        left.key.localeCompare(right.key),
    ),
  };
}

export type PluginCatalogView = "loading" | "unsupported" | "failed" | "empty" | "list";

export function resolvePluginCatalogView(
  catalog: PluginCatalog,
  input: { readonly providersLoaded: boolean; readonly scanning: boolean },
): PluginCatalogView {
  if (!input.providersLoaded) return "loading";
  if (catalog.entries.length > 0) return "list";
  if (!catalog.supported) return "unsupported";
  if (input.scanning) return "loading";
  return catalog.complete ? "empty" : "failed";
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
