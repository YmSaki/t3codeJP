import type { EnvironmentId, SidebarProjectSortOrder } from "@t3tools/contracts";
import { useMessages } from "gt-react";

import { orderItemsByPreferredIds, sortSidebarV2ProjectGroups } from "../components/Sidebar.logic";
import {
  getProjectOrderKey,
  selectProjectGroupingSettings,
  type ProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import type { MessageResolver } from "../i18n/messages";
import { buildSidebarProjectSnapshots } from "../sidebarProjectGrouping";
import type { Project } from "../types";
import { useEnvironmentIdentities, usePrimaryEnvironmentId } from "../state/environments";
import { useDelegatedUnderParent, useProjects, useQuietThreadShells } from "../state/entities";
import { legacyProjectCwdPreferenceKey, useUiStateStore } from "../uiStateStore";
import { useClientSettings } from "./useSettings";

export function useSidebarProjectGroups() {
  const projects = useProjects();
  // Activity order lags a running thread's streaming ticks until its next
  // real change; reading every tick re-rendered the whole sidebar with it.
  const threads = useQuietThreadShells();
  const delegatedUnderParent = useDelegatedUnderParent();
  const projectOrder = useUiStateStore((store) => store.projectOrder);
  const sortOrder = useClientSettings((s) => s.sidebarProjectSortOrder);
  const groupingSettings = useClientSettings(selectProjectGroupingSettings);
  const environments = useEnvironmentIdentities();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const resolve = useMessages();
  const labels = new Map(
    environments.map((environment) => [environment.environmentId, environment.label] as const),
  );
  const unsortedGroups = buildSidebarProjectGroups(
    {
      projects,
      projectOrder,
      sortOrder,
      settings: groupingSettings,
      primaryEnvironmentId,
      resolveEnvironmentLabel: (environmentId) => labels.get(environmentId) ?? null,
    },
    resolve,
  );
  return sortSidebarV2ProjectGroups(unsortedGroups, threads, sortOrder, delegatedUnderParent);
}

/** Manual order decides a group's default member, so `chat.new` builds groups here too. */
export function buildSidebarProjectGroups(
  input: {
    readonly projects: ReadonlyArray<Project>;
    readonly projectOrder: ReadonlyArray<string>;
    readonly sortOrder: SidebarProjectSortOrder;
    readonly settings: ProjectGroupingSettings;
    readonly primaryEnvironmentId: EnvironmentId | null;
    readonly resolveEnvironmentLabel: (environmentId: EnvironmentId) => string | null;
  },
  resolve?: MessageResolver,
) {
  return buildSidebarProjectSnapshots(
    {
      projects:
        input.sortOrder === "manual"
          ? orderItemsByPreferredIds({
              items: input.projects,
              preferredIds: input.projectOrder,
              getId: getProjectOrderKey,
              getPreferenceIds: (project) => [
                getProjectOrderKey(project),
                legacyProjectCwdPreferenceKey(project.workspaceRoot),
              ],
            })
          : input.projects,
      groupScratchProjects: true,
      settings: input.settings,
      primaryEnvironmentId: input.primaryEnvironmentId,
      resolveEnvironmentLabel: input.resolveEnvironmentLabel,
    },
    resolve,
  );
}
