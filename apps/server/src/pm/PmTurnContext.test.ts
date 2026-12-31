import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { MetaProjectId } from "@t3tools/contracts/metaProject";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as MetaProjectService from "../metaProject/MetaProjectService.ts";
import * as MetaProjectStore from "../metaProject/MetaProjectStore.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as PmStore from "./PmStore.ts";
import * as PmTurnContext from "./PmTurnContext.ts";

const envLocal = EnvironmentId.make("env-local");
const memberProject = ProjectId.make("proj-member");
const soloProject = ProjectId.make("proj-solo");
const handbookProject = ProjectId.make("proj-handbook");
const metaProjectId = MetaProjectId.make("mp-core");

const makeLayer = () =>
  PmTurnContext.layer.pipe(
    Layer.provideMerge(PmStore.layer),
    Layer.provideMerge(
      MetaProjectService.layerWithDataSource({
        getLocalSnapshot: () =>
          Effect.succeed({
            environment: { environmentId: envLocal, label: "Laptop", isLocal: true, online: true },
            physicalProjects: [
              {
                environmentId: envLocal,
                projectId: memberProject,
                title: "Member App",
                workspaceRoot: "/home/user/member",
              },
            ],
            threads: [],
          }),
      }),
    ),
    Layer.provideMerge(MetaProjectStore.layer),
    Layer.provide(
      Layer.succeed(ServerEnvironment.ServerEnvironment, {
        getEnvironmentId: Effect.succeed(envLocal),
      } as unknown as ServerEnvironment.ServerEnvironment["Service"]),
    ),
    Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
  );

it.effect.each(["codex", "claudeAgent", "antigravity"])(
  "injects only the current PM or member context on %s",
  (driver) =>
    Effect.gen(function* () {
      yield* runMigrations({ toMigrationInclusive: 114 });
      const context = yield* PmTurnContext.PmTurnContext;
      const metaProjects = yield* MetaProjectService.MetaProjectService;
      const store = yield* PmStore.PmStore;
      yield* metaProjects.create({
        id: metaProjectId,
        title: "Acme Core",
        instructionsMd: "Run vp run check:changed before handing back.",
        members: [{ environmentId: envLocal, projectId: memberProject, role: "frontend" }],
        threadLinks: [],
      });

      const forTurn = (threadId: string, projectId: ProjectId) =>
        context.forTurn({
          threadId: ThreadId.make(threadId),
          projectId,
          providerDriver: ProviderDriverKind.make(driver),
        });

      expect(yield* forTurn("thread-solo", soloProject)).toEqual([]);

      const member = yield* forTurn("thread-member", memberProject);
      expect(member.map((entry) => entry.key)).toEqual(["t3_meta_project_context"]);
      expect(member[0]?.text).toContain("Run vp run check:changed before handing back.");

      yield* store.upsertConfig({
        threadId: ThreadId.make("thread-pm"),
        role: "pm",
        metaProjectId,
      });
      const pm = yield* forTurn("thread-pm", memberProject);
      expect(pm.map((entry) => entry.key)).toEqual(["t3_pm_context", "t3_meta_project_handbook"]);
      expect(pm[0]?.text).toContain("# PM Role Guidelines");
      expect(pm[0]?.text).not.toContain("Run vp run check:changed before handing back.");
      expect(pm[1]?.text).toBe("Run vp run check:changed before handing back.");

      yield* store.upsertConfig({ threadId: ThreadId.make("thread-worker"), role: "worker" });
      expect(yield* forTurn("thread-worker", memberProject)).toEqual([]);

      yield* metaProjects.update({ metaProjectId, instructionsMd: "" });
      expect((yield* forTurn("thread-member", memberProject))[0]?.text).toContain("Acme Core");
      expect((yield* forTurn("thread-pm", memberProject)).map((entry) => entry.key)).toEqual([
        "t3_pm_context",
      ]);
    }).pipe(Effect.provide(makeLayer())),
);

it.effect("rejects the turn when the PM state cannot be read", () =>
  Effect.gen(function* () {
    const context = yield* PmTurnContext.PmTurnContext;
    // No PM migrations: the config read fails.
    const error = yield* Effect.flip(
      context.forTurn({
        threadId: ThreadId.make("thread-any"),
        projectId: memberProject,
        providerDriver: ProviderDriverKind.make("antigravity"),
      }),
    );
    expect(error._tag).toBe("PmTurnContextReadError");
  }).pipe(Effect.provide(makeLayer())),
);

it.effect("rejects context-bearing turns on providers that cannot receive app context", () =>
  Effect.gen(function* () {
    yield* runMigrations({ toMigrationInclusive: 114 });
    const context = yield* PmTurnContext.PmTurnContext;
    const metaProjects = yield* MetaProjectService.MetaProjectService;
    const store = yield* PmStore.PmStore;
    yield* metaProjects.create({
      id: metaProjectId,
      title: "Acme Core",
      instructionsMd: "",
      members: [{ environmentId: envLocal, projectId: memberProject, role: "frontend" }],
      threadLinks: [],
    });
    yield* metaProjects.create({
      id: MetaProjectId.make("mp-handbook"),
      title: "Acme Docs",
      instructionsMd: "Never push to main.",
      members: [{ environmentId: envLocal, projectId: handbookProject, role: "docs" }],
      threadLinks: [],
    });
    yield* store.upsertConfig({ threadId: ThreadId.make("thread-pm"), role: "pm" });
    yield* store.upsertConfig({ threadId: ThreadId.make("thread-worker"), role: "worker" });

    const forTurn = (threadId: string, projectId: ProjectId) =>
      context.forTurn({
        threadId: ThreadId.make(threadId),
        projectId,
        providerDriver: ProviderDriverKind.make("opencode"),
      });

    for (const [threadId, projectId] of [
      ["thread-pm", soloProject],
      ["thread-handbook", handbookProject],
    ] as const) {
      const error = yield* Effect.flip(forTurn(threadId, projectId));
      expect(error._tag).toBe("PmTurnContextUnsupportedProviderError");
    }
    // Without a handbook the member context is only a repository list.
    expect(yield* forTurn("thread-member", memberProject)).toEqual([]);
    expect(yield* forTurn("thread-solo", soloProject)).toEqual([]);
    expect(yield* forTurn("thread-worker", memberProject)).toEqual([]);
  }).pipe(Effect.provide(makeLayer())),
);
