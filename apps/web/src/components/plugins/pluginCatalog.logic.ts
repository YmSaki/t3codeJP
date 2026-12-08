import type { ProviderInstanceId, ServerProvider, ServerProviderSkill } from "@t3tools/contracts";
import { resolveProviderSkillSourceKind } from "@t3tools/client-runtime/providerSkills";
import { normalizeSearchQuery } from "@t3tools/shared/searchRanking";

import { scoreProviderSkill } from "../../providerSkillSearch";

/** Personal entries are the user's own skill files; public ones ship with an app, plugin or the provider. */
export type PluginAudience = "public" | "personal";

export interface PluginCatalogEntry {
  readonly key: string;
  readonly instanceId: ProviderInstanceId;
  readonly driver: ServerProvider["driver"];
  readonly providerDisplayName: string | undefined;
  readonly skill: ServerProviderSkill;
  readonly audience: PluginAudience;
}

export function buildPluginCatalog(
  providers: ReadonlyArray<
    Pick<
      ServerProvider,
      "instanceId" | "driver" | "displayName" | "enabled" | "installed" | "skills"
    >
  >,
): PluginCatalogEntry[] {
  return providers
    .filter((provider) => provider.enabled && provider.installed)
    .flatMap((provider) =>
      provider.skills.map((skill) => {
        const source = resolveProviderSkillSourceKind(skill);
        return {
          key: `${provider.instanceId}:${skill.path}`,
          instanceId: provider.instanceId,
          driver: provider.driver,
          providerDisplayName: provider.displayName,
          skill,
          audience:
            source === "personal" || source === "project" || source === "repo"
              ? ("personal" as const)
              : ("public" as const),
        };
      }),
    )
    .sort(
      (left, right) =>
        left.instanceId.localeCompare(right.instanceId) ||
        left.skill.name.localeCompare(right.skill.name),
    );
}

export function filterPluginCatalog(
  catalog: ReadonlyArray<PluginCatalogEntry>,
  filter: {
    readonly audience: PluginAudience;
    readonly instanceId: ProviderInstanceId | null;
    readonly query: string;
  },
): PluginCatalogEntry[] {
  const query = normalizeSearchQuery(filter.query);
  return catalog.filter(
    (entry) =>
      entry.audience === filter.audience &&
      (filter.instanceId === null || entry.instanceId === filter.instanceId) &&
      (!query || scoreProviderSkill(entry.skill, query) !== null),
  );
}
