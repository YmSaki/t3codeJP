import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { MetaProjectId } from "@t3tools/contracts/metaProject";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProjectionStoreV2 from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as MetaProjectService from "./MetaProjectService.ts";
import { runMigrations } from "../persistence/Migrations.ts";

import * as MetaProjectStore from "./MetaProjectStore.ts";

const envLocal = EnvironmentId.make("env-local");
const envRemote = EnvironmentId.make("env-remote");
const projWeb = ProjectId.make("proj-web");
const projApi = ProjectId.make("proj-api");
const projSolo = ProjectId.make("proj-solo");
const thPm = ThreadId.make("th-pm");
const thApi = ThreadId.make("th-api");
const mpCore = MetaProjectId.make("mp-core");

const testLayer = (
  localSnapshotCalls: Array<MetaProjectService.MetaProjectLocalSnapshotOptions | undefined>,
) =>
  MetaProjectService.layerWithDataSource({
    getLocalSnapshot: (options) => {
      localSnapshotCalls.push(options);
      return Effect.succeed({
        environment: {
          environmentId: envLocal,
          label: "Local Laptop",
          isLocal: true,
          online: true,
        },
        physicalProjects: [
          {
            environmentId: envLocal,
            projectId: projWeb,
            title: "Web App",
            workspaceRoot: "/work/web",
          },
          {
            environmentId: envLocal,
            projectId: projSolo,
            title: "Solo Script",
            workspaceRoot: "/work/solo",
          },
        ],
        threads: [
          {
            environmentId: envLocal,
            projectId: projWeb,
            threadId: thPm,
            title: "Product PM Thread",
            updatedAt: "2026-03-01T10:00:00.000Z",
            isActive: true,
          },
        ],
        pullRequests: [
          {
            environmentId: envLocal,
            projectId: projWeb,
            host: "github.com",
            repository: "acme/platform",
            number: 101,
            title: "Feat: Shared Rollup",
            url: "https://github.com/acme/platform/pull/101",
            state: "open",
            checksState: "passing",
            updatedAt: "2026-03-01T10:00:00.000Z",
          },
        ],
        issues: [
          {
            environmentId: envLocal,
            projectId: projWeb,
            tracker: "github",
            host: "github.com",
            scope: "acme/platform",
            key: "12",
            displayKey: "#12",
            title: "Track cross-repo rollout",
            url: "https://github.com/acme/platform/issues/12",
            stateCategory: "open",
            isAssignedToViewer: true,
            updatedAt: "2026-03-01T09:00:00.000Z",
          },
        ],
      });
    },
    fetchRemoteEnvironmentSnapshot: (environmentId) =>
      environmentId === envRemote
        ? Effect.succeed({
            environment: {
              environmentId: envRemote,
              label: "Remote Build Server",
              isLocal: false,
              online: true,
            },
            physicalProjects: [
              {
                environmentId: envRemote,
                projectId: projApi,
                title: "API Service",
                workspaceRoot: "/srv/api",
              },
            ],
            threads: [
              {
                environmentId: envRemote,
                projectId: projApi,
                threadId: thApi,
                title: "API Worker Thread",
                updatedAt: "2026-03-01T11:00:00.000Z",
                isActive: true,
              },
            ],
            pullRequests: [
              {
                environmentId: envRemote,
                projectId: projApi,
                host: "github.com",
                repository: "acme/platform",
                number: 101,
                title: "Feat: Shared Rollup (Updated)",
                url: "https://github.com/acme/platform/pull/101",
                state: "open",
                checksState: "failing",
                updatedAt: "2026-03-01T12:00:00.000Z",
              },
            ],
            issues: [],
          })
        : Effect.succeed(null),
  }).pipe(
    Layer.provideMerge(MetaProjectStore.layer),
    Layer.provideMerge(
      NodeSqliteClient.layer({ filename: ":memory:" }).pipe(
        Layer.tap((context) =>
          runMigrations({ toMigrationInclusive: 114 }).pipe(Effect.provideContext(context)),
        ),
      ),
    ),
  );

