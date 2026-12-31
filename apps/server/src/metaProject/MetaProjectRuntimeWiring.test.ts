import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import { EnvironmentId, EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  IssueTrackerKind,
  IssueUnavailableError,
  type IssueListEntry,
} from "@t3tools/contracts/issue";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { PeerLink } from "@t3tools/contracts/peerLink";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  type PullRequestListEntry,
  PullRequestUnavailableError,
} from "@t3tools/contracts/pullRequest";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type {
  IssueTrackerApi,
  StandaloneIssueTrackerApi,
} from "@t3tools/source-control-core/server/IssueTracker";
import { normalizeGitRemoteUrl } from "@t3tools/shared/git";
import * as IssueTrackerRegistry from "../issue/IssueTrackerRegistry.ts";
import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as IssueService from "../issue/IssueService.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as MetaProjectRuntimeWiring from "./MetaProjectRuntimeWiring.ts";
import * as MetaProjectService from "./MetaProjectService.ts";

const sqliteProjections = ProjectionStore.layer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provide(NodeCrypto.layer),
);

const envLocal = EnvironmentId.make("env-laptop");
const envWorker = EnvironmentId.make("env-worker");
const envDown = EnvironmentId.make("env-down");
const envUnknown = EnvironmentId.make("env-unknown");
const projApi = ProjectId.make("proj-api");
const projWeb = ProjectId.make("proj-web");
const projOther = ProjectId.make("proj-other");
const epoch = DateTime.makeUnsafe("2026-11-22T00:00:00.000Z");

const linkFor = (environmentId: EnvironmentId, label: string): PeerLink => ({
  environmentId,
  label,
  urls: ["https://worker.tailnet.ts.net"],
  access: AuthMcpClientAccess.make("full-access"),
  linkedAt: epoch,
  expiresAt: DateTime.add(epoch, { days: 30 }),
  lastReachedAt: epoch,
  lastError: null,
});

const thread = (threadId: string, projectId: string, status: string, settled = false) => ({
  threadId,
  projectId,
  title: `Thread ${threadId}`,
  status,
  settled,
  updatedAt: "2026-11-22T10:00:00.000Z",
  itemCount: 4,
});

// Only the fields the wiring reads; the rest of a row is irrelevant to the snapshot.
const projectRow = (projectId: ProjectId, overrides: Partial<ProjectStore.ProjectRow> = {}) =>
  ({
    projectId,
    title: `Project ${projectId}`,
    workspaceRoot: `/work/${projectId}`,
    pinnedAt: null,
    archivedAt: null,
    deletedAt: null,
    ...overrides,
  }) as ProjectStore.ProjectRow;

const shell = (
  id: string,
  projectId: ProjectId,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
) =>
  ({
    id: ThreadId.make(id),
    projectId,
    title: `Thread ${id}`,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: ThreadId.make(id) },
    status: "idle",
    pendingRuntimeRequest: null,
    settledAt: null,
    archivedAt: null,
    deletedAt: null,
    updatedAt: epoch,
    ...overrides,
  }) as OrchestrationV2ThreadShell;

const actor = (login: string) => ({ login, name: null, avatarUrl: null });

const pullRequestEntry = (projectId: ProjectId, number: number): PullRequestListEntry => ({
  provider: SourceControlProviderKind.make("github"),
  host: "github.com",
  projectId,
  projectTitle: `Project ${projectId}`,
  repository: "acme/platform",
  number,
  title: `PR ${number}`,
  url: `https://github.com/acme/platform/pull/${number}`,
  author: actor("octo"),
  headBranch: "feature",
  baseBranch: "main",
  state: "open",
  isDraft: true,
  mergeability: "conflicting",
  additions: 0,
  deletions: 0,
  createdAt: "2026-11-21T00:00:00.000Z",
  updatedAt: "2026-11-22T00:00:00.000Z",
  viewerReviewRequested: true,
  labels: [],
  checksState: "failing",
});

const issueEntry = (
  projectId: ProjectId,
  key: string,
  assignees: ReadonlyArray<string>,
): IssueListEntry => ({
  tracker: IssueTrackerKind.make("github"),
  host: "github.com",
  scope: "acme/platform",
  key,
  displayKey: `#${key}`,
  title: `Issue ${key}`,
  url: `https://github.com/acme/platform/issues/${key}`,
  author: null,
  state: { category: "open", name: "Open" },
  createdAt: "2026-11-21T00:00:00.000Z",
  updatedAt: "2026-11-22T00:00:00.000Z",
  closedAt: null,
  assignees: assignees.map(actor),
  labels: [{ name: "bug", color: null }],
  commentCount: 3,
  projectId,
  projectTitle: `Project ${projectId}`,
});

