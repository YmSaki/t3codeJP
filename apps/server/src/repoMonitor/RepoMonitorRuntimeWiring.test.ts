// oxlint-disable-next-line effecttsgo/node-builtin-import -- Node's HMAC signs deliveries the way GitHub does.
import * as NodeCrypto from "node:crypto";

import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import {
  EnvironmentId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { MetaProjectId } from "@t3tools/contracts/metaProject";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import {
  RepoMonitorError,
  type RepoMonitorRule,
  RepoMonitorRuleId,
} from "@t3tools/contracts/repoMonitor";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  buildPushNotificationDedupeKey,
  evaluatePushNotificationPolicy,
  type PushNotificationCandidateEvent,
} from "@t3tools/shared/pushNotificationPolicy.core";
import type {
  RepoMonitorBranchSnapshot,
  RepoMonitorIssueSnapshot,
} from "@t3tools/shared/repoMonitorEval.core";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Deferred from "effect/Deferred";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as MetaProjectStore from "../metaProject/MetaProjectStore.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import type * as MetaProjectService from "../metaProject/MetaProjectService.ts";
import type * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import type * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import Migration0109 from "../persistence/Migrations/109_RepoMonitors.ts";
import Migration0117 from "../persistence/Migrations/117_RepoMonitorRuleModelSelection.ts";
import Migration0118 from "../persistence/Migrations/118_RepoMonitorPendingActions.ts";
import * as PmStore from "../pm/PmStore.ts";
import * as RepoMonitorRuntimeWiring from "./RepoMonitorRuntimeWiring.ts";
import type { RepoMonitorActionDispatchInput } from "./RepoMonitorService.ts";
import * as RepoMonitorService from "./RepoMonitorService.ts";
import { layer as repoMonitorStoreLayer } from "./RepoMonitorStore.ts";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";

const PROJECT_ID = ProjectId.make("proj-1");
const LAUNCHED = ThreadId.make("thread-launched");

const repositoryLayer = Layer.mergeAll(
  Layer.mock(ProjectStore.ProjectStoreV2)({
    get: () => Effect.succeedSome({ workspaceRoot: "/work/repo" } as ProjectStore.ProjectRow),
  }),
  Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
    resolve: () =>
      Effect.succeed({
        canonicalKey: TrimmedNonEmptyString.make("github.com/o/r"),
        locator: {
          source: "git-remote",
          remoteName: TrimmedNonEmptyString.make("origin"),
          remoteUrl: TrimmedNonEmptyString.make("https://github.com/o/r"),
        },
      }),
  }),
);
const repository = { full_name: "O/R", html_url: "https://github.com/O/R" };

const SECRET = "hook-secret";

const makeHarness = () => {
  const state = {
    heads: [{ name: "main", headSha: "sha-1" }] as ReadonlyArray<RepoMonitorBranchSnapshot>,
    /** null: the forge cannot be read. */
    viewers: null as ReadonlyArray<string> | null,
    issues: [] as ReadonlyArray<RepoMonitorIssueSnapshot>,
    failLaunch: false,
    failObserve: false,
    pullRequests: [] as ReadonlyArray<Pick<ThreadPullRequestLink, "url" | "watch">>,
  };
  const dispatched: Array<{ kind: string; input: RepoMonitorActionDispatchInput }> = [];
  const ports: RepoMonitorRuntimeWiring.RepoMonitorDispatchPorts = {
    notifyPm: (input) =>
      Effect.sync(() => dispatched.push({ kind: "notify_pm", input })).pipe(Effect.as(null)),
    launchThread: (input) =>
      state.failLaunch
        ? Effect.fail(new RepoMonitorError({ message: "no default model" }))
        : Effect.sync(() => dispatched.push({ kind: "launch_thread", input })).pipe(
            Effect.as(LAUNCHED),
          ),
    sendToThread: (input) => Effect.sync(() => void dispatched.push({ kind: "send", input })),
    threadPullRequests: () => Effect.sync(() => state.pullRequests),
  };
  const source = RepoMonitorRuntimeWiring.makeSnapshotSource({
    workspaceRoot: (projectId) => Effect.succeed(projectId === PROJECT_ID ? "/work/repo" : null),
    branches: () =>
      state.failObserve
        ? Effect.fail(new RepoMonitorError({ message: "fixture observation unavailable" }))
        : Effect.sync(() => state.heads),
    pullRequests: () =>
      state.viewers === null
        ? Effect.fail(new RepoMonitorError({ message: "gh is not signed in" }))
        : Effect.succeed({ entries: [], viewers: state.viewers }),
    issues: () => Effect.sync(() => state.issues),
  });
  const store = repoMonitorStoreLayer.pipe(
    Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
  );
  const layer = Layer.effect(
    RepoMonitorService.RepoMonitorService,
    RepoMonitorService.make({
      snapshotProvider: (projectId) =>
        source.observe(projectId).pipe(Effect.map((o) => o.snapshot)),
      onActionTriggered: RepoMonitorRuntimeWiring.makeActionDispatcher(ports),
    }),
  ).pipe(
    Layer.provideMerge(Layer.succeed(RepoMonitorRuntimeWiring.RepoMonitorSnapshotSource, source)),
    Layer.provideMerge(store),
    Layer.provideMerge(PlatformNodeCrypto.layer),
    Layer.provideMerge(repositoryLayer),
  );
  return { layer, dispatched, state };
};

const pushRule = {
  projectId: PROJECT_ID,
  name: TrimmedNonEmptyString.make("Review pushes"),
  enabled: true,
  eventKinds: ["branch_push" as const],
  filter: {},
  actionKind: "launch_thread" as const,
  promptTemplate: TrimmedNonEmptyString.make("Review {{branch}} at {{commitSha}}"),
  cooldownSec: NonNegativeInt.make(0),
  maxTriggersPerHour: PositiveInt.make(20),
};

const sign = (body: string) =>
  `sha256=${NodeCrypto.createHmac("sha256", SECRET).update(body).digest("hex")}`;

