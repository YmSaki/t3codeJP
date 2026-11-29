import {
  type EnvironmentId,
  isListedThreadLineage,
  type OrchestrationV2AppThreadLineage,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import type {
  MetaProjectEnvironmentBadge,
  MetaProjectHierarchyTree,
  MetaProjectTreeNode,
} from "@t3tools/shared/metaProjectTree.core";

export interface SidebarMetaProjectExpansionState {
  readonly expandedMetaProjectIds: ReadonlyArray<string>;
  readonly uncategorizedExpanded: boolean;
}

export const DEFAULT_SIDEBAR_META_PROJECT_EXPANSION: SidebarMetaProjectExpansionState = {
  expandedMetaProjectIds: [],
  uncategorizedExpanded: true,
};

export interface SidebarProjectDragPayload {
  readonly kind: "physical_project";
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly sourceMetaProjectId?: string | null | undefined;
}

export interface SidebarProjectDropEligibility {
  readonly allowed: boolean;
  readonly reason: "valid" | "same_meta_project" | "already_member";
}

export interface SidebarProjectDropAssignment {
  readonly shouldAdd: boolean;
  readonly shouldRemoveFromSource: boolean;
  readonly sourceMetaProjectId: string | null;
  readonly targetMetaProjectId: string;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly role: string;
}

export interface MetaProjectSidebarCounts {
  readonly metaProjectCount: number;
  readonly categorizedRepositoryCount: number;
  readonly uncategorizedRepositoryCount: number;
  readonly activePmThreadCount: number;
  readonly activeCrossCuttingThreadCount: number;
}

const META_PROJECT_DROP_PREFIX = "meta-project-drop:";
const SIDEBAR_PROJECT_DRAG_PREFIX = "meta-project-drag:";

export function isMetaProjectExpanded(
  state: SidebarMetaProjectExpansionState,
  metaProjectId: string,
): boolean {
  return state.expandedMetaProjectIds.includes(metaProjectId);
}

function setMetaProjectExpanded(
  state: SidebarMetaProjectExpansionState,
  metaProjectId: string,
  expanded: boolean,
): SidebarMetaProjectExpansionState {
  const already = state.expandedMetaProjectIds.includes(metaProjectId);
  if (expanded === already) return state;
  return {
    ...state,
    expandedMetaProjectIds: expanded
      ? [...state.expandedMetaProjectIds, metaProjectId]
      : state.expandedMetaProjectIds.filter((id) => id !== metaProjectId),
  };
}

export function toggleMetaProjectExpanded(
  state: SidebarMetaProjectExpansionState,
  metaProjectId: string,
): SidebarMetaProjectExpansionState {
  return setMetaProjectExpanded(state, metaProjectId, !isMetaProjectExpanded(state, metaProjectId));
}

export function toggleUncategorizedExpanded(
  state: SidebarMetaProjectExpansionState,
): SidebarMetaProjectExpansionState {
  return {
    ...state,
    uncategorizedExpanded: !state.uncategorizedExpanded,
  };
}

export function makeSidebarProjectDragId(
  environmentId: EnvironmentId,
  projectId: ProjectId,
): string {
  return `${SIDEBAR_PROJECT_DRAG_PREFIX}${environmentId}:${projectId}`;
}

export function makeMetaProjectDropId(metaProjectId: string): string {
  return `${META_PROJECT_DROP_PREFIX}${metaProjectId}`;
}

export function parseMetaProjectDropId(id: unknown): string | null {
  if (typeof id !== "string" || !id.startsWith(META_PROJECT_DROP_PREFIX)) {
    return null;
  }
  const rest = id.slice(META_PROJECT_DROP_PREFIX.length);
  return rest.length > 0 ? rest : null;
}

export function parseSidebarProjectDragPayload(data: unknown): SidebarProjectDragPayload | null {
  if (typeof data !== "object" || data === null) return null;
  const candidate = data as Record<string, unknown>;
  if (candidate.kind !== "physical_project") return null;
  if (typeof candidate.environmentId !== "string" || candidate.environmentId.length === 0) {
    return null;
  }
  if (typeof candidate.projectId !== "string" || candidate.projectId.length === 0) {
    return null;
  }
  return {
    kind: "physical_project",
    environmentId: candidate.environmentId as EnvironmentId,
    projectId: candidate.projectId as ProjectId,
    sourceMetaProjectId:
      typeof candidate.sourceMetaProjectId === "string" ? candidate.sourceMetaProjectId : null,
  };
}

export function canDropProjectIntoMetaProject(
  payload: SidebarProjectDragPayload,
  targetMetaProject: Pick<MetaProjectTreeNode, "metaProjectId" | "repositories">,
): SidebarProjectDropEligibility {
  if (payload.sourceMetaProjectId === targetMetaProject.metaProjectId) {
    return { allowed: false, reason: "same_meta_project" };
  }
  const alreadyMember = targetMetaProject.repositories.some(
    (repo) => repo.environmentId === payload.environmentId && repo.projectId === payload.projectId,
  );
  if (alreadyMember) {
    return { allowed: false, reason: "already_member" };
  }
  return { allowed: true, reason: "valid" };
}

export function computeProjectDropAssignment(
  payload: SidebarProjectDragPayload,
  targetMetaProject: Pick<MetaProjectTreeNode, "metaProjectId" | "repositories">,
  defaultRole = "other",
): SidebarProjectDropAssignment | null {
  const eligibility = canDropProjectIntoMetaProject(payload, targetMetaProject);
  if (!eligibility.allowed) return null;

  const sourceMetaProjectId = payload.sourceMetaProjectId ?? null;
  return {
    shouldAdd: true,
    shouldRemoveFromSource:
      sourceMetaProjectId !== null && sourceMetaProjectId !== targetMetaProject.metaProjectId,
    sourceMetaProjectId,
    targetMetaProjectId: targetMetaProject.metaProjectId,
    environmentId: payload.environmentId,
    projectId: payload.projectId,
    role: defaultRole,
  };
}

export function summarizeMetaProjectCounts(
  tree: MetaProjectHierarchyTree,
): MetaProjectSidebarCounts {
  let categorizedRepositoryCount = 0;
  let activePmThreadCount = 0;
  let activeCrossCuttingThreadCount = 0;

  for (const mp of tree.metaProjects) {
    categorizedRepositoryCount += mp.repositories.length;
    for (const thread of mp.pmThreads) {
      if (thread.isActive) activePmThreadCount += 1;
    }
    for (const thread of mp.crossCuttingThreads) {
      if (thread.isActive) activeCrossCuttingThreadCount += 1;
    }
  }

  return {
    metaProjectCount: tree.metaProjects.length,
    categorizedRepositoryCount,
    uncategorizedRepositoryCount: tree.uncategorizedRepositories.length,
    activePmThreadCount,
    activeCrossCuttingThreadCount,
  };
}

export function formatEnvironmentBadgeLabel(
  badge: Pick<MetaProjectEnvironmentBadge, "label" | "isLocal" | "online">,
  options?: {
    readonly localLabel?: string | undefined;
    readonly offlineSuffix?: string | undefined;
  },
): string {
  const baseLabel = badge.isLocal && options?.localLabel ? options.localLabel : badge.label;
  if (!badge.online) {
    return options?.offlineSuffix ? `${baseLabel} (${options.offlineSuffix})` : baseLabel;
  }
  return baseLabel;
}

export function filterMetaProjectTree(
  tree: MetaProjectHierarchyTree,
  rawQuery: string,
): MetaProjectHierarchyTree {
  const needle = rawQuery.trim().toLowerCase();
  if (needle.length === 0) return tree;

  const matchesText = (value: string | null | undefined) =>
    value != null && value.toLowerCase().includes(needle);

  const metaProjects = tree.metaProjects.flatMap((mp) => {
    const metaMatches = matchesText(mp.title) || matchesText(mp.description);
    if (metaMatches) return [mp];

    const pmThreads = mp.pmThreads.filter((thread) => matchesText(thread.title));
    const crossCuttingThreads = mp.crossCuttingThreads.filter((thread) =>
      matchesText(thread.title),
    );
    const repositories = mp.repositories.filter(
      (repo) =>
        matchesText(repo.title) ||
        matchesText(repo.role) ||
        matchesText(repo.environmentBadge.label) ||
        repo.threads.some((thread) => matchesText(thread.title)),
    );

    if (pmThreads.length === 0 && crossCuttingThreads.length === 0 && repositories.length === 0) {
      return [];
    }

    return [
      {
        ...mp,
        pmThreads,
        crossCuttingThreads,
        repositories,
      },
    ];
  });

  const uncategorizedRepositories = tree.uncategorizedRepositories.filter(
    (repo) =>
      matchesText(repo.title) ||
      matchesText(repo.environmentBadge.label) ||
      repo.threads.some((thread) => matchesText(thread.title)),
  );

  return {
    metaProjects,
    uncategorizedRepositories,
  };
}

export interface RepositoryNavigationThreadCandidate {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly id: ThreadId;
  readonly lineage: OrchestrationV2AppThreadLineage;
  readonly updatedAt: string;
  readonly archivedAt: string | null;
  readonly deletedAt: string | null;
  readonly settledAt: string | null;
}

/** The thread a repository row opens: its latest unsettled listed thread, else its latest one. */
export function resolveRepositoryNavigationTarget(
  threads: ReadonlyArray<RepositoryNavigationThreadCandidate>,
  target: { readonly environmentId: EnvironmentId; readonly projectId: ProjectId },
): ThreadId | null {
  const candidates = threads.filter(
    (thread) =>
      thread.environmentId === target.environmentId &&
      thread.projectId === target.projectId &&
      thread.deletedAt === null &&
      thread.archivedAt === null &&
      isListedThreadLineage(thread.lineage),
  );
  candidates.sort((left, right) => {
    const settledOrder = Number(left.settledAt !== null) - Number(right.settledAt !== null);
    if (settledOrder !== 0) return settledOrder;
    return right.updatedAt.localeCompare(left.updatedAt) || left.id.localeCompare(right.id);
  });
  return candidates[0]?.id ?? null;
}

export type RepositoryOpenStep =
  | { readonly kind: "open-thread"; readonly threadId: ThreadId }
  /** Shells leave out threads settled before `before`; ask the environment for the newest. */
  | { readonly kind: "find-older-settled"; readonly before: string }
  | { readonly kind: "new-thread" }
  /** The project is gone, or its environment cannot confirm it has no thread to open. */
  | { readonly kind: "unavailable" };

/**
 * What a repository row opens. A new draft only when the environment is live and confirms the
 * project lists no thread, as shells omit older settled ones (`olderSettledBefore`).
 */
export function planRepositoryOpen(input: {
  readonly threads: ReadonlyArray<RepositoryNavigationThreadCandidate>;
  readonly target: { readonly environmentId: EnvironmentId; readonly projectId: ProjectId };
  /** The client's record of the project, or null when it has none. */
  readonly project: { readonly archivedAt?: string | null | undefined } | null;
  /** The environment's shell reflects the server now, not a cache or a resync in flight. */
  readonly shellLive: boolean;
  readonly olderSettledBefore: string | null;
  /** The newest older settled thread once read: absent before the read, null for none. */
  readonly olderSettled?: ThreadId | null | undefined;
}): RepositoryOpenStep {
  if (input.project === null) return { kind: "unavailable" };
  const loaded = resolveRepositoryNavigationTarget(input.threads, input.target);
  if (loaded !== null) return { kind: "open-thread", threadId: loaded };
  if (!input.shellLive) return { kind: "unavailable" };
  if (input.olderSettledBefore !== null && input.olderSettled === undefined) {
    return { kind: "find-older-settled", before: input.olderSettledBefore };
  }
  if (input.olderSettled != null) return { kind: "open-thread", threadId: input.olderSettled };
  return input.project.archivedAt == null ? { kind: "new-thread" } : { kind: "unavailable" };
}

export function isActiveMetaProjectThread(
  thread: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId },
  activeThreadRef: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId } | null,
): boolean {
  return (
    activeThreadRef !== null &&
    thread.environmentId === activeThreadRef.environmentId &&
    thread.threadId === activeThreadRef.threadId
  );
}