const wiringLayer = <E = never>(mocks: {
  readonly peerCall?: PeerMcpClient.PeerMcpClient["Service"]["call"];
  readonly peerGet?: PeerLinks.PeerLinks["Service"]["get"];
  readonly projects?: ReadonlyArray<ProjectStore.ProjectRow>;
  readonly shells?: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly getShellSnapshot?: ProjectionStore.ProjectionStoreV2["Service"]["getShellSnapshot"];
  readonly projections?: Layer.Layer<ProjectionStore.ProjectionStoreV2, E>;
  readonly listPullRequests?: PullRequestService.PullRequestService["Service"]["list"];
  readonly issues?: Layer.Layer<IssueService.IssueService>;
  readonly listIssues?: IssueService.IssueService["Service"]["list"];
}) =>
  MetaProjectRuntimeWiring.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(PeerMcpClient.PeerMcpClient)(
          mocks.peerCall === undefined ? {} : { call: mocks.peerCall },
        ),
        Layer.mock(PeerLinks.PeerLinks)(mocks.peerGet === undefined ? {} : { get: mocks.peerGet }),
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getDescriptor: Effect.succeed({
            environmentId: envLocal,
            label: "Laptop",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "0.0.0-test",
            capabilities: { repositoryIdentity: false },
          }),
        }),
        Layer.mock(ProjectStore.ProjectStoreV2)({
          list: () => Effect.succeed(mocks.projects ?? []),
        }),
        mocks.projections ??
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            listRepositoryThreadCandidateIds: (scope) =>
              Effect.succeed(
                MetaProjectRuntimeWiring.selectLocalThreadShells(
                  mocks.shells ?? [],
                  scope === undefined ? { kind: "all" } : { kind: "scoped", ...scope },
                ).map((thread) => thread.id),
              ),
            getShellSnapshot:
              mocks.getShellSnapshot ??
              (() =>
                Effect.succeed({
                  schemaVersion: 1,
                  snapshotSequence: 0,
                  threads: mocks.shells ?? [],
                  archivedThreads: [],
                })),
          }),
        Layer.mock(PullRequestService.PullRequestService)({
          pollsChecks: () => false,
          ...(mocks.listPullRequests === undefined ? {} : { list: mocks.listPullRequests }),
        }),
        mocks.issues ??
          Layer.mock(IssueService.IssueService)(
            mocks.listIssues === undefined ? {} : { list: mocks.listIssues },
          ),
      ),
    ),
  );

it("maps local thread shells onto rollup statuses, telling approvals from questions", () => {
  const request = (kind: "user_input" | "command") => ({
    id: "request" as never,
    kind,
    createdAt: epoch,
  });
  const status = (overrides: Partial<OrchestrationV2ThreadShell>) =>
    MetaProjectRuntimeWiring.toLocalRollupThreadStatus(shell("th", projApi, overrides));
  expect(
    status({ settledAt: epoch, status: "running", pendingRuntimeRequest: request("command") }),
  ).toBe("settled");
  expect(status({ status: "waiting", pendingRuntimeRequest: request("command") })).toBe(
    "waiting_approval",
  );
  expect(status({ status: "waiting", pendingRuntimeRequest: request("user_input") })).toBe(
    "waiting_input",
  );
  expect(status({ status: "failed" })).toBe("error");
  expect(status({ status: "running" })).toBe("running");
  expect(status({ status: "waiting" })).toBe("running");
  expect(status({ status: "completed" })).toBe("idle");
  expect(status({ status: "idle" })).toBe("idle");
});