describe("RepoMonitorRuntimeWiring", () => {
  it.effect("routes each action kind to its port and refuses a send with no target", () =>
    Effect.gen(function* () {
      const calls: string[] = [];
      const pmThread = ThreadId.make("thread-pm");
      const dispatch = RepoMonitorRuntimeWiring.makeActionDispatcher({
        notifyPm: (input) =>
          Effect.sync(() => calls.push("notify")).pipe(
            Effect.as(input.rule.name === "With PM" ? pmThread : null),
          ),
        launchThread: () => Effect.sync(() => (calls.push("launch"), LAUNCHED)),
        sendToThread: (input) => Effect.sync(() => void calls.push(`send:${input.threadId}`)),
        threadPullRequests: () => Effect.die("only a pull request comment asks"),
      });
      const rule: RepoMonitorRule = {
        ...pushRule,
        id: RepoMonitorRuleId.make("rule-1"),
        createdAt: "2026-11-22T00:00:00.000Z",
        updatedAt: "2026-11-22T00:00:00.000Z",
      };
      const input = (overrides: Partial<RepoMonitorRule>) => ({
        rule: { ...rule, ...overrides },
        event: RepoMonitorRuntimeWiring.parseGitHubWebhookEvent({
          projectId: PROJECT_ID,
          githubEvent: "push",
          body: JSON.stringify({ ref: "refs/heads/main", after: "sha-2" }),
          receivedAt: "2026-11-22T00:00:00.000Z",
        })!,
        dedupeKey: "dk",
        renderedPrompt: "prompt",
      });

      assert.deepStrictEqual(yield* dispatch(input({ actionKind: "notify_pm" })), {
        dispatchedThreadId: null,
      });
      assert.deepStrictEqual(
        yield* dispatch(
          input({ actionKind: "notify_pm", name: TrimmedNonEmptyString.make("With PM") }),
        ),
        { dispatchedThreadId: pmThread },
      );
      assert.deepStrictEqual(yield* dispatch(input({ actionKind: "launch_thread" })), {
        dispatchedThreadId: LAUNCHED,
      });
      const target = ThreadId.make("thread-target");
      // Only a pull request comment can be one a watch already delivers.
      assert.deepStrictEqual(
        yield* dispatch(input({ actionKind: "send_to_thread", targetThreadId: target })),
        { dispatchedThreadId: target },
      );
      const missing = yield* Effect.flip(
        dispatch(input({ actionKind: "send_to_thread", targetThreadId: null })),
      );
      assert.include(missing.message, "names none");
      assert.deepStrictEqual(calls, ["notify", "notify", "launch", "send:thread-target"]);
      const opened = RepoMonitorRuntimeWiring.withWorkflowDelivery(dispatch, (event) =>
        Effect.sync(() => {
          calls.push([event.projectId, event.kind, event.url].join(" "));
        }),
      );
      const action = input({ actionKind: "notify_pm" });
      yield* opened(action);
      const url = "https://github.com/me/app/issues/12";
      yield* opened({ ...action, event: { ...action.event, kind: "issue_opened", url } });
      assert.deepStrictEqual(calls.slice(4), [
        "notify",
        `${PROJECT_ID} issue_opened ${url}`,
        "notify",
      ]);
    }),
  );

  it.effect("queues a notify_pm finding to the project's active PM thread and always pushes", () =>
    Effect.gen(function* () {
      const HERE = EnvironmentId.make("env-here");
      const PM_PROJECT = ProjectId.make("proj-pm-home");
      const state = {
        metaProjectIds: ["meta-1"] as ReadonlyArray<string>,
        // Newest first, as the store lists them.
        pmThreads: ["pm-deleted", "pm-archived", "pm-gone", "pm-live"],
        runtimeMode: "approval-required" as RuntimeMode,
        deliveredCount: 1,
        failSend: false,
        failPush: false,
        checkPolicy: false,
        lastSentAt: null as string | number | null,
      };
      const sent: Array<ThreadManagementService.ThreadManagementSendInput> = [];
      const pushed: string[] = [];
      const pushTimes: Array<string | number | undefined> = [];
      const notifyPm = RepoMonitorRuntimeWiring.makeNotifyPm({
        hereEnvironmentId: HERE,
        metaProjects: {
          findByMemberProject: (member) =>
            Effect.succeed(
              member.environmentId === HERE && member.projectId === PROJECT_ID
                ? state.metaProjectIds.map((id) => ({
                    id: MetaProjectId.make(id),
                    members: [
                      { environmentId: HERE, projectId: PROJECT_ID },
                      { environmentId: HERE, projectId: PM_PROJECT },
                    ],
                    threadLinks: [],
                  }))
                : [],
            ) as unknown as ReturnType<
              MetaProjectService.MetaProjectService["Service"]["findByMemberProject"]
            >,
        },
        pmStore: {
          listPmThreadsByMetaProject: () =>
            Effect.succeed(
              state.pmThreads.map((threadId) => ({
                threadId: ThreadId.make(threadId),
                role: "pm",
              })),
            ) as unknown as ReturnType<PmStore.PmStore["Service"]["listPmThreadsByMetaProject"]>,
        },
        threads: {
          getAcceptedSend: () => Effect.succeed(null),
          getThreadRecords: ((threadId: ThreadId) =>
            threadId === "pm-gone"
              ? Effect.fail(new RepoMonitorError({ message: "no such thread" }))
              : Effect.succeed({
                  thread: {
                    runtimeMode: state.runtimeMode,
                    projectId: PM_PROJECT,
                    deletedAt: threadId === "pm-deleted" ? "2026-11-01T00:00:00.000Z" : null,
                    archivedAt: threadId === "pm-archived" ? "2026-11-01T00:00:00.000Z" : null,
                  },
                })) as unknown as ThreadManagementService.ThreadManagementServiceShape["getThreadRecords"],
          sendToThread: ((input: ThreadManagementService.ThreadManagementSendInput) =>
            state.failSend
              ? Effect.fail(new RepoMonitorError({ message: "thread is busy" }))
              : Effect.sync(() =>
                  sent.push(input),
                )) as unknown as ThreadManagementService.ThreadManagementServiceShape["sendToThread"],
        },
        push: {
          notifyEvent: ((event: PushNotificationCandidateEvent) =>
            state.failPush
              ? Effect.fail(new RepoMonitorError({ message: "push is down" }))
              : Effect.sync(() => {
                  pushed.push(event.monitorRuleName ?? "");
                  pushTimes.push(event.occurredAt);
                  const decision = evaluatePushNotificationPolicy({
                    event,
                    settings: {
                      enabled: true,
                      quietHours: {
                        enabled: state.checkPolicy,
                        startTime: "04:00",
                        endTime: "04:01",
                        timeZone: "UTC",
                      },
                    },
                    history:
                      state.lastSentAt === null
                        ? []
                        : [
                            {
                              dedupeKey: buildPushNotificationDedupeKey(event),
                              sentAt: state.lastSentAt,
                            },
                          ],
                  });
                  return {
                    deliveredCount:
                      state.checkPolicy && !decision.shouldSend ? 0 : state.deliveredCount,
                    failedCount: state.deliveredCount === 0 ? 1 : 0,
                    prunedSubscriptionIds: [],
                    decision: { shouldSend: true },
                  };
                })) as unknown as RepoMonitorRuntimeWiring.RepoMonitorPmNotifyDeps["push"]["notifyEvent"],
        },
      });
      const input: RepoMonitorActionDispatchInput = {
        rule: {
          ...pushRule,
          id: RepoMonitorRuleId.make("rule-pm"),
          actionKind: "notify_pm",
          createdAt: "2026-11-22T00:00:00.000Z",
          updatedAt: "2026-11-22T00:00:00.000Z",
        },
        event: RepoMonitorRuntimeWiring.parseGitHubWebhookEvent({
          projectId: PROJECT_ID,
          githubEvent: "push",
          body: JSON.stringify({ ref: "refs/heads/main", after: "sha-2" }),
          receivedAt: "2026-11-22T00:00:00.000Z",
        })!,
        dedupeKey: "dk",
        renderedPrompt: "prompt",
      };

      assert.isNull(yield* notifyPm(input));
      state.pmThreads = ["pm-deleted", "pm-archived", "pm-live"];
      pushed.length = 0;
      assert.strictEqual(yield* notifyPm(input), "pm-live");
      assert.deepStrictEqual(
        sent.map((send) => [
          send.threadId,
          send.projectId,
          send.commandId,
          send.messageId,
          send.mode,
          send.text,
        ]),
        [["pm-live", PM_PROJECT, "repo-monitor:dk", "repo-monitor-message:dk", "queue", "prompt"]],
      );
      assert.lengthOf(pushed, 1);

      // A push that fails after the PM thread took the finding does not fail the action.
      state.failPush = true;
      assert.strictEqual(yield* notifyPm(input), "pm-live");

      // No PM thread, or one that cannot be reached: the push alone carries the finding.
      state.failPush = false;
      state.failSend = true;
      assert.isNull(yield* notifyPm(input));
      state.failSend = false;
      state.pmThreads = ["pm-archived"];
      assert.isNull(yield* notifyPm(input));
      state.metaProjectIds = [];
      assert.isNull(yield* notifyPm(input));
      assert.lengthOf(sent, 2);
      assert.lengthOf(pushed, 4);

      state.failPush = true;
      assert.include((yield* Effect.flip(notifyPm(input))).message, "Could not notify");

      state.failPush = false;
      state.metaProjectIds = ["meta-1"];
      state.pmThreads = ["pm-live"];
      for (const mode of ["auto-accept-edits", "auto", "full-access"] as const) {
        state.runtimeMode = mode;
        assert.isNull(yield* notifyPm(input));
      }
      assert.lengthOf(sent, 2);
      assert.strictEqual(
        yield* notifyPm({ ...input, rule: { ...input.rule, runtimeMode: "full-access" } }),
        "pm-live",
      );
      state.runtimeMode = "approval-required";
      state.pmThreads = ["pm-live", "pm-second"];
      assert.isNull(yield* notifyPm(input));
      assert.lengthOf(sent, 3);
      assert.strictEqual(
        yield* notifyPm({
          ...input,
          rule: { ...input.rule, targetThreadId: ThreadId.make("pm-live") },
        }),
        "pm-live",
      );
      assert.isNull(
        yield* notifyPm({
          ...input,
          rule: { ...input.rule, targetThreadId: ThreadId.make("not-pm") },
        }),
      );
      state.pmThreads = [];
      state.deliveredCount = 0;
      assert.include((yield* Effect.flip(notifyPm(input))).message, "Could not notify");
      yield* Effect.gen(function* () {
        yield* Migration0109.pipe(Effect.andThen(Migration0117), Effect.andThen(Migration0118));
        yield* TestClock.adjust(Duration.hours(100));
        state.checkPolicy = true;
        state.deliveredCount = 1;
        const service = yield* RepoMonitorService.make({
          onActionTriggered: RepoMonitorRuntimeWiring.makeActionDispatcher({
            threadPullRequests: () => Effect.die("unexpected pull request lookup"),
            notifyPm,
            launchThread: () => Effect.die("unexpected launch"),
            sendToThread: () => Effect.die("unexpected send"),
          }),
        });
        yield* service.upsertRule(input.rule);
        assert.deepStrictEqual(
          yield* service.ingestWebhookEvent({
            projectId: PROJECT_ID,
            event: input.event,
            selfAccountLogins: [],
          }),
          [],
        );
        assert.lengthOf(yield* service.listEvents({ projectId: PROJECT_ID }), 0);
        yield* service.retryPendingActions(PROJECT_ID);
        const suppressedAt = pushTimes.at(-1);
        yield* TestClock.adjust(Duration.minutes(2));
        state.deliveredCount = 1;
        const delivered = yield* service.retryPendingActions(PROJECT_ID);
        assert.strictEqual(delivered[0]!.outcome, "triggered");
        assert.notStrictEqual(pushTimes.at(-1), suppressedAt);
        assert.strictEqual(pushTimes.at(-1), "1970-01-05T04:02:00.000Z");
        state.lastSentAt = pushTimes.at(-1)!;
        const debounced = yield* service.ingestWebhookEvent({
          projectId: PROJECT_ID,
          event: { ...input.event, commitSha: "sha-after-debounce" },
          selfAccountLogins: [],
        });
        assert.lengthOf(debounced, 0);
        yield* service.retryPendingActions(PROJECT_ID);
        yield* TestClock.adjust(Duration.minutes(2));
        assert.lengthOf(yield* service.retryPendingActions(PROJECT_ID), 1);
        assert.strictEqual(pushTimes.at(-1), "1970-01-05T04:04:00.000Z");
      }).pipe(
        Effect.provide(
          repoMonitorStoreLayer.pipe(
            Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
            Layer.provideMerge(PlatformNodeCrypto.layer),
          ),
        ),
      );
    }),
  );

  it.effect(
    "resolves persisted PM ownership without list-order or remote-environment fallbacks",
    () =>
      Effect.gen(function* () {
        yield* runMigrations({ toMigrationInclusive: 114 });
        const metaProjects = yield* MetaProjectStore.MetaProjectStore;
        const pmStore = yield* PmStore.PmStore;
        const here = EnvironmentId.make("local");
        const pmId = ThreadId.make("pm-1");
        const pmProject = ProjectId.make("pm-home");
        const first = yield* metaProjects.create({
          id: MetaProjectId.make("mp-1"),
          title: "Z",
          instructionsMd: "",
          members: [
            { environmentId: here, projectId: PROJECT_ID, role: "backend" },
            { environmentId: here, projectId: pmProject, role: "other" },
          ],
        });
        yield* pmStore.upsertConfig({ threadId: pmId, metaProjectId: first.id, role: "pm" });
        const thread = {
          projectId: pmProject,
          runtimeMode: "full-access" as RuntimeMode,
          deletedAt: null,
          archivedAt: null,
        };
        const sent: ThreadId[] = [];
        let pushes = 0;
        const notify = RepoMonitorRuntimeWiring.makeNotifyPm({
          hereEnvironmentId: here,
          metaProjects,
          pmStore,
          threads: {
            getAcceptedSend: () => Effect.succeed(null),
            getThreadRecords: (() =>
              Effect.succeed({
                thread,
              })) as unknown as ThreadManagementService.ThreadManagementServiceShape["getThreadRecords"],
            sendToThread: ((input: ThreadManagementService.ThreadManagementSendInput) =>
              Effect.sync(() => {
                sent.push(input.threadId);
              })) as unknown as ThreadManagementService.ThreadManagementServiceShape["sendToThread"],
          },
          push: {
            notifyEvent: (() =>
              Effect.sync(() => {
                pushes++;
                return { deliveredCount: 1 };
              })) as unknown as RepoMonitorRuntimeWiring.RepoMonitorPmNotifyDeps["push"]["notifyEvent"],
          },
        });
        const input: RepoMonitorActionDispatchInput = {
          rule: {
            ...pushRule,
            id: RepoMonitorRuleId.make("owned-pm"),
            actionKind: "notify_pm",
            runtimeMode: "approval-required",
            createdAt: "2026-11-22T00:00:00.000Z",
            updatedAt: "2026-11-22T00:00:00.000Z",
          },
          event: RepoMonitorRuntimeWiring.parseGitHubWebhookEvent({
            projectId: PROJECT_ID,
            githubEvent: "push",
            body: JSON.stringify({ ref: "refs/heads/main", after: "sha-2" }),
            receivedAt: "2026-11-22T00:00:00.000Z",
          })!,
          dedupeKey: "persisted",
          renderedPrompt: "untrusted finding",
        };
        assert.isNull(yield* notify(input));
        assert.lengthOf(sent, 0);
        thread.runtimeMode = "approval-required";
        assert.strictEqual(yield* notify(input), pmId);
        const second = yield* metaProjects.create({
          id: MetaProjectId.make("mp-2"),
          title: "A",
          instructionsMd: "",
          members: [{ environmentId: here, projectId: PROJECT_ID, role: "backend" }],
        });
        assert.isNull(yield* notify(input));
        yield* metaProjects.update({ metaProjectId: first.id, pinned: true, title: "A" });
        assert.isNull(yield* notify(input));
        const explicit = { ...input, rule: { ...input.rule, targetThreadId: pmId } };
        assert.strictEqual(yield* notify(explicit), pmId);
        thread.projectId = ProjectId.make("unrelated");
        assert.isNull(yield* notify(explicit));
        thread.projectId = pmProject;
        yield* metaProjects.delete(second.id);
        yield* metaProjects.linkThread({
          metaProjectId: first.id,
          threadLink: {
            environmentId: EnvironmentId.make("remote"),
            threadId: ThreadId.make("remote-pm"),
            role: "pm",
          },
        });
        yield* pmStore.upsertConfig({ threadId: pmId, role: "standard" });
        assert.isNull(yield* notify(input));
        yield* pmStore.upsertConfig({ threadId: pmId, role: "pm" });
        assert.isNull(yield* notify(input));
        assert.strictEqual(yield* notify(explicit), pmId);
        assert.lengthOf(sent, 3);
        assert.strictEqual(pushes, 9);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(MetaProjectStore.layer, PmStore.layer).pipe(
            Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
          ),
        ),
      ),
  );

  it.effect(
    "launches on the rule's model, or the project default only when the rule has none",
    () =>
      Effect.gen(function* () {
        const environmentDefault = { instanceId: "codex", model: "gpt-5" } as ModelSelection;
        const state = { defaultModelSelection: environmentDefault as ModelSelection | null };
        const launches: Array<ThreadLaunchService.ThreadLaunchInput> = [];
        const rescans: Array<string> = [];
        const claude = {
          instanceId: "claude",
          enabled: true,
          models: [{ slug: "haiku" }, { slug: "my-proxy", isCustom: true }],
        };
        const providers = [
          claude,
          { instanceId: "open", enabled: true, models: [] },
          { instanceId: "down", enabled: true, availability: "unavailable", models: [] },
          { instanceId: "off", enabled: false, models: [] },
        ] as unknown as ReadonlyArray<ServerProvider>;
        let refreshed = providers;
        const launchThread = RepoMonitorRuntimeWiring.makeLaunchThread({
          projects: {
            // The project row carries no model of its own; the environment default applies.
            get: (() =>
              Effect.succeedSome({
                workspaceRoot: "/work/repo",
                defaultModelSelection: null,
                defaultThreadEnvMode: null,
              })) as unknown as RepoMonitorRuntimeWiring.RepoMonitorLaunchDeps["projects"]["get"],
          },
          providers: {
            getProviders: Effect.succeed(providers),
            refreshWorkspaceSnapshot: ({ cwd }) =>
              Effect.sync(() => {
                rescans.push(cwd);
                return refreshed;
              }),
          },
          settings: {
            getSettings: Effect.sync(() => ({
              ...DEFAULT_SERVER_SETTINGS,
              defaultModelSelection: state.defaultModelSelection,
            })),
          },
          threadLaunch: {
            getAcceptedLaunch: () => Effect.succeed(null),
            launch: (input) =>
              Effect.sync(() => {
                launches.push(input);
                return { threadId: LAUNCHED } as Effect.Success<
                  ReturnType<ThreadLaunchService.ThreadLaunchService["Service"]["launch"]>
                >;
              }),
          },
        });
        const input: RepoMonitorActionDispatchInput = {
          rule: {
            ...pushRule,
            id: RepoMonitorRuleId.make("rule-launch"),
            createdAt: "2026-11-22T00:00:00.000Z",
            updatedAt: "2026-11-22T00:00:00.000Z",
          },
          event: RepoMonitorRuntimeWiring.parseGitHubWebhookEvent({
            projectId: PROJECT_ID,
            githubEvent: "push",
            body: JSON.stringify({ ref: "refs/heads/main", after: "sha-2" }),
            receivedAt: "2026-11-22T00:00:00.000Z",
          })!,
          dedupeKey: "dk",
          renderedPrompt: "prompt",
        };

        assert.strictEqual(yield* launchThread(input), LAUNCHED);
        assert.deepStrictEqual(
          launches.map((launch) => [launch.modelSelection, launch.commandId]),
          [[environmentDefault, "repo-monitor:dk"]],
        );

        state.defaultModelSelection = null;
        assert.include((yield* Effect.flip(launchThread(input))).message, "no default model");
        assert.lengthOf(launches, 1);

        const explicit = { instanceId: "claude", model: "haiku" } as ModelSelection;
        const withModel = (modelSelection: ModelSelection) => ({
          ...input,
          rule: { ...input.rule, modelSelection, runtimeMode: "full-access" as RuntimeMode },
        });
        assert.strictEqual(yield* launchThread(withModel(explicit)), LAUNCHED);
        assert.deepStrictEqual(
          [launches[1]!.modelSelection, launches[1]!.runtimeMode],
          [explicit, "full-access"],
        );
        const custom = { instanceId: "claude", model: "my-proxy" } as ModelSelection;
        assert.strictEqual(yield* launchThread(withModel(custom)), LAUNCHED);
        assert.deepStrictEqual(launches[2]!.modelSelection, custom);

        // An explicit model the environment cannot run never falls back to the project default.
        state.defaultModelSelection = environmentDefault;
        for (const unavailable of [
          { instanceId: "claude", model: "opus-9" },
          // Listing no models does not authorize an arbitrary name.
          { instanceId: "open", model: "anything" },
          { instanceId: "missing", model: "haiku" },
          { instanceId: "down", model: "haiku" },
          { instanceId: "off", model: "haiku" },
        ] as Array<ModelSelection>) {
          const error = yield* Effect.flip(launchThread(withModel(unavailable)));
          assert.include(error.message, unavailable.instanceId);
        }
        assert.lengthOf(launches, 3);
        assert.deepStrictEqual(rescans, ["/work/repo", "/work/repo"]);

        // The rescan is authoritative: a model it adds launches only on a runnable instance.
        const fresh = { instanceId: "claude", model: "fresh" } as ModelSelection;
        const freshModels = [...claude.models, { slug: "fresh" }];
        for (const next of [
          [],
          [{ ...claude, models: freshModels, enabled: false }],
          [{ ...claude, models: freshModels, availability: "unavailable" }],
        ]) {
          refreshed = next as unknown as ReadonlyArray<ServerProvider>;
          assert.include((yield* Effect.flip(launchThread(withModel(fresh)))).message, "claude");
        }
        assert.lengthOf(launches, 3);
        refreshed = [
          { ...claude, models: freshModels },
        ] as unknown as ReadonlyArray<ServerProvider>;
        assert.strictEqual(yield* launchThread(withModel(fresh)), LAUNCHED);
        assert.deepStrictEqual(launches[3]!.modelSelection, fresh);
        assert.lengthOf(rescans, 6);
      }),
  );

  it("parses the GitHub deliveries the monitor watches and ignores the rest", () => {
    const parse = (githubEvent: string, body: unknown) =>
      RepoMonitorRuntimeWiring.parseGitHubWebhookEvent({
        projectId: PROJECT_ID,
        githubEvent,
        body: JSON.stringify(body),
        receivedAt: "2026-11-22T12:00:00.000Z",
      });
    const pr = {
      number: 7,
      title: "Add feature",
      body: "Details",
      html_url: "https://github.com/o/r/pull/7",
      user: { login: "dependabot[bot]", type: "Bot" },
      labels: [{ name: "deps" }],
      head: { ref: "feat", sha: "abc" },
      base: { ref: "main" },
    };

    const push = parse("push", {
      ref: "refs/heads/feat",
      before: "000",
      after: "abc",
      head_commit: { message: "Fix bug\n\nlong text" },
      sender: { login: "alice", type: "User" },
    });
    assert.deepInclude(push, {
      kind: "branch_push",
      branch: "feat",
      commitSha: "abc",
      previousCommitSha: null,
      title: "Fix bug",
      authorLogin: "alice",
      isBot: false,
    });
    assert.deepInclude(parse("pull_request", { action: "opened", pull_request: pr }), {
      kind: "pr_opened",
      pullRequestNumber: 7,
      isBot: true,
      labels: ["deps"],
      baseBranch: "main",
    });
    assert.deepInclude(
      parse("pull_request", { action: "closed", pull_request: { ...pr, merged: true } }),
      { kind: "pr_merged", branch: "main", headBranch: "feat", commitSha: null },
    );
    assert.deepInclude(
      parse("push", { ref: "refs/heads/main", before: "aaa", after: "bbb", head_commit: null }),
      { title: "Push to main", previousCommitSha: "aaa", authorLogin: null },
    );
    assert.deepInclude(
      parse("issue_comment", {
        action: "created",
        issue: { ...pr, pull_request: {} },
        comment: {
          id: 99,
          body: "LGTM",
          html_url: "https://github.com/o/r/pull/7#c99",
          user: { login: "bob" },
          created_at: "2026-11-22T11:00:00Z",
        },
      }),
      { kind: "pr_comment", pullRequestNumber: 7, commentId: "99", issueKey: null },
    );
    assert.deepInclude(
      parse("pull_request_review_comment", {
        action: "created",
        pull_request: pr,
        comment: {
          id: 100,
          body: "Fix here",
          path: "src/app.ts",
          html_url: "https://github.com/o/r/pull/7#discussion_r100",
          user: { login: "bob" },
          created_at: "2026-11-22T11:00:00Z",
        },
      }),
      {
        kind: "pr_comment",
        pullRequestNumber: 7,
        commentId: "100",
        path: "src/app.ts",
        body: "Fix here",
        authorLogin: "bob",
      },
    );
    assert.isNull(parse("pull_request_review_comment", { action: "edited", pull_request: pr }));
    assert.deepInclude(parse("issues", { action: "opened", issue: pr }), {
      kind: "issue_opened",
      issueKey: "7",
    });

    assert.isNull(parse("pull_request", { action: "closed", pull_request: pr }));
    assert.isNull(parse("push", { ref: "refs/tags/v1", after: "abc" }));
    assert.isNull(parse("push", { ref: "refs/heads/gone", after: "000", deleted: true }));
    assert.isNull(parse("star", {}));
    assert.isNull(parse("push", "not json"));
  });

  it.effect(
    "polls every ruled project and retries failed actions without re-emitting successful ones",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        yield* Migration0109.pipe(Effect.andThen(Migration0117), Effect.andThen(Migration0118));
        yield* TestClock.adjust(Duration.hours(100));
        const service = yield* RepoMonitorService.RepoMonitorService;
        yield* service.upsertRule(pushRule);
        yield* service.upsertRule({
          ...pushRule,
          name: TrimmedNonEmptyString.make("Tell PM"),
          actionKind: "notify_pm",
        });

        assert.lengthOf(yield* RepoMonitorRuntimeWiring.runRepoMonitorPollCycle(), 0);

        harness.state.heads = [{ name: "main", headSha: "sha-2" }];
        harness.state.failLaunch = true;
        const second = yield* RepoMonitorRuntimeWiring.runRepoMonitorPollCycle();
        assert.lengthOf(second, 1);
        // The failed launch does not starve the PM notification behind it.
        assert.deepStrictEqual(
          harness.dispatched.map((dispatch) => dispatch.kind),
          ["notify_pm"],
        );

        harness.state.failLaunch = false;
        harness.state.failObserve = true;
        const retried = yield* RepoMonitorRuntimeWiring.runRepoMonitorPollCycle();
        assert.deepStrictEqual(
          retried.map((record) => record.ruleId),
          [harness.dispatched[1]!.input.rule.id],
        );
        assert.deepStrictEqual(
          harness.dispatched.map((dispatch) => dispatch.kind),
          ["notify_pm", "launch_thread"],
        );
        assert.lengthOf(yield* RepoMonitorRuntimeWiring.runRepoMonitorPollCycle(), 0);
        assert.lengthOf(harness.dispatched, 2);
        harness.state.failObserve = false;
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "ingests signed webhooks, rejects unsigned ones, and skips this environment's own pushes",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        yield* Migration0109.pipe(Effect.andThen(Migration0117), Effect.andThen(Migration0118));
        yield* TestClock.adjust(Duration.hours(100));
        const service = yield* RepoMonitorService.RepoMonitorService;
        yield* service.upsertRule({ ...pushRule, actionKind: "notify_pm" });
        harness.state.viewers = ["t3-agent"];
        yield* RepoMonitorRuntimeWiring.runRepoMonitorPollCycle();

        const deliver = (body: string, signature = sign(body), githubEvent = "push") =>
          RepoMonitorRuntimeWiring.handleRepoMonitorWebhook({
            projectId: PROJECT_ID,
            secret: SECRET,
            headers: { "x-github-event": githubEvent, "x-hub-signature-256": signature },
            body: new TextEncoder().encode(body),
          });
        const pushBy = (login: string, after: string) =>
          JSON.stringify({
            repository,
            ref: "refs/heads/main",
            before: "sha-1",
            after,
            sender: { login },
          });

        assert.deepStrictEqual(yield* deliver(pushBy("alice", "sha-9"), "sha256=00"), {
          status: "unauthorized",
        });
        assert.lengthOf(harness.dispatched, 0);

        const replay = JSON.stringify({
          ...JSON.parse(pushBy("alice", "sha-9")),
          repository: { full_name: "o/other", html_url: "https://github.com/o/other" },
        });
        assert.deepStrictEqual(yield* deliver(replay), { status: "forbidden" });
        assert.lengthOf(harness.dispatched, 0);
        const own = yield* deliver(pushBy("t3-agent", "sha-8"));
        assert.deepStrictEqual(
          own.status === "accepted" ? own.events.map((event) => event.outcome) : own.status,
          ["skipped_loop_guard"],
        );
        assert.lengthOf(harness.dispatched, 0);

        const accepted = yield* deliver(pushBy("alice", "sha-9"));
        assert.strictEqual(accepted.status, "accepted");
        assert.lengthOf(harness.dispatched, 0);
        yield* service.retryPendingActions(PROJECT_ID);
        assert.deepStrictEqual(
          harness.dispatched.map(({ kind, input }) => [kind, input.event.commitSha]),
          [["notify_pm", "sha-9"]],
        );

        yield* service.upsertRule({
          ...pushRule,
          actionKind: "notify_pm",
          eventKinds: ["pr_comment"],
        });
        const inline = JSON.stringify({
          repository,
          action: "created",
          pull_request: { number: 7, title: "Review", html_url: "https://github.com/o/r/pull/7" },
          comment: {
            id: 99,
            body: "Please fix",
            path: "src/app.ts",
            html_url: "https://github.com/o/r/pull/7#discussion_r99",
            user: { login: "bob" },
            created_at: "2026-11-22T00:00:00Z",
          },
        });
        assert.strictEqual(
          (yield* deliver(inline, undefined, "pull_request_review_comment")).status,
          "accepted",
        );
        yield* service.retryPendingActions(PROJECT_ID);
        assert.strictEqual(harness.dispatched.at(-1)!.input.event.kind, "pr_comment");
        assert.strictEqual(harness.dispatched.at(-1)!.input.event.path, "src/app.ts");
        assert.deepStrictEqual(yield* deliver(JSON.stringify({ zen: "hi" }), undefined, "ping"), {
          status: "ignored",
        });
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect("leaves a pull request comment to the watch of the thread it would go to", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      yield* Migration0109.pipe(Effect.andThen(Migration0117), Effect.andThen(Migration0118));
      yield* TestClock.adjust(Duration.hours(100));
      const service = yield* RepoMonitorService.RepoMonitorService;
      yield* service.upsertRule({
        ...pushRule,
        eventKinds: ["pr_comment"],
        actionKind: "send_to_thread",
        targetThreadId: ThreadId.make("thread-watching"),
      });
      harness.state.viewers = ["t3-agent"];
      yield* RepoMonitorRuntimeWiring.runRepoMonitorPollCycle();
      // The thread started watching #7 at 11:30; it reads only remarks made after that.
      const startedAt = "2026-11-22T11:30:00.000Z";
      harness.state.pullRequests = [
        {
          url: "https://github.com/o/r/pull/7",
          watch: {
            startedAt,
            headSha: null,
            failedChecks: [],
            passed: false,
            passedChecks: [],
            remarksThrough: startedAt,
            remarkIds: [],
            conflicting: false,
            wakes: 0,
          },
        },
        { url: "https://github.com/o/r/pull/8" },
      ];
      const comment = (number: number, id: number, createdAt = "2026-11-22T11:45:00Z") => {
        const body = JSON.stringify({
          repository,
          action: "created",
          issue: { number, title: "Feature", html_url: "", labels: [], pull_request: {} },
          comment: {
            id,
            body: "Please rename this.",
            html_url: `https://github.com/o/r/pull/${number}#c${id}`,
            user: { login: "bob" },
            created_at: createdAt,
          },
        });
        return RepoMonitorRuntimeWiring.handleRepoMonitorWebhook({
          projectId: PROJECT_ID,
          secret: SECRET,
          headers: { "x-github-event": "issue_comment", "x-hub-signature-256": sign(body) },
          body: new TextEncoder().encode(body),
        }).pipe(
          Effect.flatMap((outcome) => {
            assert.strictEqual(outcome.status, "accepted");
            return service.retryPendingActions(PROJECT_ID);
          }),
          Effect.map((events) => events.map((event) => [event.outcome, event.dispatchedThreadId])),
        );
      };

      assert.deepStrictEqual(yield* comment(7, 1), [["skipped_dedupe", null]]);
      assert.deepStrictEqual(yield* comment(8, 2), [
        ["triggered", ThreadId.make("thread-watching")],
      ]);
      // Posted before the watch started, its webhook arriving after: only the monitor sends it.
      assert.deepStrictEqual(yield* comment(7, 3, "2026-11-22T11:00:00Z"), [
        ["triggered", ThreadId.make("thread-watching")],
      ]);
      assert.deepStrictEqual(
        harness.dispatched.map(({ input }) => input.event.commentId),
        ["2", "3"],
      );
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect(
    "never runs on its own issues while pull requests cannot be listed, and recovers once they can",
    () => {
      const harness = makeHarness();
      const issueBy = (key: string, authorLogin: string): RepoMonitorIssueSnapshot => ({
        key,
        title: `Issue ${key}`,
        stateCategory: "open",
        authorLogin,
        labels: [],
        createdAt: "2026-11-22T00:00:00.000Z",
        updatedAt: "2026-11-22T00:00:00.000Z",
      });
      const poll = (issues: ReadonlyArray<RepoMonitorIssueSnapshot>) => {
        harness.state.issues = [...harness.state.issues, ...issues];
        return RepoMonitorRuntimeWiring.runRepoMonitorPollCycle().pipe(
          Effect.map((triggered) => triggered.map((event) => event.issueKey)),
        );
      };
      return Effect.gen(function* () {
        yield* Migration0109.pipe(Effect.andThen(Migration0117), Effect.andThen(Migration0118));
        yield* TestClock.adjust(Duration.hours(100));
        const service = yield* RepoMonitorService.RepoMonitorService;
        yield* service.upsertRule({
          ...pushRule,
          name: TrimmedNonEmptyString.make("Triage issues"),
          eventKinds: ["issue_opened"],
          actionKind: "notify_pm",
          promptTemplate: TrimmedNonEmptyString.make("Triage {{issueKey}}"),
        });

        // Cold start with the forge identity never resolved: nothing authored may run.
        assert.deepStrictEqual(yield* poll([]), []);
        assert.deepStrictEqual(yield* poll([issueBy("1", "t3-agent"), issueBy("2", "alice")]), []);

        harness.state.viewers = ["t3-agent"];
        assert.deepStrictEqual(yield* poll([issueBy("3", "t3-agent"), issueBy("4", "alice")]), [
          "4",
        ]);

        // Pull requests fail again: the identity seen last still guards issues.
        harness.state.viewers = null;
        assert.deepStrictEqual(yield* poll([issueBy("5", "t3-agent"), issueBy("6", "bob")]), ["6"]);
        assert.deepStrictEqual(
          harness.dispatched.map(({ input }) => input.event.issueKey),
          ["4", "6"],
        );
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect("skips authored webhooks until the forge identity is known", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      yield* Migration0109.pipe(Effect.andThen(Migration0117), Effect.andThen(Migration0118));
      yield* TestClock.adjust(Duration.hours(100));
      const service = yield* RepoMonitorService.RepoMonitorService;
      yield* service.upsertRule({ ...pushRule, actionKind: "notify_pm" });
      yield* RepoMonitorRuntimeWiring.runRepoMonitorPollCycle();

      const body = JSON.stringify({
        repository,
        ref: "refs/heads/main",
        before: "sha-1",
        after: "sha-7",
        sender: { login: "t3-agent" },
      });
      const own = yield* RepoMonitorRuntimeWiring.handleRepoMonitorWebhook({
        projectId: PROJECT_ID,
        secret: SECRET,
        headers: { "x-github-event": "push", "x-hub-signature-256": sign(body) },
        body: new TextEncoder().encode(body),
      });
      assert.deepStrictEqual(
        own.status === "accepted" ? own.events.map((event) => event.outcome) : own.status,
        ["skipped_loop_guard"],
      );
      assert.lengthOf(harness.dispatched, 0);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("serializes concurrent poll and webhook processing for the same project", () =>
    Effect.gen(function* () {
      const trace: string[] = [];
      const pollStarted = yield* Deferred.make<void>();
      const releasePoll = yield* Deferred.make<void>();
      const store = repoMonitorStoreLayer.pipe(
        Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
      );
      const source = RepoMonitorRuntimeWiring.RepoMonitorSnapshotSource.of({
        lastSelfAccountLogins: () => Effect.succeed([]),
        observe: (projectId) =>
          Effect.gen(function* () {
            trace.push("poll:start");
            yield* Deferred.succeed(pollStarted, undefined);
            yield* Deferred.await(releasePoll);
            trace.push("poll:end");
            return {
              snapshot: {
                projectId,
                observedAt: "2026-11-22T00:00:00.000Z",
                branches: [{ name: "main", headSha: "sha-1" }],
                pullRequests: [],
                issues: [],
              },
              selfAccountLogins: [],
            };
          }),
      });
      const baseServiceLayer = Layer.effect(
        RepoMonitorService.RepoMonitorService,
        RepoMonitorService.make({
          snapshotProvider: () => Effect.die("unused"),
          onActionTriggered: () => Effect.sync(() => ({ dispatchedThreadId: null })),
        }),
      ).pipe(Layer.provideMerge(store), Layer.provideMerge(PlatformNodeCrypto.layer));
      const serviceLayer = Layer.effect(
        RepoMonitorService.RepoMonitorService,
        Effect.map(RepoMonitorService.RepoMonitorService, (service) => ({
          ...service,
          ingestWebhookEvent: (input) =>
            Effect.sync(() => {
              trace.push("webhook");
            }).pipe(Effect.flatMap(() => service.ingestWebhookEvent(input))),
        })),
      ).pipe(Layer.provideMerge(baseServiceLayer));
      const testLayer = Layer.mergeAll(
        serviceLayer,
        Layer.succeed(RepoMonitorRuntimeWiring.RepoMonitorSnapshotSource, source),
        repositoryLayer,
      );

      yield* Effect.gen(function* () {
        yield* Migration0109.pipe(Effect.andThen(Migration0117), Effect.andThen(Migration0118));
        yield* TestClock.adjust(Duration.hours(100));
        const repoService = yield* RepoMonitorService.RepoMonitorService;
        yield* repoService.upsertRule({ ...pushRule, actionKind: "notify_pm" });

        const pollFiber = yield* Effect.forkChild(
          RepoMonitorRuntimeWiring.runRepoMonitorPollCycle(),
        );
        yield* Deferred.await(pollStarted);

        const body = JSON.stringify({
          repository,
          ref: "refs/heads/main",
          before: "sha-1",
          after: "sha-2",
        });
        const webhookFiber = yield* Effect.forkChild(
          RepoMonitorRuntimeWiring.handleRepoMonitorWebhook({
            projectId: PROJECT_ID,
            secret: SECRET,
            headers: { "x-github-event": "push", "x-hub-signature-256": sign(body) },
            body: new TextEncoder().encode(body),
          }),
        );
        yield* Effect.yieldNow;
        assert.deepStrictEqual(trace, ["poll:start"]);

        yield* Deferred.succeed(releasePoll, undefined);
        yield* Fiber.join(pollFiber);
        yield* Fiber.join(webhookFiber);
        assert.deepStrictEqual(trace, ["poll:start", "poll:end", "webhook"]);
      }).pipe(Effect.provide(testLayer));
    }),
  );
});
