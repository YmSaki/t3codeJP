import { isRuntimeModeAbove, type RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { MetaProject } from "@t3tools/contracts/metaProject";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { normalizeGitRemoteUrl } from "@t3tools/shared/git";

export interface RepoMonitorPmCandidate {
  readonly metaProjectId: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly thread: Pick<
    OrchestrationV2AppThread,
    "projectId" | "deletedAt" | "archivedAt" | "runtimeMode"
  > | null;
}

export function resolveRepoMonitorPmTarget(input: {
  readonly metaProjects: ReadonlyArray<MetaProject>;
  readonly candidates: ReadonlyArray<RepoMonitorPmCandidate>;
  readonly hereEnvironmentId: EnvironmentId;
  readonly targetThreadId: ThreadId | null | undefined;
  readonly runtimeMode: RuntimeMode | undefined;
}) {
  if (input.targetThreadId == null && input.metaProjects.length !== 1) {
    return { reason: "missing or ambiguous meta-project ownership" } as const;
  }
  const candidates = input.candidates.filter(
    (candidate) =>
      (input.targetThreadId == null || candidate.threadId === input.targetThreadId) &&
      (candidate.environmentId !== input.hereEnvironmentId ||
        candidate.thread === null ||
        (candidate.thread.deletedAt === null && candidate.thread.archivedAt === null)),
  );
  const unique = [
    ...new Map(
      candidates.map((candidate) => [
        JSON.stringify([candidate.environmentId, candidate.threadId]),
        candidate,
      ]),
    ).values(),
  ];
  if (unique.length !== 1) return { reason: "missing or ambiguous PM thread" } as const;
  const candidate = unique[0]!;
  if (candidate.environmentId !== input.hereEnvironmentId) {
    return { reason: "PM thread belongs to a linked environment" } as const;
  }
  const thread = candidate.thread;
  if (thread === null) return { reason: "PM thread could not be loaded" } as const;
  if (
    !input.metaProjects.some(
      (metaProject) =>
        metaProject.id === candidate.metaProjectId &&
        metaProject.members.some(
          (member) =>
            member.environmentId === input.hereEnvironmentId &&
            member.projectId === thread.projectId,
        ),
    )
  ) {
    return { reason: "PM thread project does not belong to the matching meta-project" } as const;
  }
  if (isRuntimeModeAbove(thread.runtimeMode, input.runtimeMode ?? "approval-required")) {
    return { reason: "PM thread exceeds the rule runtimeMode ceiling" } as const;
  }
  return {
    target: { threadId: candidate.threadId, projectId: thread.projectId },
  } as const;
}

export function repoMonitorWebhookRepositoryMatches(
  webUrl: string,
  nameWithOwner: string,
  canonicalKey: string,
): boolean {
  try {
    const url = new URL(webUrl);
    return (
      ["https:", "http:"].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      normalizeGitRemoteUrl(webUrl) === canonicalKey.toLowerCase() &&
      normalizeGitRemoteUrl(`${url.origin}/${nameWithOwner}`) === canonicalKey.toLowerCase()
    );
  } catch {
    return false;
  }
}