it.effect("fetches a linked peer's projects and threads, paging, and marks failures offline", () =>
  Effect.gen(function* () {
    const calls: Array<{ readonly environmentId: string; readonly tool: string; cursor: unknown }> =
      [];
    const pages: Record<string, ReadonlyArray<unknown>> = {
      t3_project_list: [
        {
          projects: [
            { id: "proj-api", title: "API", workspaceRoot: "/srv/api", deletedAt: null },
            { id: "proj-other", title: "Other", workspaceRoot: "/srv/other", deletedAt: null },
          ],
          nextCursor: null,
        },
      ],
      t3_thread_list: [
        { threads: [thread("th-1", "proj-api", "running")], nextCursor: 1 },
        {
          threads: [thread("th-2", "proj-api", "waiting"), thread("th-3", "proj-other", "idle")],
          nextCursor: null,
          total: 3,
        },
      ],
    };

    const layer = wiringLayer({
      peerCall: (input) => {
        const cursor = input.arguments.cursor;
        calls.push({ environmentId: input.environmentId, tool: input.tool, cursor });
        if (input.environmentId !== envWorker) {
          return Effect.fail(
            new OrchestratorMcpFailure({ code: "orchestration_error", message: "down" }),
          );
        }
        const page = pages[input.tool]?.[typeof cursor === "number" ? cursor : 0];
        // oxlint-disable-next-line t3code/no-inline-schema-compile -- the mock decodes with whatever schema each call passes in.
        return Schema.decodeUnknownEffect(input.success)(page).pipe(Effect.orDie);
      },
      peerGet: (environmentId) =>
        Effect.succeed(
          environmentId === envWorker
            ? Option.some(linkFor(envWorker, "Worker"))
            : environmentId === envDown
              ? Option.some(linkFor(envDown, "Sleeping Box"))
              : Option.none(),
        ),
    });

    const dataSource = yield* MetaProjectService.MetaProjectDataSource.pipe(Effect.provide(layer));
    const fetch = dataSource.fetchRemoteEnvironmentSnapshot!;

    const snapshot = yield* fetch(envWorker, [projApi]);
    expect(snapshot?.environment).toEqual({
      environmentId: envWorker,
      label: "Worker",
      isLocal: false,
      online: true,
    });
    expect(snapshot?.physicalProjects.map((project) => project.projectId)).toEqual(["proj-api"]);
    expect(snapshot?.threads.map((t) => [t.threadId, t.isActive])).toEqual([
      ["th-1", true],
      ["th-2", true],
    ]);
    expect(snapshot?.rollupThreads?.map((t) => t.status)).toEqual(["running", "waiting_input"]);
    expect(calls.filter((call) => call.tool === "t3_thread_list").map((c) => c.cursor)).toEqual([
      0, 1,
    ]);

    const down = yield* fetch(envDown, [projApi]);
    expect(down).toEqual({
      environment: { environmentId: envDown, label: "Sleeping Box", isLocal: false, online: false },
      physicalProjects: [],
      threads: [],
    });

    expect(yield* fetch(envUnknown, [])).toBeNull();
  }),
);

it.effect(
  "reads local projects and listed threads without touching forges unless the rollup asks",
  () =>
    Effect.gen(function* () {
      const forgeCalls: string[] = [];
      const layer = wiringLayer({
        projects: [
          projectRow(projApi),
          projectRow(projWeb, { archivedAt: "2026-11-01T00:00:00Z" }),
        ],
        shells: [
          shell("th-run", projApi, { status: "running" }),
          shell("th-ask", projApi, {
            status: "waiting",
            pendingRuntimeRequest: { id: "req" as never, kind: "command", createdAt: epoch },
          }),
          shell("th-done", projApi, { status: "completed", settledAt: epoch }),
          shell("th-deleted", projApi, { deletedAt: epoch }),
          shell("th-archived", projApi, { archivedAt: epoch }),
          shell("th-sub", projApi, {
            status: "running",
            lineage: {
              parentThreadId: ThreadId.make("th-run"),
              relationshipToParent: "subagent",
              rootThreadId: ThreadId.make("th-run"),
            },
          }),
          shell("th-side", projApi, {
            lineage: {
              parentThreadId: ThreadId.make("th-run"),
              relationshipToParent: null,
              rootThreadId: ThreadId.make("th-run"),
              sideChat: true,
            },
          }),
        ],
        listPullRequests: () => {
          forgeCalls.push("pullRequests");
          return Effect.die("unexpected forge read");
        },
        listIssues: () => {
          forgeCalls.push("issues");
          return Effect.die("unexpected forge read");
        },
      });
      const dataSource = yield* MetaProjectService.MetaProjectDataSource.pipe(
        Effect.provide(layer),
      );

      for (const options of [undefined, { includeForgeItems: false }]) {
        const snapshot = yield* dataSource.getLocalSnapshot!(options);
        expect(snapshot.environment).toEqual({
          environmentId: envLocal,
          label: "Laptop",
          isLocal: true,
          online: true,
        });
        expect(snapshot.physicalProjects.map((p) => [p.projectId, p.archivedAt])).toEqual([
          ["proj-api", null],
          ["proj-web", "2026-11-01T00:00:00Z"],
        ]);
        expect(snapshot.threads.map((t) => [t.threadId, t.isActive, t.updatedAt])).toEqual([
          ["th-ask", true, "2026-11-22T00:00:00.000Z"],
          ["th-run", true, "2026-11-22T00:00:00.000Z"],
          ["th-done", false, "2026-11-22T00:00:00.000Z"],
        ]);
        expect(snapshot.rollupThreads?.map((t) => [t.threadId, t.status])).toEqual([
          ["th-ask", "waiting_approval"],
          ["th-run", "running"],
          ["th-done", "settled"],
        ]);
        expect(snapshot.pullRequests).toBeUndefined();
        expect(snapshot.issues).toBeUndefined();
      }
      expect(forgeCalls).toEqual([]);
    }),
);