it.effect(
  "orchestrates MetaProject mutations, hierarchy tree, shared context, rollup, and cleanup",
  () => {
    const localSnapshotCalls: Array<
      MetaProjectService.MetaProjectLocalSnapshotOptions | undefined
    > = [];
    return Effect.gen(function* () {
      const service = yield* MetaProjectService.MetaProjectService;

      const created = yield* service.create({
        id: mpCore,
        title: "Acme Core",
        description: "Distributed platform",
        appearance: { icon: "cpu", color: "info" },
        instructionsMd: "Keep functional core free of I/O.",
        members: [
          {
            environmentId: envLocal,
            projectId: projWeb,
            role: "frontend",
            sortOrder: 0,
          },
        ],
        threadLinks: [
          {
            environmentId: envLocal,
            threadId: thPm,
            role: "pm",
            projectId: projWeb,
          },
        ],
      });
      expect(created.metaProject.id).toBe("mp-core");
      expect(created.metaProject.appearance).toEqual({ icon: "cpu", color: "info" });

      const recolored = yield* service.mutate({
        type: "metaProject.update",
        metaProjectId: mpCore,
        appearance: { icon: "globe", color: "success" },
      });
      expect("metaProject" in recolored && recolored.metaProject.appearance).toEqual({
        icon: "globe",
        color: "success",
      });

      yield* service.mutate({
        type: "metaProject.addMember",
        metaProjectId: mpCore,
        member: {
          environmentId: envRemote,
          projectId: projApi,
          role: "backend",
          sortOrder: 1,
        },
      });

      const tree = yield* service.getTree();
      expect(tree.metaProjects).toHaveLength(1);
      expect(tree.metaProjects[0]?.appearance).toEqual({ icon: "globe", color: "success" });
      expect(tree.metaProjects[0]?.pmThreads.map((t) => t.threadId)).toEqual(["th-pm"]);
      expect(tree.metaProjects[0]?.repositories.map((r) => r.projectId)).toEqual([
        "proj-web",
        "proj-api",
      ]);
      expect(tree.metaProjects[0]?.repositories[1]?.environmentBadge.label).toBe(
        "Remote Build Server",
      );
      expect(tree.uncategorizedRepositories.map((r) => r.projectId)).toEqual(["proj-solo"]);

      const sharedContext = yield* service.getSharedContext({
        environmentId: envLocal,
        projectId: projWeb,
      });
      expect(sharedContext).not.toBeNull();
      expect(sharedContext?.metaProjectId).toBe("mp-core");
      expect(sharedContext?.text).toContain("Keep functional core free of I/O.");
      expect(sharedContext?.text).toContain("**[frontend] Web App** [current]");
      expect(sharedContext?.text).toContain("**[backend] API Service**");
      // The tree and shared context read SQLite only; forge listings are the rollup's alone. The
      // shared context names repositories, so it reads no threads either.
      expect(localSnapshotCalls.splice(0)).toEqual([
        { includeForgeItems: false },
        { includeForgeItems: false, includeThreads: false },
      ]);

      const localContext = yield* service.getSharedContext({
        environmentId: envLocal,
        projectId: projWeb,
        includeLinkedEnvironments: false,
      });
      expect(localContext?.text).toContain("**[frontend] Web App** [current]");
      expect(localContext?.text).toContain("**[backend] proj-api**");

      const rollup = yield* service.getRollup({ metaProjectId: mpCore });
      expect(localSnapshotCalls.splice(0)).toEqual([
        { includeForgeItems: false, includeThreads: false },
        {
          includeForgeItems: true,
          requestedMembers: [
            { environmentId: envLocal, projectId: projWeb },
            { environmentId: envRemote, projectId: projApi },
          ],
          requestedThreads: [{ environmentId: envLocal, threadId: thPm }],
        },
      ]);
      expect(rollup.pullRequests).toHaveLength(1);
      expect(rollup.pullRequests[0]?.title).toBe("Feat: Shared Rollup (Updated)");
      expect(rollup.pullRequests[0]?.sources).toHaveLength(2);
      expect(rollup.counts.pullRequests.failingChecks).toBe(1);
      expect(rollup.counts.issues.assignedToViewer).toBe(1);
      expect(rollup.activeThreads.map((t) => t.threadId)).toEqual(["th-pm", "th-api"]);

      const cleanedAfterEnvDelete = yield* service.cleanupDeletedEnvironment(envRemote);
      expect(cleanedAfterEnvDelete).toHaveLength(1);
      expect(cleanedAfterEnvDelete[0]?.members.map((m) => m.projectId)).toEqual(["proj-web"]);
    }).pipe(Effect.provide(testLayer(localSnapshotCalls)));
  },
);

it.effect("resolves local member-project threads from the projections", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const at = "2026-03-01T10:00:00.000Z";
    for (const [projectId, title] of [
      [projWeb, "Web App"],
      [projSolo, "Solo"],
    ] as const) {
      yield* sql`
        INSERT INTO projection_projects (
          project_id, title, workspace_root, scripts_json, created_at, updated_at
        ) VALUES (${projectId}, ${title}, '/work', '[]', ${at}, ${at})
      `;
    }
    // The PM lives outside every member project and its link stores no projectId.
    for (const [threadId, projectId, title, settledOverride] of [
      [thPm, projSolo, "Product PM Thread", null],
      [ThreadId.make("th-web"), projWeb, "Web Thread", null],
      [ThreadId.make("th-done"), projWeb, "Done Thread", "settled"],
    ] as const) {
      const payload = JSON.stringify({
        createdBy: "user",
        creationSource: "web",
        id: threadId,
        projectId,
        title,
        providerInstanceId: "codex",
        modelSelection: { instanceId: "codex", model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        pullRequests: [],
        activeProviderThreadId: null,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        createdAt: at,
        updatedAt: at,
        archivedAt: null,
        settledOverride,
        settledAt: settledOverride === null ? null : at,
        snoozedUntil: null,
        snoozedAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      });
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          created_at, updated_at, payload_json, provider_instance_id
        ) VALUES (
          ${threadId}, ${projectId}, ${title}, 'codex', 'full-access', 'default',
          ${at}, ${at}, ${payload}, 'codex'
        )
      `;
    }

    const service = yield* MetaProjectService.MetaProjectService;
    yield* service.create({
      id: mpCore,
      title: "Acme Core",
      members: [{ environmentId: envLocal, projectId: projWeb, role: "frontend", sortOrder: 0 }],
      threadLinks: [{ environmentId: envLocal, threadId: thPm, role: "pm" }],
    });

    const [metaProject] = (yield* service.getTree()).metaProjects;
    expect(metaProject?.pmThreads.map((t) => [t.threadId, t.missing, t.isActive])).toEqual([
      ["th-pm", false, false],
    ]);
    expect(metaProject?.repositories[0]?.threads.map((t) => t.threadId).toSorted()).toEqual([
      "th-done",
      "th-web",
    ]);
    const { counts } = yield* service.getRollup({ metaProjectId: mpCore });
    expect(counts.threads).toMatchObject({ total: 3, pm: 1, standard: 1, settled: 1 });
  }).pipe(
    Effect.provide(
      MetaProjectService.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(MetaProjectStore.layer, ProjectStore.layer, ProjectionStoreV2.layer),
        ),
        Layer.provideMerge(SqlitePersistence.layerMemory),
        Layer.provide(NodeCrypto.layer),
      ),
    ),
  ),
);
