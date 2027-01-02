import {
  AuthOrchestrationReadScope,
  AuthSourceControlWriteScope,
  AuthOrchestrationOperateScope,
  type AuthSessionState,
} from "@t3tools/contracts/auth";
import {
  CommandId,
  EnvironmentId,
  NodeId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { IssueTrackerKind } from "@t3tools/contracts/issue";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type {
  PmBoardDelegatedTask,
  PmBoardWorkerSummary,
  PmWorkerPolicy,
} from "@t3tools/contracts/pm";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { AVAILABLE_CONNECTION_STATE, type PreparedConnection } from "../connection/model.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import type { RpcSession } from "../rpc/session.ts";
import {
  buildPmPolicyUpdateInput,
  buildPmStopAllInput,
  countActivePmWorkers,
  createPmBoardEnvironmentAtoms,
  pmPlanLink,
  pmThreadLinks,
  pmBoardDelegations,
  stoppedDelegatedTaskCount,
} from "./pmBoard.ts";
import { awaitAtomResult, runAtomCommand } from "./runtime.ts";

vi.mock("./session.ts", () => ({
  createEnvironmentSessionAtoms: () => ({ sessionStateAtom: sessionsAtom }),
}));

const grantedSession: AuthSessionState = {
  authenticated: true,
  auth: {
    policy: "remote-reachable",
    bootstrapMethods: [],
    sessionMethods: [],
    sessionCookieName: "test",
  },
  scopes: [AuthOrchestrationOperateScope],
  permissions: [AuthOrchestrationOperateScope],
};

const sessionsAtom = Atom.family((_id: EnvironmentId) =>
  Atom.make<AsyncResult.AsyncResult<AuthSessionState, string>>(AsyncResult.success(grantedSession)),
);

const envId = EnvironmentId.make("env-pm");
const pmThreadId = ThreadId.make("thread-pm");
const projId = ProjectId.make("proj-pm");

it("keeps unscoped plan references as text and preserves every explicit destination", () => {
  const references = [
    "https://github.com/one/app/issues/7",
    "https://github.com/two/app/issues/7",
    "https://github.com/one/app/pull/7",
    "https://gitlab.com/one/app/-/merge_requests/7",
    "https://cursor.com/codebase/acme/widgets/pull/42",
  ];
  expect(references.map(pmPlanLink)).toEqual(references);
  for (const ref of [
    "#7",
    "one/app#7",
    "javascript:alert(1)",
    "https://[",
    "https://github.com@evil.invalid/one/app/pull/7",
    "https://name:token@github.com/one/app/issues/7",
    "https://github.com.evil.invalid/one/app/pull/7",
    "https://github.com/one/app/issues/0",
    "https://github.com/one/app/../other/pull/7",
    "https://github.com/one/app",
  ])
    expect(pmPlanLink(ref)).toBeNull();
});

it("only opens matching links already on the selected thread", () => {
  const issue = {
    projectId: projId,
    host: "github.com",
    tracker: IssueTrackerKind.make("github"),
    scope: "one/app",
    key: "7",
    displayKey: "#7",
    title: "Update",
    source: "manual",
    url: "https://github.com/one/app/issues/7",
    linkedAt: "2026-01-01T00:00:00Z",
  } as const;
  const pr = {
    host: "github.com",
    repository: "one/app",
    number: 7,
    source: "created",
    url: "https://github.com/one/app/pull/7",
    linkedAt: issue.linkedAt,
    snapshot: null,
    stack: null,
  } as const;
  const origin = {
    ...pr,
    host: "origin.cursor.com",
    repository: "acme/widgets",
    number: 42,
    url: "https://cursor.com/codebase/acme/widgets/pull/42",
  };
  const forgejo = { ...pr, host: "codeberg.org", url: "https://codeberg.org/one/app/pulls/7" };
  expect(pmThreadLinks(null)).toEqual([]);
  expect(
    pmThreadLinks({
      issues: [
        issue,
        { ...issue, url: "https://github.com/two/app/issues/7" },
        { ...issue, url: "https://example.org/one/app/issues/7" },
        { ...issue, host: "gitlab.com", url: "https://gitlab.com/one/app/issues/7" },
      ],
      pullRequests: [
        pr,
        origin,
        forgejo,
        { ...forgejo, url: "https://another.invalid/one/app/pulls/7" },
        {
          ...origin,
          host: "github.com",
          number: 43,
          url: "https://cursor.com/codebase/acme/widgets/pull/43",
        },
        { ...pr, url: "https://github.com/two/app/pull/7" },
        { ...pr, url: "https://github.com/one/app/pull/8" },
        { ...pr, host: "gitlab.com", url: "https://gitlab.com/one/app/pull/7" },
        { ...pr, host: "different.invalid", url: "https://other.invalid/one/app/pull/7" },
        { ...pr, source: "stack-dismissed", number: 9, url: "https://github.com/one/app/pull/9" },
      ],
    }),
  ).toEqual([issue.url, pr.url, origin.url, forgejo.url]);
});

const basePolicy: PmWorkerPolicy = {
  maxConcurrentWorkers: 3,
  requireWorktreeIsolation: true,
  allowNestedDelegation: false,
  allowedTargets: [],
  maxDelegatedTurns: 20,
  directEditSuppressedProviders: [],
};

function createTestBoardAtoms() {
  return Effect.gen(function* () {
    let activeKillSwitch = false;
    let boardReads = 0;
    const workers: Array<PmBoardWorkerSummary> = [
      {
        threadId: ThreadId.make("w-1"),
        environmentId: envId,
        projectId: projId,
        title: "Build UI",
        status: "running",
        targetRepoRole: "frontend",
        providerInstanceId: null,
        turnCount: 2,
        lastMessagePreview: "Working on layout",
        startedAt: "2026-11-22T10:00:00.000Z",
        updatedAt: "2026-11-22T10:02:00.000Z",
      },
    ];
    const calls: Array<string> = [];

    const client = {
      [WS_METHODS.pmChangeReservation]: () => Effect.sync(() => calls.push("reserve")),
      [WS_METHODS.pmSaveWorkPlan]: () => Effect.sync(() => calls.push("save")),
      [WS_METHODS.pmGetBoard]: () =>
        Effect.sync(() => {
          boardReads += 1;
          return {
            pmThreadId,
            role: "pm" as const,
            metaProjectId: "meta-1",
            policy: basePolicy,
            killSwitchActive: activeKillSwitch,
            delegatedTurnCount: workers.length,
            workers: [...workers],
            generatedAt: "2026-11-22T10:05:00.000Z",
            pendingQuestions: [],
          };
        }),
      [WS_METHODS.pmSetRole]: (input: { readonly role: string }) =>
        Effect.sync(() => {
          calls.push(`setRole:${input.role}`);
          return {
            threadId: pmThreadId,
            metaProjectId: "meta-1",
            role: input.role,
            delegationDepth: 0,
            policy: basePolicy,
            killSwitchActive: activeKillSwitch,
            delegatedTurnCount: 1,
            createdAt: "2026-11-22T10:00:00.000Z",
            updatedAt: "2026-11-22T10:05:00.000Z",
          };
        }),
      [WS_METHODS.pmSetKillSwitch]: (input: { readonly active: boolean }) =>
        Effect.sync(() => {
          activeKillSwitch = input.active;
          calls.push(`killSwitch:${input.active}`);
          return { scope: "thread" as const, active: input.active, threadId: pmThreadId };
        }),
      [WS_METHODS.pmStopAllWorkers]: () =>
        Effect.sync(() => {
          activeKillSwitch = true;
          workers[0] = { ...workers[0]!, status: "cancelled" };
          calls.push("stopAll");
          return {
            pmThreadId,
            killSwitchActive: true,
            stoppedWorkerThreadIds: [ThreadId.make("w-1")],
          };
        }),
      [WS_METHODS.pmDispatchBatch]: () =>
        Effect.sync(() => {
          calls.push("dispatchBatch");
          return {
            pmThreadId,
            dispatched: [],
            rejected: [],
          };
        }),
    } as unknown as RpcSession["client"];

    const supervisor = EnvironmentSupervisor.of({
      target: { environmentId: envId, label: "PM Env" },
      session: yield* SubscriptionRef.make(Option.some({ client } as unknown as RpcSession)),
      state: yield* SubscriptionRef.make({
        ...AVAILABLE_CONNECTION_STATE,
        desired: true,
        network: "online",
        phase: "connected",
        attempt: 1,
        generation: 1,
      }),
      prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none()),
      connect: Effect.void,
      disconnect: Effect.void,
      retryNow: Effect.void,
    } as unknown as EnvironmentSupervisor["Service"]);

    const run: EnvironmentRegistry["Service"]["run"] = (_id, effect) =>
      Effect.provideService(effect, EnvironmentSupervisor, supervisor);
    const followStream: EnvironmentRegistry["Service"]["followStream"] = (_id, stream) =>
      Stream.provideService(stream, EnvironmentSupervisor, supervisor);
    const registryService = EnvironmentRegistry.of({
      run,
      followStream,
    } as unknown as EnvironmentRegistry["Service"]);

    const runtime = Atom.runtime(Layer.succeed(EnvironmentRegistry, registryService));
    return {
      atoms: createPmBoardEnvironmentAtoms(runtime),
      calls,
      getBoardReads: () => boardReads,
    };
  });
}

