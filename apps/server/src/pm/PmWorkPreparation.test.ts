import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  ProjectId,
  ThreadId,
  MessageId,
  RunId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import { makeRun, runEvent } from "../../testkit/PersistenceFixtures.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { withWorkspaceLease } from "../workspace/workspaceLease.ts";
import * as PmService from "./PmService.ts";
import * as PmStore from "./PmStore.ts";
import * as Preparation from "./PmWorkPreparation.ts";

const fixture = PmStore.layer.pipe(
  Layer.provideMerge(
    McpToolkitSupport.makeMcpTestBaseLayer({
      name: "pm-work-preparation",
      prefix: "pm-checkout-",
      adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([
        McpToolkitSupport.makeScriptedProviderAdapter({
          instanceId: ProviderInstanceId.make("codex"),
          driver: ProviderDriverKind.make("codex"),
          model: "example",
          cwd: process.cwd(),
          capabilities: CodexProviderCapabilities,
          turns: [],
        }),
      ]),
    }),
  ),
);

it.live(
  "creates a reserved empty parent at a pinned local commit once and freezes uncertain checkouts",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sql = yield* SqlClient.SqlClient;
      const engine = yield* Orchestrator.OrchestratorV2;
      const git = yield* GitVcsDriver.GitVcsDriver;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const run = (cwd: string, ...args: string[]) =>
        git
          .execute({
            operation: "PmReservation.test",
            cwd,
            args: [
              "-c",
              "core.hooksPath=/dev/null",
              "-c",
              "commit.gpgSign=false",
              "-c",
              "user.name=Fixture",
              "-c",
              "user.email=test@example.invalid",
              ...args,
            ],
          })
          .pipe(Effect.map((r) => r.stdout.trim()));
      yield* run(root, "init", "-b", "main");
      yield* run(root, "commit", "--allow-empty", "-m", "base");
      const baseCommit = yield* run(root, "rev-parse", "HEAD");
      yield* run(root, "commit", "--allow-empty", "-m", "later");
      const latest = yield* run(root, "rev-parse", "HEAD");
      const environmentId = EnvironmentId.make("local");
      const projectId = ProjectId.make("project");
      const pmThreadId = ThreadId.make("pm");
      const testScope = yield* Effect.scope;
      const removable = yield* Deferred.make<boolean>();
      const preparation = yield* Preparation.make.pipe(
        Effect.provideService(GitVcsDriver.GitVcsDriver, {
          ...git,
          execute: (args) =>
            Effect.gen(function* () {
              expect((yield* GitVcsDriver.RepositoryHooks)._tag).toBe("none");
              expect(args.env?.GIT_NO_LAZY_FETCH).toBe("1");
              expect(args.env?.GIT_ALLOW_PROTOCOL).toBe("");
              expect(args.args).not.toContain("fetch");
              const result = yield* git.execute(args);
              if (args.args.includes("worktree") && args.args.includes("add")) {
                const checkout = args.args.at(-2)!;
                const id = ThreadId.make(path.basename(checkout).slice("t3-wp-".length));
                // A removal waiting on the checkout must observe the persisted parent.
                yield* withWorkspaceLease(
                  checkout,
                  engine
                    .getThreadShell(id)
                    .pipe(Effect.flatMap((shell) => Deferred.succeed(removable, shell !== null))),
                ).pipe(Effect.forkIn(testScope));
              }
              return result;
            }),
        }),
      );
      const pm = yield* PmService.make({ localEnvironmentId: environmentId, preparation });
      yield* sql`INSERT INTO projection_projects (project_id,title,workspace_root,scripts_json,created_at,updated_at)
      VALUES (${projectId},'Fixture',${root},'[]','2027-01-01T00:00:00Z','2027-01-01T00:00:00Z')`;
      const create = {
        type: "thread.create" as const,
        threadId: pmThreadId,
        commandId: CommandId.make("pm-create"),
        projectId,
        title: "PM",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "example" },
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        branch: null,
        worktreePath: null,
        createdBy: "user" as const,
        creationSource: "web" as const,
      };
      yield* engine.dispatch(create);
      yield* pm.setThreadRole({ threadId: pmThreadId, role: "pm" });
      const plan = yield* pm.saveWorkPlan({
        pmThreadId,
        commandId: CommandId.make("plan"),
        title: "Plan",
        planId: null,
        expectedRevision: 0,
        packages: ["A", "B", "C", "D", "E", "F", "G"].map((key) => ({
          key,
          wpId: null,
          path: [],
          title: key,
          requirement: "Read",
          specification: "List",
          issues: [],
          stage: "unstarted",
          withdrawn: false,
          waiting: null,
          dependencies: [],
        })),
      });
      const reserve = Effect.fn("test.reserve")(function* (index: number) {
        const row = plan.packages[index]!;
        const scope = {
          environmentId,
          pmThreadId,
          planId: plan.planId,
          wpId: row.wpId,
          revision: 1,
        };
        const reservation = yield* pm.changeReservation({
          ...scope,
          commandId: CommandId.make("reserve-" + index),
          expectedVersion: 0,
          action: "reserve",
        });
        return {
          target: reservation.target!,
          input: {
            ...scope,
            expectedVersion: 1,
            projectId,
            baseCommit,
            commandId: CommandId.make("prepare-" + index),
          },
        };
      });
      const unused = yield* reserve(6);
      const opaque = sql`
        INSERT INTO orchestration_events
          (event_id,aggregate_kind,stream_id,stream_version,event_type,occurred_at,actor_kind,
            payload_json,metadata_json,application_event_version)
        VALUES ('opaque','thread',${unused.target.parentThreadId},0,'thread.metadata-updated',
          '2027-01-01T00:00:00Z','server','{','{}',2)`;
      yield* Effect.flip(opaque);
      yield* pm.changeReservation({
        ...unused.input,
        commandId: CommandId.make("release-unused"),
        action: "release",
      });
      yield* opaque;
      const { target, input } = yield* reserve(0);
      yield* Effect.flip(
        engine.dispatch({
          ...create,
          threadId: target.parentThreadId,
          commandId: CommandId.make("ordinary"),
        }),
      );
      yield* Effect.flip(
        engine.dispatch({
          ...create,
          threadId: ThreadId.make("other"),
          branch: target.branch,
          commandId: CommandId.make("occupied"),
        }),
      );
      for (const change of [
        { projectId: ProjectId.make("other") },
        { environmentId: EnvironmentId.make("peer") },
        { revision: 2 },
        { expectedVersion: 3 },
      ]) {
        yield* Effect.flip(pm.prepareReservation({ ...input, ...change }));
      }
      yield* pm.setKillSwitch({ scope: "thread", threadId: pmThreadId, active: true });
      yield* Effect.flip(pm.prepareReservation(input));
      yield* pm.setKillSwitch({ scope: "thread", threadId: pmThreadId, active: false });
      const results = yield* Effect.all(
        [pm.prepareReservation(input), pm.prepareReservation(input)],
        { concurrency: "unbounded" },
      );
      const ready = yield* pm.prepareReservation(input);
      expect(results).toContainEqual(ready);
      expect(yield* Deferred.await(removable)).toBe(true);
      const cwd = ready.target!.preparation!.worktreePath!;
      expect(cwd).not.toBe(root);
      expect(yield* run(cwd, "rev-parse", "HEAD")).toBe(baseCommit);
      expect(yield* run(cwd, "branch", "--show-current")).toBe(target.branch);
      expect(yield* run(root, "rev-parse", "HEAD")).toBe(latest);
      const parent = yield* engine.getThreadRecords(target.parentThreadId, ["messages", "runs"]);
      expect(parent.thread).toMatchObject({
        projectId,
        worktreePath: cwd,
        branch: target.branch,
        modelSelection: create.modelSelection,
      });
      expect(parent.messages).toHaveLength(0);
      expect(parent.runs).toHaveLength(0);
      const side = ThreadId.make("side");
      yield* engine.dispatch({
        type: "thread.fork",
        commandId: CommandId.make("side-chat"),
        sourceThreadId: target.parentThreadId,
        targetThreadId: side,
        sideChat: true,
        sourcePoint: { type: "latest_stable" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* engine.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("rename-side"),
        threadId: side,
        title: "Notes",
      });
      expect((yield* engine.getThreadRecords(side, [])).thread.worktreePath).toBe(cwd);
      yield* Effect.flip(
        engine.dispatch({
          ...create,
          threadId: ThreadId.make("intruder"),
          commandId: CommandId.make("takeover"),
          worktreePath: cwd,
          branch: target.branch,
        }),
      );
      const sink = yield* EventSink.EventSinkV2;
      const runId = RunId.make("inherited");
      const sourceThreadId = target.parentThreadId;
      const completed = makeRun(sourceThreadId, runId, yield* DateTime.now, {
        modelSelection: create.modelSelection,
        providerInstanceId: create.modelSelection.instanceId,
      });
      yield* sink.write({ events: [runEvent("inherited", "run.created", completed)] });
      const fork = (id: string, sourceRunId = runId) =>
        engine.dispatch({
          type: "thread.fork",
          commandId: CommandId.make("fork-" + id),
          sourceThreadId,
          targetThreadId: ThreadId.make(id),
          sourcePoint: { type: "run", runId: sourceRunId },
          createdBy: "user",
          creationSource: "web",
        });
      yield* fork("live");
      const parentThreadId = sourceThreadId;
      yield* engine.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("start-live"),
        threadId: parentThreadId,
        messageId: MessageId.make("initial"),
        text: "Share",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const parentRun = (yield* engine.getThreadRecords(parentThreadId, ["runs"])).runs.at(-1)!;
      yield* engine.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("delegate"),
        parentThreadId,
        parentRunId: parentRun.id,
        parentNodeId: parentRun.rootNodeId!,
        task: "Share",
        modelSelection: create.modelSelection,
        runtimeMode: create.runtimeMode,
        interactionMode: create.interactionMode,
        createdBy: "agent",
        creationSource: "mcp",
      });
      const childId = (yield* engine.getThreadRecords(parentThreadId, ["subagents"])).subagents[0]!
        .childThreadId!;
      expect((yield* engine.getThreadRecords(childId, [])).thread.worktreePath).toBe(cwd);
      yield* engine.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("delete"),
        threadId: sourceThreadId,
      });
      const hidden = yield* Effect.flip(fork("unshown", parentRun.id));
      expect(String("cause" in hidden && hidden.cause)).toContain("was deleted");
      yield* fork("inherited");
      expect(
        (yield* engine.getThreadRecords(ThreadId.make("inherited"), [])).thread.worktreePath,
      ).toBe(cwd);
      const missing = yield* reserve(3);
      yield* Effect.flip(pm.prepareReservation({ ...missing.input, baseCommit: "0".repeat(40) }));
      expect(yield* fs.exists(preparation.destination(missing.target.branch))).toBe(false);
      const store = yield* PmStore.PmStore;
      for (const index of [4, 5]) {
        const late = yield* reserve(index);
        const claim = yield* store.claimPreparation(
          late.input,
          "hash",
          CommandId.make("late-" + index),
          preparation.destination,
        );
        if (claim.replay) throw new Error("unexpected replay");
        if (index === 4)
          yield* sql`INSERT INTO pm_worklog_links VALUES('unknown-run',1,${pmThreadId},${plan.planId},${late.input.wpId})`;
        else
          yield* sql`UPDATE projection_projects SET tracked_folders_json='["folder"]' WHERE project_id=${projectId}`;
        yield* Effect.flip(
          engine.dispatch({
            ...create,
            commandId: claim.launchId,
            threadId: late.target.parentThreadId,
            branch: late.target.branch,
            worktreePath: claim.worktreePath,
          }),
        );
        expect(yield* engine.getThreadShell(late.target.parentThreadId)).toBeNull();
        if (index === 5)
          yield* sql`UPDATE projection_projects SET tracked_folders_json='[]' WHERE project_id=${projectId}`;
      }
      yield* Effect.flip(pm.prepareReservation({ ...input, baseCommit: latest }));
      yield* Effect.flip(
        pm.prepareReservation({ ...input, commandId: CommandId.make("duplicate") }),
      );
      for (const index of [1, 2]) {
        const other = yield* reserve(index);
        const location = preparation.destination(other.target.branch);
        if (index === 1) yield* fs.makeDirectory(location);
        else yield* run(root, "branch", other.target.branch, latest);
        yield* Effect.flip(pm.prepareReservation(other.input));
        const retry = yield* pm.prepareReservation(other.input);
        expect(retry.target?.preparation).toEqual({ baseCommit, worktreePath: null });
        expect(yield* fs.exists(path.join(location, ".git"))).toBe(false);
        expect(yield* engine.getThreadShell(other.target.parentThreadId)).toBeNull();
        yield* Effect.flip(
          pm.changeReservation({
            ...other.input,
            commandId: CommandId.make("release-" + index),
            action: "release",
          }),
        );
      }
      expect(
        (yield* run(root, "worktree", "list", "--porcelain")).match(/^worktree /gm),
      ).toHaveLength(2);
    }).pipe(Effect.provide(fixture), Effect.scoped),
);