it.effect("lists open forge items for the requested local members only", () =>
  Effect.gen(function* () {
    const pullRequestInputs: unknown[] = [];
    const issueInputs: unknown[] = [];
    const layer = wiringLayer({
      projects: [projectRow(projApi), projectRow(projWeb), projectRow(projOther)],
      listPullRequests: (input) => {
        pullRequestInputs.push(input);
        return Effect.succeed({
          viewers: { "github.com": "Octo" },
          providers: [],
          entries: (input.projectIds ?? []).map((projectId) => pullRequestEntry(projectId, 7)),
          errors: [],
          truncated: false,
          nextCursors: {},
        });
      },
      listIssues: (input, options) => {
        issueInputs.push([input, options]);
        const projectId = options?.projectIds?.[0] ?? projOther;
        return Effect.succeed({
          viewers: { "github.com": "  Octo-Cat " },
          trackers: [],
          entries: [
            issueEntry(projectId, `${projectId}-1`, ["octo-cat"]),
            issueEntry(projectId, `${projectId}-2`, ["someone-else"]),
          ],
          errors: [],
          nextCursors: {},
        });
      },
    });
    const dataSource = yield* MetaProjectService.MetaProjectDataSource.pipe(Effect.provide(layer));

    const snapshot = yield* dataSource.getLocalSnapshot!({
      includeForgeItems: true,
      requestedMembers: [
        { environmentId: envLocal, projectId: projApi },
        { environmentId: envLocal, projectId: projApi },
        { environmentId: envWorker, projectId: projWeb },
      ],
    });

    expect(pullRequestInputs).toEqual([{ state: "open", projectIds: [projApi], limit: 100 }]);
    expect(issueInputs).toEqual([
      [
        { state: "open", limit: 100 },
        { projectIds: [projApi], includeViewers: true },
      ],
    ]);
    expect(snapshot.pullRequests).toEqual([
      {
        environmentId: envLocal,
        projectId: projApi,
        host: "github.com",
        repository: "acme/platform",
        number: 7,
        title: "PR 7",
        url: "https://github.com/acme/platform/pull/7",
        state: "open",
        isDraft: true,
        checksState: "failing",
        reviewDecision: null,
        mergeability: "conflicting",
        viewerReviewRequested: true,
        updatedAt: "2026-11-22T00:00:00.000Z",
      },
    ]);
    expect(snapshot.issues?.[0]).toEqual({
      environmentId: envLocal,
      projectId: projApi,
      tracker: "github",
      host: "github.com",
      scope: "acme/platform",
      key: "proj-api-1",
      displayKey: "#proj-api-1",
      title: "Issue proj-api-1",
      url: "https://github.com/acme/platform/issues/proj-api-1",
      stateCategory: "open",
      isAssignedToViewer: true,
      labels: ["bug"],
      commentCount: 3,
      updatedAt: "2026-11-22T00:00:00.000Z",
    });
    expect(snapshot.issues?.map((issue) => issue.isAssignedToViewer)).toEqual([true, false]);
  }),
);