describe("createPmBoardEnvironmentAtoms", () => {
  it.effect("reads the PM board and refreshes cached queries after commands", () =>
    Effect.gen(function* () {
      const { atoms, calls, getBoardReads } = yield* createTestBoardAtoms();
      const registry = yield* Effect.acquireRelease(
        Effect.sync(() => AtomRegistry.make()),
        (r) => Effect.sync(() => r.dispose()),
      );
      registry.mount(sessionsAtom(envId));
      const boardAtom = atoms.board({ environmentId: envId, input: { pmThreadId } });
      yield* AtomRegistry.mount(registry, boardAtom);

      const initial = yield* awaitAtomResult(registry, boardAtom);
      expect(initial.killSwitchActive).toBe(false);
      expect(countActivePmWorkers(initial.workers)).toBe(1);
      expect(getBoardReads()).toBe(1);

      const stopExit = yield* Effect.promise(() =>
        runAtomCommand(registry, atoms.stopAll, {
          environmentId: envId,
          input: { pmThreadId, activateKillSwitch: true, reason: "halt" },
        }),
      );
      expect(AsyncResult.isSuccess(stopExit)).toBe(true);

      const afterStop = yield* awaitAtomResult(registry, boardAtom);
      expect(afterStop.killSwitchActive).toBe(true);
      expect(countActivePmWorkers(afterStop.workers)).toBe(0);

      const resetExit = yield* Effect.promise(() =>
        runAtomCommand(registry, atoms.resetKillSwitch, {
          environmentId: envId,
          input: { scope: "thread", threadId: pmThreadId, active: false },
        }),
      );
      expect(AsyncResult.isSuccess(resetExit)).toBe(true);
      expect(calls).toEqual(["stopAll", "killSwitch:false"]);
      const preparePermission = atoms.prepareReservation.permissionAtom(envId);
      expect(registry.get(preparePermission)).toBe(false);
      registry.set(
        sessionsAtom(envId),
        AsyncResult.success({ ...grantedSession, permissions: [AuthSourceControlWriteScope] }),
      );
      expect(registry.get(preparePermission)).toBe(false);
      registry.set(
        sessionsAtom(envId),
        AsyncResult.success({
          ...grantedSession,
          permissions: [AuthOrchestrationOperateScope, AuthSourceControlWriteScope],
        }),
      );
      expect(registry.get(preparePermission)).toBe(true);
      const permission = atoms.saveWorkPlan.permissionAtom(envId);
      const reservePermission = atoms.changeReservation.permissionAtom(envId);
      expect(registry.get(reservePermission)).toBe(true);
      expect(registry.get(permission)).toBe(true);
      registry.set(
        sessionsAtom(envId),
        AsyncResult.success({ ...grantedSession, permissions: [AuthOrchestrationReadScope] }),
      );
      expect(registry.get(permission)).toBe(false);
      expect(registry.get(reservePermission)).toBe(false);
      expect(registry.get(preparePermission)).toBe(false);
      const reserve = yield* Effect.promise(() =>
        runAtomCommand(
          registry,
          atoms.changeReservation,
          {
            environmentId: envId,
            input: {
              environmentId: envId,
              pmThreadId,
              planId: "plan",
              wpId: "wp",
              commandId: CommandId.make("reserve"),
              action: "reserve",
              revision: 1,
              expectedVersion: 0,
            },
          },
          { reportFailure: false },
        ),
      );
      expect(AsyncResult.isFailure(reserve)).toBe(true);
      expect(calls).not.toContain("reserve");
      const denied = yield* Effect.promise(() =>
        runAtomCommand(
          registry,
          atoms.saveWorkPlan,
          {
            environmentId: envId,
            input: {
              pmThreadId,
              planId: null,
              expectedRevision: 0,
              commandId: CommandId.make("blocked"),
              title: "Plan",
              packages: [],
            },
          },
          { reportFailure: false },
        ),
      );
      expect(AsyncResult.isFailure(denied)).toBe(true);
      expect(calls).not.toContain("save");
    }).pipe(Effect.scoped),
  );

  it("builds PM policy update inputs cleanly", () => {
    expect(
      buildPmPolicyUpdateInput({
        environmentId: envId,
        threadId: pmThreadId,
        role: "pm",
        policy: basePolicy,
        metaProjectId: "meta-1",
      }),
    ).toEqual({
      environmentId: envId,
      input: {
        threadId: pmThreadId,
        role: "pm",
        policy: basePolicy,
        metaProjectId: "meta-1",
      },
    });
  });

  it("claims delegated tasks only where the environment lists and stops them", () => {
    const task = (status: PmBoardDelegatedTask["status"]): PmBoardDelegatedTask => ({
      taskId: NodeId.make(`task-${status}`),
      environmentId: envId,
      threadId: ThreadId.make(`thread-${status}`),
      label: null,
      title: null,
      status,
      stoppable: status === "running",
      startedAt: null,
      updatedAt: "2026-11-30T00:00:00.000Z",
    });
    const board = { delegatedTasks: [task("running"), task("completed")], delegatedTaskCount: 5 };
    const supported = { pmBoardDelegatedTasks: true };

    const delegations = pmBoardDelegations(board, supported);
    expect(delegations?.activeCount).toBe(1);
    expect(delegations?.omittedCount).toBe(3);
    expect(buildPmStopAllInput({ pmThreadId, activateKillSwitch: true, delegations })).toEqual({
      pmThreadId,
      activateKillSwitch: true,
      includeDelegatedTasks: true,
    });
    expect(stoppedDelegatedTaskCount({ stoppedDelegatedTaskIds: ["task-running"] }, true)).toBe(1);
    // A server rolled back after the board loaded drops the opt-in and stops none.
    expect(stoppedDelegatedTaskCount({}, true)).toBeNull();

    // An older server neither lists nor stops them, so the board speaks only for PM workers.
    for (const [snapshot, capabilities] of [
      [board, undefined],
      [board, {}],
      [{}, supported],
    ] as const) {
      const none = pmBoardDelegations(snapshot, capabilities);
      expect(none).toBeNull();
      expect(
        buildPmStopAllInput({ pmThreadId, activateKillSwitch: true, delegations: none }),
      ).not.toHaveProperty("includeDelegatedTasks");
    }
  });
});
