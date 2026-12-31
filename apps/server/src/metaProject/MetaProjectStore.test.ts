import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { MetaProjectId } from "@t3tools/contracts/metaProject";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../persistence/Migrations.ts";

import * as MetaProjectStore from "./MetaProjectStore.ts";

const testLayer = MetaProjectStore.layer.pipe(
  Layer.provideMerge(
    NodeSqliteClient.layer({ filename: ":memory:" }).pipe(
      Layer.tap((context) =>
        runMigrations({ toMigrationInclusive: 114 }).pipe(Effect.provideContext(context)),
      ),
    ),
  ),
);

const mpId = (id: string) => MetaProjectId.make(id);
const envId = (id: string) => EnvironmentId.make(id);
const projId = (id: string) => ProjectId.make(id);
const thId = (id: string) => ThreadId.make(id);

it.effect("performs MetaProject CRUD, member management, and thread linking in SQLite", () =>
  Effect.gen(function* () {
    const store = yield* MetaProjectStore.MetaProjectStore;

    const created = yield* store.create({
      id: mpId("mp-alpha"),
      title: "Alpha System",
      description: "Core services",
      appearance: { icon: "cpu", color: "info" },
      instructionsMd: "# Rules\nKeep core pure.",
      members: [
        {
          environmentId: envId("env-local"),
          projectId: projId("proj-web"),
          role: "frontend",
          label: "Web Frontend",
          sortOrder: 0,
        },
      ],
      threadLinks: [
        {
          environmentId: envId("env-local"),
          threadId: thId("th-pm-1"),
          role: "pm",
          projectId: projId("proj-web"),
          title: "PM Coordinator",
        },
      ],
    });

    expect(created.id).toBe("mp-alpha");
    expect(created.title).toBe("Alpha System");
    expect(created.appearance).toEqual({ icon: "cpu", color: "info" });
    expect(created.members).toHaveLength(1);
    expect(created.threadLinks).toHaveLength(1);

    const withSecondMember = yield* store.addMember({
      metaProjectId: mpId("mp-alpha"),
      member: {
        environmentId: envId("env-remote"),
        projectId: projId("proj-api"),
        role: "backend",
        sortOrder: 1,
      },
    });
    expect(withSecondMember.members.map((m) => m.projectId)).toEqual(["proj-web", "proj-api"]);

    const duplicateExit = yield* Effect.exit(
      store.addMember({
        metaProjectId: mpId("mp-alpha"),
        member: {
          environmentId: envId("env-remote"),
          projectId: projId("proj-api"),
          role: "infra",
        },
      }),
    );
    expect(duplicateExit._tag).toBe("Failure");

    const updatedMember = yield* store.updateMember({
      metaProjectId: mpId("mp-alpha"),
      member: {
        environmentId: envId("env-remote"),
        projectId: projId("proj-api"),
        role: "infra",
        label: "API & Infra",
        sortOrder: 1,
      },
    });
    expect(updatedMember.members[1]?.role).toBe("infra");
    expect(updatedMember.members[1]?.label).toBe("API & Infra");

    const withCrossThread = yield* store.linkThread({
      metaProjectId: mpId("mp-alpha"),
      threadLink: {
        environmentId: envId("env-remote"),
        threadId: thId("th-cross-1"),
        role: "cross_cutting",
        title: "Schema Sync",
      },
    });
    expect(withCrossThread.threadLinks).toHaveLength(2);

    const matchingByMember = yield* store.findByMemberProject({
      environmentId: envId("env-remote"),
      projectId: projId("proj-api"),
    });
    expect(matchingByMember.map((m) => m.id)).toEqual(["mp-alpha"]);

    const afterRemoveMember = yield* store.removeMember({
      metaProjectId: mpId("mp-alpha"),
      environmentId: envId("env-local"),
      projectId: projId("proj-web"),
    });
    expect(afterRemoveMember.removed).toBe(true);
    expect(afterRemoveMember.metaProject.members).toHaveLength(1);

    const afterUnlink = yield* store.unlinkThread({
      metaProjectId: mpId("mp-alpha"),
      environmentId: envId("env-local"),
      threadId: thId("th-pm-1"),
    });
    expect(afterUnlink.unlinked).toBe(true);
    expect(afterUnlink.metaProject.threadLinks).toHaveLength(1);

    const updatedMeta = yield* store.update({
      metaProjectId: mpId("mp-alpha"),
      title: "Alpha System V2",
      pinned: true,
      archived: true,
    });
    expect(updatedMeta.title).toBe("Alpha System V2");
    expect(updatedMeta.pinnedAt).not.toBeNull();
    expect(updatedMeta.archivedAt).not.toBeNull();
    expect(updatedMeta.appearance).toEqual({ icon: "cpu", color: "info" });

    const recolored = yield* store.update({
      metaProjectId: mpId("mp-alpha"),
      appearance: { icon: "globe", color: "success" },
    });
    expect(recolored.appearance).toEqual({ icon: "globe", color: "success" });
    expect(recolored.title).toBe("Alpha System V2");

    const cleared = yield* store.update({ metaProjectId: mpId("mp-alpha"), appearance: null });
    expect(cleared.appearance).toBeNull();

    expect(yield* store.list({ includeArchived: false })).toHaveLength(0);
    expect(yield* store.list({ includeArchived: true })).toHaveLength(1);

    const deleted = yield* store.delete(mpId("mp-alpha"));
    expect(deleted).toBe(true);
    expect(Option.isNone(yield* store.get(mpId("mp-alpha")))).toBe(true);
    expect(Option.isSome(yield* store.get(mpId("mp-alpha"), { includeDeleted: true }))).toBe(true);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("rejects a stored appearance it cannot decode instead of dropping it", () =>
  Effect.gen(function* () {
    const store = yield* MetaProjectStore.MetaProjectStore;
    const sql = yield* SqlClient.SqlClient;
    yield* store.create({ id: mpId("mp-beta"), title: "Beta" });

    for (const stored of ['{"icon":"rocket","color":"info"}', "not json"]) {
      yield* sql`UPDATE meta_projects SET appearance_json = ${stored} WHERE id = 'mp-beta'`;
      expect((yield* Effect.flip(store.get(mpId("mp-beta")))).reason).toBe("storage_failed");
      expect((yield* Effect.flip(store.list())).reason).toBe("storage_failed");
      const update = store.update({ metaProjectId: mpId("mp-beta"), title: "Beta V2" });
      expect((yield* Effect.flip(update)).reason).toBe("storage_failed");
    }
    expect(yield* sql`SELECT title, appearance_json FROM meta_projects`).toEqual([
      { title: "Beta", appearance_json: "not json" },
    ]);
    yield* store.create({ id: mpId("mp-healthy"), title: "Healthy" });
    yield* sql`UPDATE meta_projects SET archived_at = '2026-11-29T00:00:00Z' WHERE id = 'mp-beta'`;
    expect((yield* store.list()).map((row) => row.id)).toEqual(["mp-healthy"]);
    expect((yield* Effect.flip(store.list({ includeArchived: true }))).reason).toBe(
      "storage_failed",
    );
    yield* sql`UPDATE meta_projects SET archived_at = NULL, deleted_at = '2026-11-29T00:00:00Z' WHERE id = 'mp-beta'`;
    expect((yield* store.list()).map((row) => row.id)).toEqual(["mp-healthy"]);
    expect((yield* Effect.flip(store.list({ includeDeleted: true }))).reason).toBe(
      "storage_failed",
    );
  }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "preserves an interleaved appearance write during a name-only update and allows clearing",
  () =>
    Effect.gen(function* () {
      const store = yield* MetaProjectStore.MetaProjectStore;
      const sql = yield* SqlClient.SqlClient;
      const id = mpId("mp-concurrent");
      yield* store.create({ id, title: "Before", appearance: { icon: "cpu", color: "info" } });
      // A second writer changes appearance after update reads the row, before it writes the title.
      yield* sql`CREATE TRIGGER interleaved_appearance BEFORE UPDATE OF title ON meta_projects
      WHEN NEW.title = 'After'
      BEGIN
        UPDATE meta_projects SET appearance_json = '{"icon":"globe","color":"success"}' WHERE id = OLD.id;
      END`;
      const renamed = yield* store.update({ metaProjectId: id, title: "After" });
      expect(renamed.title).toBe("After");
      expect(renamed.appearance).toEqual({ icon: "globe", color: "success" });
      yield* sql`DROP TRIGGER interleaved_appearance`;
      expect((yield* store.update({ metaProjectId: id, appearance: null })).appearance).toBeNull();
    }).pipe(Effect.provide(testLayer)),
);
