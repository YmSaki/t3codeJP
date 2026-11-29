import {
  type EnvironmentId,
  IsoDateTime,
  ISSUE_LIST_PROJECT_LIMIT,
  type IssueListEntry,
  isListedThreadLineage,
  isUnfinishedRunStatus,
  type OrchestrationV2ThreadShell,
  type OrchestratorMcpFailure,
  PULL_REQUEST_LIST_PROJECT_LIMIT,
  type PeerLink,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import type {
  RollupIssueInput,
  RollupPullRequestInput,
  RollupThreadStatus,
} from "@t3tools/shared/metaProjectRollup.core";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as IssueService from "../issue/IssueService.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import {
  MetaProjectDataSource,
  type MetaProjectDataSourceShape,
  type MetaProjectEnvironmentSnapshot,
  type MetaProjectLocalSnapshotOptions,
} from "./MetaProjectService.ts";

/** Pages of 100; a peer with more projects or threads than this is cut off rather than stalling a rollup. */
const MAX_PAGES = 5;
const PAGE_LIMIT = 100;
const LOCAL_THREAD_LIMIT = MAX_PAGES * PAGE_LIMIT;
const FORGE_LIST_LIMIT = 100;
const READ_ONLY_LIMITS = { runtimeMode: "approval-required", interactionMode: "plan" } as const;

// Only the fields a rollup reads: peers on other versions add or drop the rest.
const RemoteProjectPage = Schema.Struct({
  projects: Schema.Array(
    Schema.Struct({
      id: ProjectId,
      title: Schema.String,
      workspaceRoot: Schema.String,
      pinnedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
      archivedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
      deletedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
    }),
  ),
  nextCursor: Schema.NullOr(Schema.Number),
});

const RemoteThreadPage = Schema.Struct({
  threads: Schema.Array(
    Schema.Struct({
      threadId: ThreadId,
      projectId: ProjectId,
      title: Schema.String,
      status: Schema.String,
      settled: Schema.Boolean,
      updatedAt: IsoDateTime,
    }),
  ),
  nextCursor: Schema.NullOr(Schema.Number),
});

/** `waiting` does not say whether the agent waits on an approval or an answer; both need the user. */
export function toRollupThreadStatus(status: string, settled: boolean): RollupThreadStatus {
  if (settled) return "settled";
  if (status === "waiting") return "waiting_input";
  if (status === "failed") return "error";
  return isUnfinishedRunStatus(status) ? "running" : "idle";
}

export function toLocalRollupThreadStatus(
  shell: Pick<OrchestrationV2ThreadShell, "status" | "settledAt" | "pendingRuntimeRequest">,
): RollupThreadStatus {
  if (shell.settledAt !== null) return "settled";
  if (shell.pendingRuntimeRequest !== null) {
    return shell.pendingRuntimeRequest.kind === "user_input" ? "waiting_input" : "waiting_approval";
  }
  if (shell.status === "failed") return "error";
  return isUnfinishedRunStatus(shell.status) ? "running" : "idle";
}

/** The local threads a snapshot reads: these projects' plus these threads, or every thread. */
export type LocalThreadScope =
  | { readonly kind: "all" }
  | {
      readonly kind: "scoped";
      readonly projectIds: ReadonlyArray<ProjectId>;
      readonly threadIds: ReadonlyArray<ThreadId>;
    };