it.effect("keeps the local snapshot when a forge listing fails", () =>
  Effect.gen(function* () {
    const layer = wiringLayer({
      projects: [projectRow(projApi), projectRow(projWeb)],
      shells: [shell("th-run", projApi, { status: "running" })],
      listPullRequests: () =>
        Effect.fail(new PullRequestUnavailableError({ reason: "cli-unauthenticated" })),
      listIssues: () => Effect.fail(new IssueUnavailableError({ reason: "unauthenticated" })),
    });
    const dataSource = yield* MetaProjectService.MetaProjectDataSource.pipe(Effect.provide(layer));

    const snapshot = yield* dataSource.getLocalSnapshot!({ includeForgeItems: true });

    expect(snapshot.rollupThreads?.map((t) => t.threadId)).toEqual(["th-run"]);
    expect(snapshot.pullRequests).toEqual([]);
    expect(snapshot.issues).toEqual([]);
  }),
);

it.effect("lets a forge defect or interruption through instead of an empty listing", () =>
  Effect.gen(function* () {
    const ok = Effect.succeed({
      viewers: {},
      trackers: [],
      providers: [],
      entries: [],
      errors: [],
      truncated: false,
      nextCursors: {},
    });
    const outcomes: ReadonlyArray<{
      readonly listPullRequests: PullRequestService.PullRequestService["Service"]["list"];
      readonly listIssues: IssueService.IssueService["Service"]["list"];
    }> = [
      { listPullRequests: () => Effect.die("forge exploded"), listIssues: () => ok },
      { listPullRequests: () => ok, listIssues: () => Effect.die("tracker exploded") },
      { listPullRequests: () => Effect.interrupt, listIssues: () => ok },
      { listPullRequests: () => ok, listIssues: () => Effect.interrupt },
    ];
    const causes: Array<readonly [boolean, boolean]> = [];
    for (const forge of outcomes) {
      const layer = wiringLayer({ projects: [projectRow(projApi)], ...forge });
      const dataSource = yield* MetaProjectService.MetaProjectDataSource.pipe(
        Effect.provide(layer),
      );
      const exit = yield* Effect.exit(dataSource.getLocalSnapshot!({ includeForgeItems: true }));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        causes.push([Cause.hasDies(exit.cause), Cause.hasInterrupts(exit.cause)]);
      }
    }
    expect(causes).toEqual([
      [true, false],
      [true, false],
      [false, true],
      [false, true],
    ]);
  }),
);

it.effect("uses issue viewers independently of PR hosts and preserves unknown accounts", () =>
  Effect.gen(function* () {
    const layer = wiringLayer({
      projects: [projectRow(projApi), projectRow(projWeb)],
      listPullRequests: (input) =>
        Effect.succeed({
          viewers: { "GitHub.com": "  Octo-Cat ", "gitlab.example": "gl-pr-user" },
          providers: [],
          entries: (input.projectIds ?? []).map((projectId) => pullRequestEntry(projectId, 7)),
          errors: [],
          truncated: false,
          nextCursors: {},
        }),
      listIssues: () =>
        Effect.succeed({
          viewers: { "gitlab.example": "Explicit-Issue-Viewer", "linear.app": "  Linear-User " },
          trackers: [],
          entries: [
            issueEntry(projApi, "api-1", ["octo-cat"]),
            issueEntry(projApi, "api-2", ["someone-else"]),
            {
              ...issueEntry(projWeb, "web-1", ["explicit-issue-viewer"]),
              host: "gitlab.example",
            },
            {
              ...issueEntry(projWeb, "web-2", ["gl-pr-user"]),
              host: "gitlab.example",
            },
            {
              ...issueEntry(projWeb, "ENG-1", ["linear-user"]),
              tracker: IssueTrackerKind.make("linear"),
              host: "linear.app",
            },
            {
              ...issueEntry(projWeb, "ENG-2", ["someone-else"]),
              tracker: IssueTrackerKind.make("linear"),
              host: "linear.app",
            },
          ],
          errors: [],
          nextCursors: {},
        }),
    });
    const dataSource = yield* MetaProjectService.MetaProjectDataSource.pipe(Effect.provide(layer));

    const snapshot = yield* dataSource.getLocalSnapshot!({
      includeForgeItems: true,
      requestedMembers: [
        { environmentId: envLocal, projectId: projApi },
        { environmentId: envLocal, projectId: projWeb },
      ],
    });

    expect(snapshot.issues?.map((issue) => [issue.key, issue.isAssignedToViewer])).toEqual([
      ["api-1", undefined],
      ["api-2", undefined],
      ["web-1", true],
      ["web-2", false],
      ["ENG-1", true],
      ["ENG-2", false],
    ]);
  }),
);

