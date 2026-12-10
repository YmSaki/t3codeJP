import { useAtomValue } from "@effect/atom-react";
import { providerClients } from "@t3tools/client-runtime/provider-clients";
import { providerReportsPlugins } from "@t3tools/client-runtime/providerSkills";
import type { EnvironmentId, ProjectId, ProviderDriverKind } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { PuzzleIcon, TriangleAlertIcon } from "lucide-react";
import { useState } from "react";

import { isElectron } from "../../env";
import { cn } from "../../lib/utils";
import { useProjects, useVisibleThreadShells } from "../../state/entities";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useProviderWorkspaceSnapshotsScanning } from "../chat/useProviderWorkspaceSnapshotRefresh";
import { sortScopedProjectsForSidebar } from "../Sidebar.logic";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { Alert, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SidebarInset } from "../ui/sidebar";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import {
  buildPluginCatalog,
  filterPluginCatalog,
  listPluginMarketplaces,
  resolvePluginCatalogView,
  resolvePluginWorkspace,
  type PluginCatalogEntry,
} from "./pluginCatalog.logic";

const workspaceKey = (workspace: { environmentId: EnvironmentId; projectId: ProjectId }) =>
  `${workspace.environmentId}\u0000${workspace.projectId}`;

const providerLabel = (provider: {
  readonly displayName: string | undefined;
  readonly driver: ProviderDriverKind;
}) => provider.displayName ?? providerClients.get(provider.driver)?.label ?? provider.driver;