export function selectLocalThreadShells(
  shells: ReadonlyArray<OrchestrationV2ThreadShell>,
  scope: LocalThreadScope = { kind: "all" },
  limit: number = LOCAL_THREAD_LIMIT,
): ReadonlyArray<OrchestrationV2ThreadShell> {
  if (limit <= 0) return [];
  // Scope before the limit, so unrelated projects' threads never take a scoped thread's place.
  const inScope =
    scope.kind === "all"
      ? () => true
      : (shell: OrchestrationV2ThreadShell) =>
          scope.projectIds.includes(shell.projectId) || scope.threadIds.includes(shell.id);
  return shells
    .filter(
      (shell) =>
        inScope(shell) &&
        shell.deletedAt === null &&
        shell.archivedAt === null &&
        isListedThreadLineage(shell.lineage),
    )
    .toSorted((left, right) => {
      const settledOrder = Number(left.settledAt !== null) - Number(right.settledAt !== null);
      if (settledOrder !== 0) return settledOrder;
      const updatedDiff =
        DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt);
      if (updatedDiff !== 0) return updatedDiff;
      return left.id.localeCompare(right.id);
    })
    .slice(0, limit);
}

const chunked = <A>(items: ReadonlyArray<A>, size: number): ReadonlyArray<ReadonlyArray<A>> => {
  const chunks: Array<ReadonlyArray<A>> = [];
  for (let start = 0; start < items.length; start += size) {
    chunks.push(items.slice(start, start + size));
  }
  return chunks;
};

const collectNormalizedViewers = (
  target: Map<string, string>,
  viewers: Readonly<Record<string, string>>,
): void => {
  for (const [host, login] of Object.entries(viewers)) {
    const normalizedHost = host.trim().toLowerCase();
    const normalizedLogin = login.trim().toLowerCase();
    if (normalizedHost.length > 0 && normalizedLogin.length > 0) {
      target.set(normalizedHost, normalizedLogin);
    }
  }
};

const collectPages = Effect.fn("MetaProjectRuntimeWiring.collectPages")(function* <A>(
  fetchPage: (cursor: number) => Effect.Effect<
    {
      readonly items: ReadonlyArray<A>;
      readonly nextCursor: number | null;
    },
    OrchestratorMcpFailure
  >,
) {
  const items: A[] = [];
  let cursor: number | null = 0;
  for (let page = 0; page < MAX_PAGES && cursor !== null; page++) {
    const result: { readonly items: ReadonlyArray<A>; readonly nextCursor: number | null } =
      yield* fetchPage(cursor);
    items.push(...result.items);
    cursor = result.nextCursor;
  }
  return items;
});