it("selectLocalThreadShells filters excluded lineages and prioritizes unsettled and recent shells", () => {
  const t = (iso: string) => DateTime.makeUnsafe(iso);
  const shells: ReadonlyArray<OrchestrationV2ThreadShell> = [
    shell("th-deleted", projApi, { deletedAt: t("2026-11-29T00:00:00.000Z") }),
    shell("th-archived", projApi, { archivedAt: t("2026-11-29T00:00:00.000Z") }),
    shell("th-sub", projApi, {
      lineage: {
        parentThreadId: ThreadId.make("th-a"),
        relationshipToParent: "subagent",
        rootThreadId: ThreadId.make("th-a"),
      },
    }),
    shell("th-side", projApi, {
      lineage: {
        parentThreadId: ThreadId.make("th-a"),
        relationshipToParent: null,
        rootThreadId: ThreadId.make("th-a"),
        sideChat: true,
      },
    }),
    shell("th-settled-newest", projApi, {
      updatedAt: t("2026-11-28T00:00:00.000Z"),
      settledAt: t("2026-11-28T00:00:00.000Z"),
    }),
    shell("th-b", projApi, { updatedAt: t("2026-11-25T00:00:00.000Z") }),
    shell("th-a", projApi, { updatedAt: t("2026-11-25T00:00:00.000Z") }),
    shell("th-unsettled-old", projApi, { updatedAt: t("2026-11-20T00:00:00.000Z") }),
  ];

  const all = { kind: "all" } as const;
  expect(MetaProjectRuntimeWiring.selectLocalThreadShells(shells, all, 2).map((s) => s.id)).toEqual(
    ["th-a", "th-b"],
  );
  expect(MetaProjectRuntimeWiring.selectLocalThreadShells(shells).map((s) => s.id)).toEqual([
    "th-a",
    "th-b",
    "th-unsettled-old",
    "th-settled-newest",
  ]);
  // The scope applies before the limit: newer unrelated threads never take a scoped one's place.
  const scoped = [
    ...shells,
    shell("th-other-newer", projOther, { updatedAt: t("2026-11-29T00:00:00.000Z") }),
    shell("th-linked", projOther, { updatedAt: t("2026-11-01T00:00:00.000Z") }),
  ];
  expect(
    MetaProjectRuntimeWiring.selectLocalThreadShells(
      scoped,
      { kind: "scoped", projectIds: [], threadIds: [ThreadId.make("th-linked")] },
      1,
    ).map((s) => s.id),
  ).toEqual(["th-linked"]);
});

it.effect("reads no thread shells for a snapshot that leaves threads out", () =>
  Effect.gen(function* () {
    const layer = wiringLayer({
      projects: [projectRow(projApi)],
      getShellSnapshot: () => Effect.die("thread shells were read"),
    });
    const dataSource = yield* MetaProjectService.MetaProjectDataSource.pipe(Effect.provide(layer));

    const snapshot = yield* dataSource.getLocalSnapshot!({
      includeForgeItems: false,
      includeThreads: false,
    });

    expect(snapshot.physicalProjects.map((p) => p.projectId)).toEqual([projApi]);
    expect(snapshot.threads).toEqual([]);
    expect(snapshot.rollupThreads).toEqual([]);
  }),
);

