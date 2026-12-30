import {
  providerReportsPlugins,
  resolveProviderPluginsForCwd,
  resolveProviderPluginsReadForCwd,
  type ProviderPluginsRead,
} from "@t3tools/client-runtime/providerSkills";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider, ServerProviderPlugin } from "@t3tools/contracts/server";

export interface PluginCatalogEntry {
  readonly key: string;
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly providerDisplayName: string | undefined;
  readonly plugin: ServerProviderPlugin;
}

export interface PluginCatalogProvider {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly displayName: string | undefined;
  readonly read: ProviderPluginsRead;
}

export interface PluginCatalog {
  /** Every usable provider that reports plugins, with how its read of this workspace went. */
  readonly providers: ReadonlyArray<PluginCatalogProvider>;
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
    providers: reporting.map((provider) => ({
      instanceId: provider.instanceId,
      driver: provider.driver,
      displayName: provider.displayName,
      read: resolveProviderPluginsReadForCwd(provider, cwd),
    })),
    entries: entries.toSorted(
      (left, right) =>
        left.plugin.displayName.localeCompare(right.plugin.displayName) ||
        left.key.localeCompare(right.key),
    ),
  };
}

export type PluginCatalogView =
  | { readonly kind: "loading" }
  | { readonly kind: "unsupported" }
  | { readonly kind: "failed" }
  | { readonly kind: "empty" }
  /** `missing` lists providers whose plugins could not be read, so the list is partial. */
  | { readonly kind: "list"; readonly missing: ReadonlyArray<PluginCatalogProvider> };

export function resolvePluginCatalogView(
  catalog: PluginCatalog,
  input: { readonly providersLoaded: boolean; readonly scanning: boolean },
): PluginCatalogView {
  if (!input.providersLoaded) return { kind: "loading" };
  const usable = catalog.providers.filter((provider) => provider.read !== "unsupported");
  if (usable.length === 0) return { kind: "unsupported" };
  // A scan still in flight may yet succeed; one that ended without a snapshot did not.
  const missing = usable.filter(
    (provider) =>
      provider.read === "failed" ||
      provider.read === "unknown" ||
      (provider.read === "pending" && !input.scanning),
  );
  if (catalog.entries.length > 0) return { kind: "list", missing };
  if (input.scanning) return { kind: "loading" };
  // An older server alone cannot say whether it can list plugins.
  if (usable.every((provider) => provider.read === "unknown")) return { kind: "unsupported" };
  return { kind: missing.length > 0 ? "failed" : "empty" };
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
) {
  const marketplaces = listPluginMarketplaces(entries);
  const marketplace =
    filter.marketplace !== null && marketplaces.includes(filter.marketplace)
      ? filter.marketplace
      : null;
  const query = filter.query.trim().toLowerCase();
  const filtered = entries.filter(
    ({ key, plugin }) =>
      (filter.pluginKey === null || key === filter.pluginKey) &&
      (marketplace === null || plugin.marketplace === marketplace) &&
      (query === "" ||
        [plugin.displayName, plugin.name, plugin.id, plugin.description ?? ""].some((value) =>
          value.toLowerCase().includes(query),
        )),
  );
  return { entries: filtered, marketplace, marketplaces };
}

export function listPluginMarketplaces(entries: ReadonlyArray<PluginCatalogEntry>): string[] {
  return [...new Set(entries.map((entry) => entry.plugin.marketplace))].toSorted((left, right) =>
    left.localeCompare(right),
  );
}