const makeSnapshotFetcher = Effect.fn("MetaProjectRuntimeWiring.makeFetcher")(function* () {
  const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
  const projectStore = yield* ProjectStore.ProjectStoreV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const pullRequests = yield* PullRequestService.PullRequestService;
  const issues = yield* IssueService.IssueService;
  const peerLinks = yield* PeerLinks.PeerLinks;
  const client = yield* PeerMcpClient.PeerMcpClient;

  // A forge that is down or unconfigured drops its rows; the rest of the rollup still renders.
  const listOpenPullRequests = Effect.fn("MetaProjectRuntimeWiring.listOpenPullRequests")(
    function* (
      environmentId: EnvironmentId,
      projectIds: ReadonlyArray<ProjectId>,
    ): Effect.fn.Return<{
      readonly entries: ReadonlyArray<RollupPullRequestInput>;
      readonly viewersByHost: ReadonlyMap<string, string>;
    }> {
      const chunks = chunked(projectIds, PULL_REQUEST_LIST_PROJECT_LIMIT);
      const pages = yield* Effect.forEach(chunks, (chunk) =>
        pullRequests.list({ state: "open", projectIds: chunk, limit: FORGE_LIST_LIMIT }).pipe(
          Effect.map((result) => ({
            viewers: result.viewers as Readonly<Record<string, string>>,
            entries: result.entries.map((entry): RollupPullRequestInput => ({
              environmentId,
              projectId: entry.projectId,
              host: entry.host,
              repository: entry.repository,
              number: entry.number,
              title: entry.title,
              url: entry.url,
              state: entry.state,
              isDraft: entry.isDraft,
              checksState: entry.checksState ?? null,
              reviewDecision: entry.reviewDecision ?? null,
              mergeability: entry.mergeability,
              viewerReviewRequested: entry.viewerReviewRequested,
              updatedAt: entry.updatedAt,
            })),
          })),
          Effect.catch((error) =>
            Effect.logDebug("meta project pull requests unavailable", { error }).pipe(
              Effect.as({
                entries: [] as ReadonlyArray<RollupPullRequestInput>,
                viewers: {} as Readonly<Record<string, string>>,
              }),
            ),
          ),
        ),
      );
      const viewersByHost = new Map<string, string>();
      const entries: RollupPullRequestInput[] = [];
      for (const page of pages) {
        collectNormalizedViewers(viewersByHost, page.viewers);
        entries.push(...page.entries);
      }
      return { entries, viewersByHost };
    },
  );

  const listOpenIssues = Effect.fn("MetaProjectRuntimeWiring.listOpenIssues")(function* (
    projectIds: ReadonlyArray<ProjectId>,
  ): Effect.fn.Return<{
    readonly entries: ReadonlyArray<IssueListEntry>;
    readonly viewersByHost: ReadonlyMap<string, string>;
  }> {
    // One listing per chunk lets IssueService read a scope shared by worktrees once, under its
    // own concurrency cap.
    const pages = yield* Effect.forEach(chunked(projectIds, ISSUE_LIST_PROJECT_LIMIT), (chunk) =>
      issues.list({ state: "open", projectIds: chunk, limit: FORGE_LIST_LIMIT }).pipe(
        Effect.map((result) => ({
          viewers: result.viewers as Readonly<Record<string, string>>,
          entries: result.entries,
        })),
        Effect.catch((error) =>
          Effect.logDebug("meta project issues unavailable", { error }).pipe(
            Effect.as({
              entries: [] as ReadonlyArray<IssueListEntry>,
              viewers: {} as Readonly<Record<string, string>>,
            }),
          ),
        ),
      ),
    );
    const viewersByHost = new Map<string, string>();
    const entries: IssueListEntry[] = [];
    for (const page of pages) {
      collectNormalizedViewers(viewersByHost, page.viewers);
      entries.push(...page.entries);
    }
    return { entries, viewersByHost };
  });

  const getLocalSnapshot = Effect.fn("MetaProjectRuntimeWiring.getLocalSnapshot")(function* (
    options?: MetaProjectLocalSnapshotOptions,
  ): Effect.fn.Return<MetaProjectEnvironmentSnapshot> {
    const descriptor = yield* serverEnvironment.getDescriptor;
    const environmentId = descriptor.environmentId;
    const threadScope: LocalThreadScope =
      options?.requestedMembers === undefined && options?.requestedThreads === undefined
        ? { kind: "all" }
        : {
            kind: "scoped",
            projectIds: [
              ...new Set(
                (options.requestedMembers ?? []).flatMap((member) =>
                  member.environmentId === environmentId ? [member.projectId] : [],
                ),
              ),
            ],
            threadIds: [
              ...new Set(
                (options.requestedThreads ?? []).flatMap((thread) =>
                  thread.environmentId === environmentId ? [thread.threadId] : [],
                ),
              ),
            ],
          };
    // A scoped read asks SQLite for those projects and threads only, so unrelated shells are
    // never built.
    const shellReads =
      options?.includeThreads === false
        ? []
        : threadScope.kind === "all"
          ? [projections.getShellSnapshot({ location: "active" })]
          : [
              ...(threadScope.projectIds.length === 0
                ? []
                : [
                    projections.getShellSnapshot({
                      location: "active",
                      projectIds: threadScope.projectIds,
                    }),
                  ]),
              ...(threadScope.threadIds.length === 0
                ? []
                : [
                    projections.getShellSnapshot({
                      location: "active",
                      threadIds: threadScope.threadIds,
                    }),
                  ]),
            ];
    const [projectRows, shells] = yield* Effect.all(
      [
        projectStore
          .list()
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning("meta project local projects unavailable", { error }).pipe(
                Effect.as([]),
              ),
            ),
          ),
        Effect.all(shellReads, { concurrency: "unbounded" }).pipe(
          Effect.map((snapshots) => [
            ...new Map(
              snapshots.flatMap((snapshot) => snapshot.threads).map((s) => [s.id, s] as const),
            ).values(),
          ]),
          Effect.catch((error) =>
            Effect.logWarning("meta project local threads unavailable", { error }).pipe(
              Effect.as([]),
            ),
          ),
        ),
      ],
      { concurrency: "unbounded" },
    );

    const physicalProjects = projectRows.map((row) => ({
      environmentId,
      projectId: row.projectId,
      title: row.title,
      workspaceRoot: row.workspaceRoot,
      pinnedAt: row.pinnedAt,
      archivedAt: row.archivedAt,
      deletedAt: row.deletedAt,
    }));
    const listedShells = selectLocalThreadShells(shells, threadScope);
    const snapshot: MetaProjectEnvironmentSnapshot = {
      environment: {
        environmentId,
        label: descriptor.label,
        isLocal: true,
        online: true,
      },
      physicalProjects,
      threads: listedShells.map((shell) => ({
        environmentId,
        projectId: shell.projectId,
        threadId: shell.id,
        title: shell.title,
        updatedAt: DateTime.formatIso(shell.updatedAt),
        isActive:
          shell.settledAt === null &&
          (shell.pendingRuntimeRequest !== null || isUnfinishedRunStatus(shell.status)),
      })),
      rollupThreads: listedShells.map((shell) => ({
        environmentId,
        projectId: shell.projectId,
        threadId: shell.id,
        title: shell.title,
        status: toLocalRollupThreadStatus(shell),
        updatedAt: DateTime.formatIso(shell.updatedAt),
      })),
    };
    if (options?.includeForgeItems !== true) return snapshot;

    const targetProjectIds =
      options.requestedMembers !== undefined
        ? [
            ...new Set(
              options.requestedMembers
                .filter((member) => member.environmentId === environmentId)
                .map((member) => member.projectId),
            ),
          ]
        : physicalProjects
            .filter((project) => project.deletedAt === null && project.archivedAt === null)
            .map((project) => project.projectId);
    if (targetProjectIds.length === 0) {
      return { ...snapshot, pullRequests: [], issues: [] };
    }
    const [prResult, issueResult] = yield* Effect.all(
      [listOpenPullRequests(environmentId, targetProjectIds), listOpenIssues(targetProjectIds)],
      { concurrency: "unbounded" },
    );
    // `IssueService.list` skips viewer lookups when `involvement` is `"all"`, leaving `result.viewers` empty in production;
    // reuse same-host viewers already resolved by `PullRequestService.list` without issuing extra forge calls, letting explicit issue viewers take precedence.
    const mergedViewersByHost = new Map<string, string>(prResult.viewersByHost);
    for (const [host, login] of issueResult.viewersByHost) {
      mergedViewersByHost.set(host, login);
    }
    const localIssues: ReadonlyArray<RollupIssueInput> = issueResult.entries.map((entry) => {
      const viewer = mergedViewersByHost.get(entry.host.trim().toLowerCase());
      return {
        environmentId,
        projectId: entry.projectId,
        tracker: entry.tracker,
        host: entry.host,
        scope: entry.scope,
        key: entry.key,
        displayKey: entry.displayKey,
        title: entry.title,
        url: entry.url,
        stateCategory: entry.state.category,
        isAssignedToViewer:
          viewer !== undefined &&
          entry.assignees.some((assignee) => assignee.login.trim().toLowerCase() === viewer),
        labels: entry.labels.map((label) => label.name),
        commentCount: entry.commentCount,
        updatedAt: entry.updatedAt,
      };
    });
    return { ...snapshot, pullRequests: prResult.entries, issues: localIssues };
  });

  const fetchRemote = Effect.fn("MetaProjectRuntimeWiring.fetchRemoteEnvironmentSnapshot")(
    function* (
      environmentId: EnvironmentId,
      projectIds: ReadonlyArray<ProjectId>,
    ): Effect.fn.Return<MetaProjectEnvironmentSnapshot | null, OrchestratorMcpFailure> {
      const wanted = new Set(projectIds);
      const keep = (projectId: ProjectId) => wanted.size === 0 || wanted.has(projectId);
      const projects = yield* collectPages((cursor) =>
        client
          .call({
            environmentId,
            tool: "t3_project_list",
            arguments: { cursor, limit: PAGE_LIMIT },
            limits: READ_ONLY_LIMITS,
            success: RemoteProjectPage,
          })
          .pipe(Effect.map((page) => ({ items: page.projects, nextCursor: page.nextCursor }))),
      );
      const threads = yield* collectPages((cursor) =>
        client
          .call({
            environmentId,
            tool: "t3_thread_list",
            arguments: { allProjects: true, includeSubagents: false, cursor, limit: PAGE_LIMIT },
            limits: READ_ONLY_LIMITS,
            success: RemoteThreadPage,
          })
          .pipe(Effect.map((page) => ({ items: page.threads, nextCursor: page.nextCursor }))),
      );
      const link = yield* peerLinks
        .get(environmentId)
        .pipe(Effect.orElseSucceed(() => Option.none<PeerLink>()));
      const visibleThreads = threads.filter((thread) => keep(thread.projectId));
      return {
        environment: {
          environmentId,
          label: Option.match(link, { onNone: () => environmentId, onSome: (l) => l.label }),
          isLocal: false,
          online: true,
        },
        physicalProjects: projects
          .filter((project) => keep(project.id))
          .map((project) => ({
            environmentId,
            projectId: project.id,
            title: project.title,
            workspaceRoot: project.workspaceRoot,
            pinnedAt: project.pinnedAt ?? null,
            archivedAt: project.archivedAt ?? null,
            deletedAt: project.deletedAt ?? null,
          })),
        threads: visibleThreads.map((thread) => ({
          environmentId,
          projectId: thread.projectId,
          threadId: thread.threadId,
          title: thread.title,
          updatedAt: thread.updatedAt,
          isActive: isUnfinishedRunStatus(thread.status),
        })),
        rollupThreads: visibleThreads.map((thread) => ({
          environmentId,
          projectId: thread.projectId,
          threadId: thread.threadId,
          title: thread.title,
          status: toRollupThreadStatus(thread.status, thread.settled),
          updatedAt: thread.updatedAt,
        })),
      };
    },
  );

  /** An unreachable peer still shows in the tree, marked offline; an unknown link shows nothing. */
  const offlineSnapshot = (environmentId: EnvironmentId) =>
    peerLinks.get(environmentId).pipe(
      Effect.orElseSucceed(() => Option.none<PeerLink>()),
      Effect.map(
        Option.match({
          onNone: () => null,
          onSome: (link): MetaProjectEnvironmentSnapshot => ({
            environment: { environmentId, label: link.label, isLocal: false, online: false },
            physicalProjects: [],
            threads: [],
          }),
        }),
      ),
    );

  const fetchRemoteEnvironmentSnapshot: NonNullable<
    MetaProjectDataSourceShape["fetchRemoteEnvironmentSnapshot"]
  > = (environmentId, projectIds) =>
    fetchRemote(environmentId, projectIds).pipe(
      Effect.catchCause((cause) =>
        Effect.logDebug("linked environment rollup unavailable", { environmentId, cause }).pipe(
          Effect.andThen(offlineSnapshot(environmentId)),
        ),
      ),
    );

  return { getLocalSnapshot, fetchRemoteEnvironmentSnapshot } satisfies MetaProjectDataSourceShape;
});

/** Provide before `MetaProjectService.layer`, which reads the data source when it is built. */
export const layer = Layer.effect(MetaProjectDataSource, makeSnapshotFetcher());