it.effect(
  "keeps every member and linked thread in SQLite past 500 newer unfinished threads elsewhere",
  () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const createThread = (input: {
        readonly id: string;
        readonly projectId: ProjectId;
        readonly updatedAt: DateTime.Utc;
        readonly settledAt?: DateTime.Utc;
      }) =>
        store.apply({
          id: EventId.make(`event:${input.id}`),
          type: "thread.created",
          threadId: ThreadId.make(input.id),
          occurredAt: input.updatedAt,
          payload: {
            createdBy: "user",
            creationSource: "web",
            id: ThreadId.make(input.id),
            projectId: input.projectId,
            title: input.id,
            providerInstanceId: ProviderInstanceId.make("codex"),
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: {
              parentThreadId: null,
              relationshipToParent: null,
              rootThreadId: ThreadId.make(input.id),
            },
            forkedFrom: null,
            createdAt: input.updatedAt,
            updatedAt: input.updatedAt,
            archivedAt: null,
            settledOverride: input.settledAt === undefined ? null : "settled",
            settledAt: input.settledAt ?? null,
            lastVisitedAt: null,
            deletedAt: null,
          },
        });
      const newer = DateTime.makeUnsafe("2026-11-28T00:00:00.000Z");
      for (let index = 0; index < 500; index += 1) {
        yield* createThread({
          id: `th-unrelated-${String(index).padStart(3, "0")}`,
          projectId: projOther,
          updatedAt: newer,
        });
      }
      yield* createThread({
        id: "th-member-settled",
        projectId: projApi,
        updatedAt: epoch,
        settledAt: epoch,
      });
      yield* createThread({ id: "th-member", projectId: projApi, updatedAt: epoch });
      yield* createThread({
        id: "th-pm",
        projectId: projOther,
        updatedAt: epoch,
        settledAt: epoch,
      });

      const dataSource = yield* MetaProjectService.MetaProjectDataSource;
      const snapshot = yield* dataSource.getLocalSnapshot!({
        includeForgeItems: false,
        requestedMembers: [{ environmentId: envLocal, projectId: projApi }],
        requestedThreads: [
          { environmentId: envLocal, threadId: ThreadId.make("th-pm") },
          { environmentId: envWorker, threadId: ThreadId.make("th-unrelated-000") },
        ],
      });

      expect(snapshot.rollupThreads?.map((t) => [t.threadId, t.status])).toEqual([
        ["th-member", "idle"],
        ["th-member-settled", "settled"],
        ["th-pm", "settled"],
      ]);

      const memberUpdatedAt = DateTime.makeUnsafe("2026-11-27T00:00:00.000Z");
      for (let index = 0; index < 500; index += 1) {
        yield* createThread({
          id: `th-selected-${String(index).padStart(3, "0")}`,
          projectId: projApi,
          updatedAt: memberUpdatedAt,
        });
      }
      const sql = yield* SqlClient.SqlClient;
      // Invalid full-shell fields prove excluded rows never reach expensive shell decoding.
      yield* sql`
        CREATE TEMP TABLE excluded_threads AS
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1200)
        SELECT t.*, n.i AS clone_index FROM orchestration_v2_projection_threads t, n
        WHERE t.thread_id = 'th-member-settled'
      `;
      yield* sql`
        UPDATE excluded_threads SET
          thread_id = printf('th-excluded-%04d', clone_index),
          updated_at = '2026-11-29T00:00:00.000Z',
          payload_json = json_set(payload_json,
            '$.id', printf('th-excluded-%04d', clone_index),
            '$.lineage.rootThreadId', printf('th-excluded-%04d', clone_index),
            '$.lineage.relationshipToParent', CASE WHEN clone_index > 600 THEN 'subagent' ELSE NULL END,
            '$.settledAt', CASE WHEN clone_index > 600 THEN NULL ELSE '2026-11-22T00:00:00.000Z' END,
            '$.settledOverride', CASE WHEN clone_index > 600 THEN NULL ELSE 'settled' END,
            '$.updatedAt', '2026-11-29T00:00:00.000Z',
            '$.runtimeMode', 'invalid')
      `;
      yield* sql`ALTER TABLE excluded_threads DROP COLUMN clone_index`;
      yield* sql`INSERT INTO orchestration_v2_projection_threads SELECT * FROM excluded_threads`;
      expect((yield* store.getShellSnapshot({ location: "active" }).pipe(Effect.flip))._tag).toBe(
        "ProjectionStoreReadError",
      );
      for (const scoped of [false, true]) {
        const bounded = yield* dataSource.getLocalSnapshot!({
          includeForgeItems: false,
          ...(scoped
            ? {
                requestedMembers: [{ environmentId: envLocal, projectId: projApi }],
                requestedThreads: [
                  { environmentId: envLocal, threadId: ThreadId.make("th-selected-000") },
                  { environmentId: envLocal, threadId: ThreadId.make("th-pm") },
                ],
              }
            : {}),
        });
        expect(bounded.threads?.map((t) => t.threadId)).toEqual(
          Array.from(
            { length: 500 },
            (_, index) =>
              `${scoped ? "th-selected" : "th-unrelated"}-${String(index).padStart(3, "0")}`,
          ),
        );
      }
    }).pipe(
      // One build memoizes `sqliteProjections`, so the test seeds the store the wiring reads.
      Effect.provide(
        Layer.merge(
          wiringLayer({ projects: [projectRow(projApi)], projections: sqliteProjections }),
          sqliteProjections,
        ),
      ),
    ),
);

