import { providerClients } from "@t3tools/client-runtime/provider-clients";
import type { ProviderInstanceId } from "@t3tools/contracts";
import { formatProviderSkillDisplayName } from "@t3tools/shared/inlineSkills";
import { useGT } from "gt-react";
import { PuzzleIcon } from "lucide-react";
import { useState } from "react";

import { isElectron } from "../../env";
import { cn } from "../../lib/utils";
import { useEnvironmentProviders, usePrimaryEnvironmentId } from "../../state/environments";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { Badge } from "../ui/badge";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { Input } from "../ui/input";
import { SidebarInset } from "../ui/sidebar";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import {
  buildPluginCatalog,
  filterPluginCatalog,
  type PluginAudience,
  type PluginCatalogEntry,
} from "./pluginCatalog.logic";

const providerLabel = (entry: PluginCatalogEntry) =>
  entry.providerDisplayName ?? providerClients.get(entry.driver)?.label ?? entry.driver;

/** Read-only view of the skills and plugins the primary environment's providers discovered. */
export function PluginsPage() {
  const gt = useGT();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const providersByEnvironment = useEnvironmentProviders();
  const catalog = buildPluginCatalog(
    (primaryEnvironmentId && providersByEnvironment.get(primaryEnvironmentId)) || [],
  );
  const [chosenAudience, setAudience] = useState<PluginAudience | null>(null);
  // Claude reports even marketplace skills as user-scoped, so open on whichever side has entries.
  const audience =
    chosenAudience ??
    (catalog.some((entry) => entry.audience === "public") ? "public" : "personal");
  const [instanceId, setInstanceId] = useState<ProviderInstanceId | null>(null);
  const [query, setQuery] = useState("");
  const entries = filterPluginCatalog(catalog, { audience, instanceId, query });
  const installedProviders = new Map<
    ProviderInstanceId,
    { readonly label: string; count: number }
  >();
  for (const entry of catalog) {
    const provider = installedProviders.get(entry.instanceId);
    if (provider) provider.count += 1;
    else installedProviders.set(entry.instanceId, { label: providerLabel(entry), count: 1 });
  }

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden">
      <WorkspacePageHeader electron={isElectron} className="border-b border-border">
        <h1 className="truncate text-sm font-semibold">{gt("Plugins")}</h1>
      </WorkspacePageHeader>
      <div className="flex min-h-0 min-w-0 flex-1">
        <aside className="hidden w-56 shrink-0 flex-col gap-1 overflow-y-auto border-r border-border p-3 md:flex">
          <h2 className="px-2 pb-1 text-sm font-semibold">{gt("Installed")}</h2>
          {[...installedProviders].map(([id, provider]) => {
            const selected = id === instanceId;
            return (
              <button
                key={id}
                type="button"
                aria-pressed={selected}
                onClick={() => setInstanceId(selected ? null : id)}
                className={cn(
                  "flex h-8 items-center gap-2 rounded-md px-2 text-left text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                  selected ? "bg-accent text-foreground" : "text-muted-foreground",
                )}
              >
                <span className="min-w-0 flex-1 truncate">{provider.label}</span>
                <span className="text-xs tabular-nums">{provider.count}</span>
              </button>
            );
          })}
        </aside>
        <div className="flex min-w-0 flex-1 flex-col gap-3 overflow-y-auto p-3 max-md:pb-20 sm:p-4">
          <Input
            aria-label={gt("Search plugins")}
            placeholder={gt("Search plugins")}
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          <ToggleGroup
            value={[audience]}
            onValueChange={(values) => {
              const next = values[0];
              if (next === "public" || next === "personal") setAudience(next);
            }}
          >
            <Toggle value="public">{gt("Public")}</Toggle>
            <Toggle value="personal">{gt("Personal")}</Toggle>
          </ToggleGroup>
          {entries.length === 0 ? (
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <PuzzleIcon />
                </EmptyMedia>
                <EmptyTitle>{gt("No plugins found.")}</EmptyTitle>
              </EmptyHeader>
            </Empty>
          ) : (
            <ul className="grid gap-3 lg:grid-cols-2">
              {entries.map((entry) => (
                <li
                  key={entry.key}
                  className="flex min-w-0 flex-col gap-2 rounded-xl border border-border bg-card p-4"
                >
                  <div className="flex items-start justify-between gap-2">
                    <span className="min-w-0 truncate font-medium">
                      {formatProviderSkillDisplayName(entry.skill)}
                    </span>
                    <Badge size="sm" variant={entry.skill.enabled ? "success" : "outline"}>
                      {entry.skill.enabled ? gt("Enabled") : gt("Disabled")}
                    </Badge>
                  </div>
                  {(entry.skill.shortDescription ?? entry.skill.description) ? (
                    <p className="line-clamp-2 text-sm text-muted-foreground">
                      {entry.skill.shortDescription ?? entry.skill.description}
                    </p>
                  ) : null}
                  <div>
                    <Badge size="sm" variant="secondary">
                      {providerLabel(entry)}
                    </Badge>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </SidebarInset>
  );
}