/** Plugins the providers have installed and enabled for one workspace (project root). */
export function PluginsPage() {
  const gt = useGT();
  const projects = useProjects();
  const threads = useVisibleThreadShells();
  const workspaces = sortScopedProjectsForSidebar(
    projects.filter((project) => project.archivedAt == null && project.isScratch !== true),
    threads,
    "updated_at",
  ).map((project) => ({
    environmentId: project.environmentId,
    projectId: project.id,
    title: project.title,
    cwd: project.workspaceRoot,
  }));
  const [chosenKey, setChosenKey] = useState<string | null>(null);
  const chosen = workspaces.find((workspace) => workspaceKey(workspace) === chosenKey) ?? null;
  const workspace = resolvePluginWorkspace(workspaces, chosen);

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden">
      <WorkspacePageHeader electron={isElectron} className="border-b border-border">
        <h1 className="truncate text-sm font-semibold">{gt("Plugins")}</h1>
        {workspace ? (
          <Select value={workspaceKey(workspace)} onValueChange={(value) => setChosenKey(value)}>
            <SelectTrigger size="sm" aria-label={gt("Workspace")} className="ms-auto w-auto">
              <SelectValue>{workspace.title}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {workspaces.map((option) => (
                <SelectItem key={workspaceKey(option)} value={workspaceKey(option)}>
                  {option.title}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        ) : null}
      </WorkspacePageHeader>
      {workspace ? (
        <WorkspacePlugins
          key={workspaceKey(workspace)}
          environmentId={workspace.environmentId}
          cwd={workspace.cwd}
        />
      ) : (
        <PluginsEmpty title={gt("No projects.")} />
      )}
    </SidebarInset>
  );
}

function WorkspacePlugins(props: { environmentId: EnvironmentId; cwd: string }) {
  const gt = useGT();
  const loadedProviders = useAtomValue(serverEnvironment.providersValueAtom(props.environmentId));
  const providers = loadedProviders ?? EMPTY_SERVER_PROVIDERS;
  const scanning = useProviderWorkspaceSnapshotsScanning({
    environmentId: props.environmentId,
    cwd: props.cwd,
    instanceIds: providers.filter(providerReportsPlugins).map((provider) => provider.instanceId),
  });
  const catalog = buildPluginCatalog(providers, props.cwd);
  const [query, setQuery] = useState("");
  const [marketplace, setMarketplace] = useState<string | null>(null);
  const [chosenPluginKey, setPluginKey] = useState<string | null>(null);
  // A plugin uninstalled since it was picked no longer narrows the list.
  const pluginKey = catalog.entries.some((entry) => entry.key === chosenPluginKey)
    ? chosenPluginKey
    : null;
  const marketplaces = listPluginMarketplaces(catalog.entries);
  const entries = filterPluginCatalog(catalog.entries, { query, marketplace, pluginKey });

  const view = resolvePluginCatalogView(catalog, {
    providersLoaded: loadedProviders !== null,
    scanning,
  });
  if (view.kind === "loading") return <PluginsEmpty title={gt("Loading plugins…")} />;
  if (view.kind === "unsupported") {
    return <PluginsEmpty title={gt("No provider in this environment reports plugins.")} />;
  }
  if (view.kind === "failed") {
    return <PluginsEmpty title={gt("Couldn't load plugins for this workspace.")} />;
  }
  if (view.kind === "empty") {
    return <PluginsEmpty title={gt("No enabled plugins in this workspace.")} />;
  }
  const missingProviders = view.missing.map(providerLabel).join(", ");

  return (
    <div className="flex min-h-0 min-w-0 flex-1">
      <aside className="hidden w-56 shrink-0 flex-col gap-1 overflow-y-auto border-r border-border p-3 md:flex">
        <h2 className="px-2 pb-1 text-sm font-semibold">{gt("Enabled")}</h2>
        {catalog.entries.map((entry) => {
          const selected = entry.key === pluginKey;
          return (
            <button
              key={entry.key}
              type="button"
              aria-pressed={selected}
              onClick={() => {
                setPluginKey(selected ? null : entry.key);
                setMarketplace(null);
              }}
              className={cn(
                "flex h-8 items-center rounded-md px-2 text-left text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                selected ? "bg-accent text-foreground" : "text-muted-foreground",
              )}
            >
              <span className="min-w-0 flex-1 truncate">{entry.plugin.displayName}</span>
            </button>
          );
        })}
      </aside>
      <div className="flex min-w-0 flex-1 flex-col gap-3 overflow-y-auto p-3 max-md:pb-20 sm:p-4">
        {view.missing.length > 0 ? (
          <Alert variant="warning">
            <TriangleAlertIcon />
            <AlertTitle>
              {gt("Couldn't load plugins from {providers}. This list is incomplete.", {
                providers: missingProviders,
              })}
            </AlertTitle>
          </Alert>
        ) : null}
        <Input
          aria-label={gt("Search plugins")}
          placeholder={gt("Search plugins")}
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        {marketplaces.length > 1 ? (
          <ToggleGroup
            aria-label={gt("Marketplace")}
            value={marketplace === null ? [] : [marketplace]}
            onValueChange={(values) => {
              setMarketplace(values[0] ?? null);
              setPluginKey(null);
            }}
          >
            {marketplaces.map((name) => (
              <Toggle key={name} value={name}>
                {name}
              </Toggle>
            ))}
          </ToggleGroup>
        ) : null}
        {entries.length === 0 ? (
          <PluginsEmpty title={gt("No plugins found.")} />
        ) : (
          <ul className="grid gap-3 lg:grid-cols-2">
            {entries.map((entry) => (
              <PluginCard key={entry.key} entry={entry} />
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

function PluginCard({ entry }: { entry: PluginCatalogEntry }) {
  return (
    <li className="flex min-w-0 flex-col gap-2 rounded-xl border border-border bg-card p-4">
      <span className="min-w-0 truncate font-medium">{entry.plugin.displayName}</span>
      {entry.plugin.description ? (
        <p className="line-clamp-2 text-sm text-muted-foreground">{entry.plugin.description}</p>
      ) : null}
      <div className="flex flex-wrap gap-1">
        <Badge size="sm" variant="outline">
          {entry.plugin.marketplace}
        </Badge>
        <Badge size="sm" variant="secondary">
          {providerLabel({ displayName: entry.providerDisplayName, driver: entry.driver })}
        </Badge>
      </div>
    </li>
  );
}

function PluginsEmpty({ title }: { title: string }) {
  return (
    <Empty>
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <PuzzleIcon />
        </EmptyMedia>
        <EmptyTitle>{title}</EmptyTitle>
      </EmptyHeader>
    </Empty>
  );
}