it.effect("deduplicates tracker reads across more than 100 rollup members", () =>
  Effect.gen(function* () {
    const projects = Array.from({ length: 101 }, (_, index) =>
      projectRow(ProjectId.make(`worktree-${index}`)),
    );
    const calls: string[] = [];
    const viewerCalls: string[] = [];
    const unsupported = () => Effect.die("unexpected tracker operation");
    const tracker: IssueTrackerApi = {
      kind: IssueTrackerKind.make("github"),
      capabilities: {
        create: false,
        edit: false,
        comment: false,
        labels: false,
        assignees: false,
        reactions: false,
        templates: false,
        linkedPullRequests: false,
        events: false,
        search: false,
      },
      getViewer: (input) =>
        Effect.sync(() => {
          viewerCalls.push(input.host);
          return "octo-cat";
        }),
      listIssues: (input) =>
        Effect.sync(() => {
          calls.push(input.scope);
          return {
            items: [issueEntry(projects[0]!.projectId, "1", ["octo-cat"])],
            nextCursor: null,
          };
        }),
      getIssue: unsupported,
      getComments: unsupported,
      comment: unsupported,
      update: unsupported,
      setState: unsupported,
    };
    const linearTracker: StandaloneIssueTrackerApi = {
      ...tracker,
      kind: IssueTrackerKind.make("linear"),
      standalone: {
        tracker: IssueTrackerKind.make("linear"),
        displayName: "Linear",
        host: "linear.app",
        scopeNoun: "team",
        credential: { label: "Personal API key", helpUrl: null },
      },
      parseIssueUrl: () => null,
      probeCredential: () => Effect.succeed({ account: "linear-user", scopes: [] }),
      getViewer: (input) =>
        Effect.sync(() => {
          viewerCalls.push(input.host);
          return "linear-user";
        }),
      listIssues: (input) =>
        Effect.sync(() => {
          calls.push(input.scope);
          return {
            items: [
              issueEntry(projects[0]!.projectId, "ENG-1", ["linear-user"]),
              issueEntry(projects[0]!.projectId, "ENG-2", ["someone-else"]),
            ],
            nextCursor: null,
          };
        }),
    };
    const issues = IssueService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProjectService.ProjectService)({
            listShells: () =>
              Effect.succeed(
                projects.map((row) => ({
                  id: row.projectId,
                  title: row.title,
                  workspaceRoot: row.workspaceRoot,
                  defaultModelSelection: null,
                  scripts: [],
                  createdAt: "2026-11-22T00:00:00Z",
                  updatedAt: "2026-11-22T00:00:00Z",
                  repositoryIdentity: {
                    canonicalKey: normalizeGitRemoteUrl("https://github.com/acme/shared.git"),
                    locator: {
                      source: "git-remote" as const,
                      remoteName: "origin",
                      remoteUrl: "https://github.com/acme/shared.git",
                    },
                    provider: SourceControlProviderKind.make("github"),
                    displayName: "acme/shared",
                  },
                })),
              ),
          }),
          Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
            resolve: () => Effect.succeed(null),
          }),
          Layer.mock(IssueTrackerBindings.IssueTrackerBindingsRepository)({
            list: () =>
              Effect.succeed(
                new Map(
                  projects.map((row) => [
                    row.projectId,
                    { tracker: IssueTrackerKind.make("linear"), scope: "ENG" },
                  ]),
                ),
              ),
          }),
          Layer.succeed(
            IssueTrackerRegistry.IssueTrackerRegistry,
            IssueTrackerRegistry.fromTrackers([tracker, linearTracker]),
          ),
        ),
      ),
    );
    const dataSource = yield* MetaProjectService.MetaProjectDataSource.pipe(
      Effect.provide(
        wiringLayer({
          projects,
          issues,
          listPullRequests: () =>
            Effect.succeed({
              viewers: {},
              providers: [],
              entries: [],
              errors: [],
              truncated: false,
              nextCursors: {},
            }),
        }),
      ),
    );
    const snapshot = yield* dataSource.getLocalSnapshot!({
      includeForgeItems: true,
      requestedMembers: projects.map((row) => ({
        environmentId: envLocal,
        projectId: row.projectId,
      })),
    });
    expect(calls.toSorted()).toEqual(["ENG", "acme/shared"]);
    expect(viewerCalls.toSorted()).toEqual(["github.com", "linear.app"]);
    expect(snapshot.issues?.map((item) => [item.key, item.isAssignedToViewer]).toSorted()).toEqual([
      ["1", true],
      ["ENG-1", true],
      ["ENG-2", false],
    ]);
  }),
);
