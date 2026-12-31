import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { isListedThreadLineage } from "@t3tools/contracts/orchestrationV2";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { RepoMonitorActionKind, RepoMonitorEventKind } from "@t3tools/contracts/repoMonitor";
import type { ServerSettings } from "@t3tools/contracts/settings";
import {
  resolveProjectSettings,
  type LegacyProjectSettingsFields,
} from "@t3tools/shared/projectSettings";

/** Threads a rule can send to. The server only delivers inside the rule's own project. */
export function repoMonitorTargetThreads(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  target: { readonly environmentId: EnvironmentId; readonly projectId: ProjectId },
): ReadonlyArray<EnvironmentThreadShell> {
  return threads
    .filter(
      (thread) =>
        thread.environmentId === target.environmentId &&
        thread.projectId === target.projectId &&
        thread.archivedAt === null &&
        isListedThreadLineage(thread.lineage),
    )
    .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt));
}

/**
 * The model a launched thread would start on, resolved as the server does. Undefined while the
 * environment's settings or the project are not loaded: unknown is not the same as unset.
 */
export function repoMonitorLaunchModel(
  settings: ServerSettings | null,
  project: (LegacyProjectSettingsFields & { readonly id: ProjectId }) | null,
): ModelSelection | null | undefined {
  if (settings === null || project === null) return undefined;
  return resolveProjectSettings(settings, project.id, project).settings.defaultModelSelection;
}

export type RepoMonitorRuleDraftProblem =
  | "name_required"
  | "event_kind_required"
  | "prompt_required"
  | "target_thread_required"
  | "default_model_required";

/** Why a rule cannot be saved yet, or null. Each problem would otherwise fail when the rule fires. */
export function repoMonitorRuleDraftProblem(
  draft: {
    readonly enabled: boolean;
    readonly name: string;
    readonly eventKinds: ReadonlyArray<RepoMonitorEventKind>;
    readonly promptTemplate: string;
    readonly actionKind: RepoMonitorActionKind;
    readonly targetThreadId: string;
    readonly modelSelection?: ModelSelection | null;
  },
  launchModel: ModelSelection | null | undefined,
): RepoMonitorRuleDraftProblem | null {
  if (draft.name.trim().length === 0) return "name_required";
  if (draft.eventKinds.length === 0) return "event_kind_required";
  if (draft.promptTemplate.trim().length === 0) return "prompt_required";
  if (
    draft.enabled &&
    draft.actionKind === "send_to_thread" &&
    draft.targetThreadId.trim().length === 0
  ) {
    return "target_thread_required";
  }
  if (
    draft.enabled &&
    draft.actionKind === "launch_thread" &&
    (draft.modelSelection ?? null) === null &&
    launchModel === null
  ) {
    return "default_model_required";
  }
  return null;
}

/** The upsert's model field: omitted where the server would drop it, null to clear. */
export function repoMonitorRuleModelSelectionInput(
  actionKind: RepoMonitorActionKind,
  modelSelection: ModelSelection | null,
  serverStoresModel: boolean,
): { readonly modelSelection?: ModelSelection | null } {
  if (!serverStoresModel) return {};
  return { modelSelection: actionKind === "launch_thread" ? modelSelection : null };
}
