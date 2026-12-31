import {
  CommandId,
  type EnvironmentId,
  MessageId,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { isProviderAvailable, type ServerProvider } from "@t3tools/contracts/server";
import {
  RepoMonitorError,
  type RepoMonitorEventKind,
  type RepoMonitorEventRecord,
} from "@t3tools/contracts/repoMonitor";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import type {
  RepoMonitorBranchSnapshot,
  RepoMonitorCandidateEvent,
  RepoMonitorIssueSnapshot,
  RepoMonitorPullRequestSnapshot,
  RepoMonitorSnapshot,
} from "@t3tools/shared/repoMonitorEval.core";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { Workflows } from "../workflows/Workflows.ts";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as IssueService from "../issue/IssueService.ts";
import * as MetaProjectService from "../metaProject/MetaProjectService.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { watchDeliversRemarkAt } from "../orchestration-v2/pullRequestWatch.core.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as PmStore from "../pm/PmStore.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { advertisedModel, withWorkspaceModels } from "../provider/providerModels.core.ts";
import {
  resolveRepoMonitorPmTarget,
  repoMonitorWebhookRepositoryMatches,
  type RepoMonitorPmCandidate,
} from "./repoMonitorDispatch.core.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as WebPushService from "../push/WebPushService.ts";
import { verifyWebhookSignature } from "../scheduledTasks/webhookVerification.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BranchHeadProber from "./BranchHeadProber.ts";
import {
  type RepoMonitorActionDispatcher,
  type RepoMonitorActionDispatchInput,
  type RepoMonitorActionDispatchResult,
  RepoMonitorService,
  make as makeRepoMonitorService,
} from "./RepoMonitorService.ts";
import { RepoMonitorStore } from "./RepoMonitorStore.ts";

const PULL_REQUEST_LIMIT = 100;
const ISSUE_LIMIT = 100;

const projectLocks = new Map<ProjectId, Semaphore.Semaphore>();
const withProjectLock = <A, E, R>(
  projectId: ProjectId,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> => {
  let lock = projectLocks.get(projectId);
  if (lock === undefined) {
    lock = Semaphore.makeUnsafe(1);
    projectLocks.set(projectId, lock);
  }
  return lock.withPermits(1)(effect);
};

export interface RepoMonitorObservation {
  readonly snapshot: RepoMonitorSnapshot;
  /**
   * Accounts this environment acts as on the forge, so its own pushes and comments never retrigger it.
   * null until the forge has named them once; the guard then skips every authored event.
   */
  readonly selfAccountLogins: ReadonlyArray<string> | null;
}

/** Reads a project's repository as the monitor sees it. */
export class RepoMonitorSnapshotSource extends Context.Service<
  RepoMonitorSnapshotSource,
  {
    readonly observe: (
      projectId: ProjectId,
    ) => Effect.Effect<RepoMonitorObservation, RepoMonitorError>;
    /** The forge accounts the last observation saw, for webhooks that carry no viewer. */
    readonly lastSelfAccountLogins: (
      projectId: ProjectId,
    ) => Effect.Effect<ReadonlyArray<string> | null>;
  }
>()("t3/repoMonitor/RepoMonitorRuntimeWiring/RepoMonitorSnapshotSource") {}

export interface RepoMonitorSnapshotPorts {
  readonly workspaceRoot: (projectId: ProjectId) => Effect.Effect<string | null, RepoMonitorError>;
  readonly branches: (
    cwd: string,
  ) => Effect.Effect<ReadonlyArray<RepoMonitorBranchSnapshot>, RepoMonitorError>;
  readonly pullRequests: (projectId: ProjectId) => Effect.Effect<
    {
      readonly entries: ReadonlyArray<RepoMonitorPullRequestSnapshot>;
      readonly viewers: ReadonlyArray<string>;
    },
    RepoMonitorError
  >;
  readonly issues: (
    projectId: ProjectId,
  ) => Effect.Effect<ReadonlyArray<RepoMonitorIssueSnapshot>, RepoMonitorError>;
}

export const makeSnapshotSource = (ports: RepoMonitorSnapshotPorts) => {
  const selfLogins = new Map<ProjectId, ReadonlyArray<string>>();
  return RepoMonitorSnapshotSource.of({
    lastSelfAccountLogins: Effect.fn("RepoMonitorSnapshotSource.lastSelfAccountLogins")(
      (projectId: ProjectId) => Effect.sync(() => selfLogins.get(projectId) ?? null),
    ),
    observe: Effect.fn("RepoMonitorSnapshotSource.observe")(function* (projectId) {
      const cwd = yield* ports.workspaceRoot(projectId);
      if (cwd === null) {
        return yield* new RepoMonitorError({ message: `Project ${projectId} was not found.` });
      }
      // The cursor only ever adds what it has seen, so a listing that fails this poll loses
      // nothing: its entries show up as new once it answers again. Authored entries seen before
      // any viewer is known are skipped by the guard, not deferred.
      const forgeDown = (what: string) => (error: RepoMonitorError) =>
        Effect.logWarning(`repo monitor could not list ${what}`, { projectId, error });
      const [branches, pullRequests, issues] = yield* Effect.all(
        [
          ports.branches(cwd),
          ports
            .pullRequests(projectId)
            .pipe(
              Effect.catch((error) =>
                forgeDown("pull requests")(error).pipe(Effect.as({ entries: [], viewers: [] })),
              ),
            ),
          ports
            .issues(projectId)
            .pipe(Effect.catch((error) => forgeDown("issues")(error).pipe(Effect.as([])))),
        ],
        { concurrency: "unbounded" },
      );
      if (pullRequests.viewers.length > 0) selfLogins.set(projectId, pullRequests.viewers);
      return {
        snapshot: {
          projectId,
          observedAt: DateTime.formatIso(yield* DateTime.now),
          branches,
          pullRequests: pullRequests.entries,
          issues,
        },
        selfAccountLogins: selfLogins.get(projectId) ?? null,
      };
    }),
  });
};

const toRepoMonitorError = (message: string) => (cause: unknown) =>
  new RepoMonitorError({ message, cause });

export const snapshotSourceLayer = Layer.effect(
  RepoMonitorSnapshotSource,
  Effect.gen(function* () {
    const projects = yield* ProjectStore.ProjectStoreV2;
    const prober = yield* BranchHeadProber.BranchHeadProber;
    const pullRequests = yield* PullRequestService.PullRequestService;
    const issues = yield* IssueService.IssueService;
    return makeSnapshotSource({
      workspaceRoot: (projectId) =>
        projects
          .get(projectId)
          .pipe(
            Effect.map(Option.match({ onNone: () => null, onSome: (row) => row.workspaceRoot })),
            Effect.mapError(toRepoMonitorError(`Could not read project ${projectId}.`)),
          ),
      branches: (cwd) => prober.probeHeads({ cwd }),
      pullRequests: (projectId) =>
        pullRequests.list({ projectId, state: "all", limit: PULL_REQUEST_LIMIT }).pipe(
          Effect.map((listed) => ({
            viewers: Object.values(listed.viewers),
            entries: listed.entries.map((entry): RepoMonitorPullRequestSnapshot => ({
              number: entry.number,
              title: entry.title,
              url: entry.url,
              state: entry.state,
              headBranch: entry.headBranch,
              baseBranch: entry.baseBranch,
              authorLogin: entry.author?.login ?? null,
              isBot: entry.author?.isBot ?? false,
              labels: entry.labels.map((label) => label.name),
              createdAt: entry.createdAt,
              updatedAt: entry.updatedAt,
            })),
          })),
          Effect.mapError(toRepoMonitorError("Could not list pull requests.")),
        ),
      issues: (projectId) =>
        issues.list({ projectId, state: "open", limit: ISSUE_LIMIT }).pipe(
          Effect.map((listed) =>
            listed.entries.map((entry): RepoMonitorIssueSnapshot => ({
              key: entry.key,
              title: entry.title,
              url: entry.url,
              stateCategory: entry.state.category,
              authorLogin: entry.author?.login ?? null,
              isBot: entry.author?.isBot ?? false,
              labels: entry.labels.map((label) => label.name),
              createdAt: entry.createdAt,
              updatedAt: entry.updatedAt,
            })),
          ),
          Effect.mapError(toRepoMonitorError("Could not list issues.")),
        ),
    });
  }),
);

export interface RepoMonitorDispatchPorts {
  /** The PM thread the finding was queued to, or null when only a push notification went out. */
  readonly notifyPm: (
    input: RepoMonitorActionDispatchInput,
  ) => Effect.Effect<ThreadId | null, RepoMonitorError>;
  readonly launchThread: (
    input: RepoMonitorActionDispatchInput,
  ) => Effect.Effect<ThreadId, RepoMonitorError>;
  readonly sendToThread: (
    input: RepoMonitorActionDispatchInput & { readonly threadId: ThreadId },
  ) => Effect.Effect<void, RepoMonitorError>;
  readonly threadPullRequests: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<Pick<ThreadPullRequestLink, "url" | "watch">>, RepoMonitorError>;
}

export const withWorkflowDelivery =
  (
    dispatch: RepoMonitorActionDispatcher,
    deliver: Workflows["Service"]["repoOpened"],
  ): RepoMonitorActionDispatcher =>
  (input) => {
    const { kind, url } = input.event;
    if ((kind !== "issue_opened" && kind !== "pr_opened") || !url) return dispatch(input);
    return deliver({ kind, url, projectId: input.rule.projectId }).pipe(
      Effect.mapError(
        (cause) =>
          new RepoMonitorError({
            message: "Workflow delivery failed",
            ruleId: input.rule.id,
            cause,
          }),
      ),
      Effect.andThen(dispatch(input)),
    );
  };

export const makeActionDispatcher =
  (ports: RepoMonitorDispatchPorts): RepoMonitorActionDispatcher =>
  (input) => {
    switch (input.rule.actionKind) {
      case "notify_pm":
        return ports
          .notifyPm(input)
          .pipe(Effect.map((dispatchedThreadId) => ({ dispatchedThreadId })));
      case "launch_thread":
        return ports
          .launchThread(input)
          .pipe(Effect.map((dispatchedThreadId) => ({ dispatchedThreadId })));
      case "send_to_thread": {
        const threadId = input.rule.targetThreadId;
        if (threadId == null) {
          return Effect.fail(
            new RepoMonitorError({
              message: `Rule "${input.rule.name}" sends to a thread but names none.`,
              ruleId: input.rule.id,
            }),
          );
        }
        const remarkUrl = input.event.kind === "pr_comment" ? input.event.url : null;
        return (
          remarkUrl === null
            ? Effect.succeed(false)
            : ports
                .threadPullRequests(threadId)
                .pipe(
                  Effect.map((links) =>
                    watchDeliversRemarkAt(links, remarkUrl, input.event.occurredAt),
                  ),
                )
        ).pipe(
          Effect.flatMap(
            (delivered): Effect.Effect<RepoMonitorActionDispatchResult, RepoMonitorError> =>
              delivered
                ? Effect.succeed({ dispatchedThreadId: null, deliveredByWatch: true })
                : ports
                    .sendToThread({ ...input, threadId })
                    .pipe(Effect.as({ dispatchedThreadId: threadId })),
          ),
        );
      }
    }
  };

/** The same dedupe key replays the same command, so a retried poll cannot start two threads. */
const commandIdFor = (input: RepoMonitorActionDispatchInput) =>
  CommandId.make(`repo-monitor:${input.dedupeKey}`);
const messageIdFor = (input: RepoMonitorActionDispatchInput) =>
  MessageId.make(`repo-monitor-message:${input.dedupeKey}`);

export interface RepoMonitorPmNotifyDeps {
  readonly hereEnvironmentId: EnvironmentId;
  readonly metaProjects: Pick<
    MetaProjectService.MetaProjectService["Service"],
    "findByMemberProject"
  >;
  readonly pmStore: Pick<PmStore.PmStore["Service"], "listPmThreadsByMetaProject">;
  readonly threads: Pick<
    ThreadManagementService.ThreadManagementServiceShape,
    "getThreadRecords" | "sendToThread" | "getAcceptedSend"
  >;
  readonly push: Pick<WebPushService.WebPushService["Service"], "notifyEvent">;
}

/** Queues only to an unambiguous local PM within the rule's runtime-mode ceiling. */
export const makeNotifyPm = (
  deps: RepoMonitorPmNotifyDeps,
): RepoMonitorDispatchPorts["notifyPm"] => {
  const findPmThread = Effect.fn("RepoMonitorDispatch.findPmThread")(function* (
    input: RepoMonitorActionDispatchInput,
  ) {
    const metaProjects = yield* deps.metaProjects.findByMemberProject({
      environmentId: deps.hereEnvironmentId,
      projectId: input.rule.projectId,
    });
    const candidates: RepoMonitorPmCandidate[] = [];
    for (const metaProject of metaProjects) {
      for (const link of metaProject.threadLinks) {
        if (link.role === "pm" && link.environmentId !== deps.hereEnvironmentId) {
          candidates.push({
            metaProjectId: metaProject.id,
            environmentId: link.environmentId,
            threadId: link.threadId,
            thread: null,
          });
        }
      }
      for (const config of yield* deps.pmStore.listPmThreadsByMetaProject(metaProject.id)) {
        if (config.role !== "pm") continue;
        const thread = yield* deps.threads.getThreadRecords(config.threadId, []).pipe(
          Effect.map((records) => records.thread),
          Effect.orElseSucceed(() => null),
        );
        candidates.push({
          metaProjectId: metaProject.id,
          environmentId: deps.hereEnvironmentId,
          threadId: config.threadId,
          thread,
        });
      }
    }
    const resolution = resolveRepoMonitorPmTarget({
      metaProjects,
      candidates,
      hereEnvironmentId: deps.hereEnvironmentId,
      targetThreadId: input.rule.targetThreadId,
      runtimeMode: input.rule.runtimeMode,
    });
    if (resolution.target === undefined) {
      yield* Effect.logWarning("repo monitor PM delivery rejected; push only", {
        ruleId: input.rule.id,
        projectId: input.rule.projectId,
        reason: resolution.reason,
      });
      return null;
    }
    return resolution.target;
  });

  return Effect.fn("RepoMonitorDispatch.notifyPm")(function* (input) {
    const annotations = { ruleId: input.rule.id, projectId: input.rule.projectId };
    const accepted = yield* deps.threads
      .getAcceptedSend({
        commandId: commandIdFor(input),
        messageId: messageIdFor(input),
        ...(input.rule.targetThreadId == null ? {} : { threadId: input.rule.targetThreadId }),
      })
      .pipe(Effect.mapError(toRepoMonitorError("Could not recover the accepted PM send.")));
    if (accepted !== null) return accepted.threadId;
    const pmThread = yield* findPmThread(input).pipe(
      Effect.catch((error) =>
        Effect.logWarning("repo monitor could not look up the PM thread", {
          ...annotations,
          error,
        }).pipe(Effect.as(null)),
      ),
    );
    if (pmThread === null) {
      yield* Effect.logDebug("repo monitor found no active PM thread; push only", annotations);
    }
    // The send replays by command id; the push does not, so it goes second.
    const deliveredThreadId =
      pmThread === null
        ? null
        : yield* deps.threads
            .sendToThread({
              projectId: pmThread.projectId,
              commandId: commandIdFor(input),
              threadId: pmThread.threadId,
              messageId: messageIdFor(input),
              text: input.renderedPrompt,
              attachments: [],
              mode: "queue",
              createdBy: "system",
              creationSource: "server",
            })
            .pipe(
              Effect.as(pmThread.threadId),
              Effect.catch((error) =>
                Effect.logWarning("repo monitor could not reach the PM thread; push only", {
                  ...annotations,
                  threadId: pmThread.threadId,
                  error,
                }).pipe(Effect.as(null)),
              ),
            );
    const pushed = deps.push
      .notifyEvent({
        kind: "repo_monitor_triggered",
        projectId: input.rule.projectId,
        monitorRuleName: input.rule.name,
        findingSummary: input.event.title,
        occurredAt: DateTime.formatIso(yield* DateTime.now),
      })
      .pipe(
        Effect.mapError(toRepoMonitorError("Could not notify.")),
        Effect.flatMap((report) =>
          report.deliveredCount > 0
            ? Effect.void
            : Effect.fail(
                new RepoMonitorError({ message: "Could not notify: no push delivery succeeded." }),
              ),
        ),
      );
    // Once the PM thread holds the finding, a failed push must not drop the event record.
    yield* deliveredThreadId === null
      ? pushed
      : pushed.pipe(
          Effect.catch((error) =>
            Effect.logWarning("repo monitor push notification failed", { ...annotations, error }),
          ),
        );
    return deliveredThreadId;
  });
};

export interface RepoMonitorLaunchDeps {
  readonly projects: Pick<ProjectStore.ProjectStoreV2["Service"], "get">;
  readonly settings: Pick<ServerSettings.ServerSettingsService["Service"], "getSettings">;
  readonly providers: Pick<
    ProviderRegistry.ProviderRegistry["Service"],
    "getProviders" | "refreshWorkspaceSnapshot"
  >;
  readonly threadLaunch: Pick<
    ThreadLaunchService.ThreadLaunchService["Service"],
    "launch" | "getAcceptedLaunch"
  >;
}

/**
 * Launches the rule's thread in the project folder on the rule's model, or on the project's
 * resolved default when the rule has none. ThreadLaunchService rejects a disabled instance.
 */
export const makeLaunchThread = (
  deps: RepoMonitorLaunchDeps,
): RepoMonitorDispatchPorts["launchThread"] =>
  Effect.fn("RepoMonitorDispatch.launchThread")(function* (input) {
    const acceptedThreadId = yield* deps.threadLaunch
      .getAcceptedLaunch({
        initialMessageId: messageIdFor(input),
        projectId: input.rule.projectId,
        commandId: commandIdFor(input),
      })
      .pipe(Effect.mapError(toRepoMonitorError("Could not recover the rule's accepted launch.")));
    if (acceptedThreadId !== null) return acceptedThreadId;
    const project = Option.getOrNull(
      yield* deps.projects
        .get(input.rule.projectId)
        .pipe(Effect.mapError(toRepoMonitorError("Could not read the rule's project."))),
    );
    if (project === null) {
      return yield* new RepoMonitorError({
        message: `Project ${input.rule.projectId} was not found.`,
        ruleId: input.rule.id,
      });
    }
    const explicit = input.rule.modelSelection;
    if (explicit !== undefined) {
      const { instanceId, model } = explicit;
      const cwd = project.workspaceRoot;
      // Unlike MCP, an empty model list never authorizes an arbitrary name here.
      const rejection = (providers: ReadonlyArray<ServerProvider>) => {
        // The project folder's own provider config can add models only its snapshot lists.
        const provider = withWorkspaceModels(providers, cwd).find(
          (candidate) => candidate.instanceId === instanceId,
        );
        if (provider === undefined || !provider.enabled || !isProviderAvailable(provider)) {
          return {
            rescan: false,
            message: `Provider instance ${instanceId} cannot run in this environment.`,
          };
        }
        return advertisedModel(provider, model) === undefined
          ? {
              rescan: true,
              message: `Model ${model} is not available on provider instance ${instanceId}.`,
            }
          : undefined;
      };
      const cached = rejection(yield* deps.providers.getProviders);
      // Only a missing model is worth a rescan; the rescanned list then decides alone.
      const rejected = cached?.rescan
        ? rejection(
            yield* deps.providers
              .refreshWorkspaceSnapshot({ instanceId, cwd })
              .pipe(Effect.mapError(toRepoMonitorError("Could not refresh the rule's provider."))),
          )
        : cached;
      if (rejected !== undefined) {
        return yield* new RepoMonitorError({ message: rejected.message, ruleId: input.rule.id });
      }
    }
    const settings = yield* deps.settings.getSettings.pipe(
      Effect.mapError(toRepoMonitorError("Could not read server settings.")),
    );
    const modelSelection =
      explicit ??
      resolveProjectSettings(settings, input.rule.projectId, project).settings
        .defaultModelSelection;
    if (modelSelection === null) {
      return yield* new RepoMonitorError({
        message: `Project ${input.rule.projectId} has no default model to launch a thread with.`,
        ruleId: input.rule.id,
      });
    }
    const launched = yield* deps.threadLaunch
      .launch({
        commandId: commandIdFor(input),
        projectId: input.rule.projectId,
        title: input.rule.name,
        modelSelection,
        runtimeMode: input.rule.runtimeMode ?? "approval-required",
        interactionMode: "default",
        workspaceStrategy: { type: "root" },
        initialMessage: {
          messageId: messageIdFor(input),
          text: input.renderedPrompt,
          attachments: [],
        },
        createdBy: "system",
        creationSource: "server",
      })
      .pipe(Effect.mapError(toRepoMonitorError("Could not launch the rule's thread.")));
    return launched.threadId;
  });

const dispatchPortsLive = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  return {
    notifyPm: makeNotifyPm({
      hereEnvironmentId: yield* ServerEnvironment.ServerEnvironment.pipe(
        Effect.flatMap((environment) => environment.getEnvironmentId),
      ),
      metaProjects: yield* MetaProjectService.MetaProjectService,
      pmStore: yield* PmStore.PmStore,
      threads: threadManagement,
      push: yield* WebPushService.WebPushService,
    }),
    launchThread: makeLaunchThread({
      projects: yield* ProjectStore.ProjectStoreV2,
      settings: yield* ServerSettings.ServerSettingsService,
      providers: yield* ProviderRegistry.ProviderRegistry,
      threadLaunch: yield* ThreadLaunchService.ThreadLaunchService,
    }),
    sendToThread: (input) =>
      threadManagement
        .sendToThread({
          projectId: input.rule.projectId,
          commandId: commandIdFor(input),
          threadId: input.threadId,
          messageId: messageIdFor(input),
          text: input.renderedPrompt,
          attachments: [],
          mode: "queue",
          createdBy: "system",
          creationSource: "server",
        })
        .pipe(Effect.asVoid, Effect.mapError(toRepoMonitorError("Could not send to the thread."))),
    threadPullRequests: (threadId) =>
      orchestrator.getThreadShell(threadId).pipe(
        Effect.map((thread) => thread?.pullRequests ?? []),
        Effect.mapError(toRepoMonitorError("Could not read the thread.")),
      ),
  } satisfies RepoMonitorDispatchPorts;
});

/**
 * `RepoMonitorService` with real git, forge and thread wiring. Provide
 * `snapshotSourceLayer` (or a test source) alongside; the loop reads it too.
 */
export const layer = Layer.effect(
  RepoMonitorService,
  Effect.gen(function* () {
    const source = yield* RepoMonitorSnapshotSource;
    const ports = yield* dispatchPortsLive;
    const workflows = yield* Workflows;
    const dispatch = makeActionDispatcher(ports);
    const pmStore = yield* PmStore.PmStore;
    return yield* makeRepoMonitorService({
      snapshotProvider: (projectId) =>
        source.observe(projectId).pipe(Effect.map((observed) => observed.snapshot)),
      onActionTriggered: withWorkflowDelivery(dispatch, workflows.repoOpened),
      getGlobalKillSwitch: pmStore.getGlobalKillSwitch.pipe(
        Effect.mapError(toRepoMonitorError("Could not read global kill switch.")),
      ),
    });
  }),
);

/** One pass over every project with an enabled rule, one project at a time. */
export const runRepoMonitorPollCycle = Effect.fn("RepoMonitorRuntimeWiring.pollCycle")(
  function* () {
    const store = yield* RepoMonitorStore;
    const service = yield* RepoMonitorService;
    const source = yield* RepoMonitorSnapshotSource;
    const rules = yield* store.listRules();
    const projectIds = [
      ...new Set([
        ...rules.filter((r) => r.enabled).map((r) => r.projectId),
        ...(yield* store.listPendingProjectIds),
      ]),
    ];
    const triggered: RepoMonitorEventRecord[] = [];
    for (const projectId of projectIds) {
      yield* withProjectLock(
        projectId,
        source.observe(projectId).pipe(
          Effect.matchEffect({
            onSuccess: (observed) =>
              service.pollProject(
                {
                  projectId,
                  snapshot: observed.snapshot,
                  selfAccountLogins: observed.selfAccountLogins,
                },
                { deferDelivery: true },
              ),
            onFailure: (error) =>
              Effect.logWarning("repo monitor observation failed; retrying retained actions", {
                projectId,
                error,
              }).pipe(Effect.as({ triggeredEvents: [] })),
          }),
        ),
      ).pipe(
        Effect.flatMap((result) =>
          service
            .retryPendingActions(projectId)
            .pipe(Effect.map((delivered) => [...result.triggeredEvents, ...delivered])),
        ),
        Effect.tap((delivered) => Effect.sync(() => triggered.push(...delivered))),
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) => Effect.logWarning("repo monitor poll failed", { projectId, cause }),
        ),
      );
    }
    return triggered;
  },
  Effect.catchCauseIf(
    (cause) => !Cause.hasInterruptsOnly(cause),
    (cause) =>
      Effect.logWarning("repo monitor could not list its rules", { cause }).pipe(
        Effect.as<ReadonlyArray<RepoMonitorEventRecord>>([]),
      ),
  ),
);

/** Mount point for the server: polls every `interval` until the enclosing scope closes. */
export const startRepoMonitorLoop = (interval: Duration.Input) =>
  Effect.forkScoped(runRepoMonitorPollCycle().pipe(Effect.repeat(Schedule.spaced(interval))));

const GitHubActor = Schema.Struct({ login: Schema.String, type: Schema.optional(Schema.String) });
const GitHubLabel = Schema.Struct({ name: Schema.String });
const GitHubIssueFields = {
  number: Schema.Number,
  title: Schema.String,
  body: Schema.optional(Schema.NullOr(Schema.String)),
  html_url: Schema.String,
  user: Schema.optional(Schema.NullOr(GitHubActor)),
  labels: Schema.optional(Schema.Array(GitHubLabel)),
  updated_at: Schema.optional(Schema.String),
};

const GitHubPush = Schema.Struct({
  ref: Schema.String,
  before: Schema.optional(Schema.String),
  after: Schema.String,
  compare: Schema.optional(Schema.String),
  deleted: Schema.optional(Schema.Boolean),
  head_commit: Schema.optional(
    Schema.NullOr(
      Schema.Struct({ message: Schema.String, timestamp: Schema.optional(Schema.String) }),
    ),
  ),
  sender: Schema.optional(GitHubActor),
});
const GitHubPullRequest = Schema.Struct({
  action: Schema.String,
  pull_request: Schema.Struct({
    ...GitHubIssueFields,
    merged: Schema.optional(Schema.Boolean),
    head: Schema.Struct({ ref: Schema.String }),
    base: Schema.Struct({ ref: Schema.String }),
  }),
});
const GitHubIssues = Schema.Struct({
  action: Schema.String,
  issue: Schema.Struct(GitHubIssueFields),
});
const GitHubComment = Schema.Struct({
  id: Schema.Number,
  body: Schema.String,
  html_url: Schema.String,
  user: Schema.optional(Schema.NullOr(GitHubActor)),
  created_at: Schema.String,
  path: Schema.optional(Schema.String),
});
const GitHubReviewComment = Schema.Struct({
  action: Schema.String,
  pull_request: Schema.Struct(GitHubIssueFields),
  comment: GitHubComment,
});
const GitHubIssueComment = Schema.Struct({
  action: Schema.String,
  issue: Schema.Struct({ ...GitHubIssueFields, pull_request: Schema.optional(Schema.Unknown) }),
  comment: GitHubComment,
});
const decodeWebhookRepository = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      repository: Schema.Struct({ full_name: Schema.String, html_url: Schema.String }),
    }),
  ),
);
const decodePush = Schema.decodeUnknownOption(Schema.fromJsonString(GitHubPush));
const decodePullRequest = Schema.decodeUnknownOption(Schema.fromJsonString(GitHubPullRequest));
const decodeIssues = Schema.decodeUnknownOption(Schema.fromJsonString(GitHubIssues));
const decodeReviewComment = Schema.decodeUnknownOption(Schema.fromJsonString(GitHubReviewComment));
const decodeIssueComment = Schema.decodeUnknownOption(Schema.fromJsonString(GitHubIssueComment));

const emptyEvent = (
  kind: RepoMonitorEventKind,
  projectId: ProjectId,
  occurredAt: string,
): RepoMonitorCandidateEvent => ({
  kind,
  projectId,
  title: "",
  body: "",
  authorLogin: null,
  isBot: false,
  labels: [],
  branch: null,
  headBranch: null,
  baseBranch: null,
  previousCommitSha: null,
  commitSha: null,
  pullRequestNumber: null,
  issueKey: null,
  commentId: null,
  path: null,
  url: null,
  occurredAt,
});

const actorFields = (actor: typeof GitHubActor.Type | null | undefined) => ({
  authorLogin: actor?.login ?? null,
  isBot: actor?.type === "Bot",
});

/** The monitor event a GitHub delivery stands for, or null for deliveries it does not watch. */
export function parseGitHubWebhookEvent(input: {
  readonly projectId: ProjectId;
  readonly githubEvent: string;
  readonly body: string;
  readonly receivedAt: string;
}): RepoMonitorCandidateEvent | null {
  const { projectId, receivedAt } = input;
  switch (input.githubEvent) {
    case "push": {
      const push = Option.getOrNull(decodePush(input.body));
      if (push === null || push.deleted === true || !push.ref.startsWith("refs/heads/"))
        return null;
      const branch = push.ref.slice("refs/heads/".length);
      return {
        ...emptyEvent("branch_push", projectId, push.head_commit?.timestamp ?? receivedAt),
        ...actorFields(push.sender),
        title: push.head_commit?.message.split("\n")[0] ?? `Push to ${branch}`,
        body: push.head_commit?.message ?? "",
        branch,
        headBranch: branch,
        // A new branch's `before` is all zeros: there was no previous head.
        previousCommitSha:
          push.before === undefined || /^0+$/.test(push.before) ? null : push.before,
        commitSha: push.after,
        url: push.compare ?? null,
      };
    }
    case "pull_request": {
      const delivery = Option.getOrNull(decodePullRequest(input.body));
      if (delivery === null) return null;
      const pr = delivery.pull_request;
      const kind =
        delivery.action === "opened"
          ? "pr_opened"
          : delivery.action === "closed" && pr.merged === true
            ? "pr_merged"
            : null;
      if (kind === null) return null;
      return {
        ...emptyEvent(kind, projectId, pr.updated_at ?? receivedAt),
        ...actorFields(pr.user),
        title: pr.title,
        body: pr.body ?? "",
        labels: (pr.labels ?? []).map((label) => label.name),
        // Same fields the poll derives, so both paths build one dedupe key for one PR event.
        branch: kind === "pr_merged" ? pr.base.ref : pr.head.ref,
        headBranch: pr.head.ref,
        baseBranch: pr.base.ref,
        pullRequestNumber: pr.number,
        url: pr.html_url,
      };
    }
    case "issues": {
      const delivery = Option.getOrNull(decodeIssues(input.body));
      if (delivery === null || delivery.action !== "opened") return null;
      const issue = delivery.issue;
      return {
        ...emptyEvent("issue_opened", projectId, issue.updated_at ?? receivedAt),
        ...actorFields(issue.user),
        title: issue.title,
        body: issue.body ?? "",
        labels: (issue.labels ?? []).map((label) => label.name),
        issueKey: String(issue.number),
        url: issue.html_url,
      };
    }
    case "pull_request_review_comment":
    case "issue_comment": {
      const review = input.githubEvent === "pull_request_review_comment";
      const parsedReview = review ? Option.getOrNull(decodeReviewComment(input.body)) : null;
      const delivery = review
        ? parsedReview === null
          ? null
          : { ...parsedReview, issue: { ...parsedReview.pull_request, pull_request: {} } }
        : Option.getOrNull(decodeIssueComment(input.body));
      if (delivery === null || delivery.action !== "created") return null;
      const { issue, comment } = delivery;
      const onPullRequest = issue.pull_request !== undefined;
      return {
        ...emptyEvent(
          onPullRequest ? "pr_comment" : "issue_comment",
          projectId,
          comment.created_at,
        ),
        ...actorFields(comment.user),
        title: issue.title,
        body: comment.body,
        labels: (issue.labels ?? []).map((label) => label.name),
        pullRequestNumber: onPullRequest ? issue.number : null,
        issueKey: onPullRequest ? null : String(issue.number),
        commentId: String(comment.id),
        path: comment.path ?? null,
        url: comment.html_url,
      };
    }
    default:
      return null;
  }
}

const GITHUB_SIGNATURE = {
  header: "x-hub-signature-256",
  encoding: "hex",
  prefix: "sha256=",
} as const;

export type RepoMonitorWebhookOutcome =
  | { readonly status: "unauthorized" }
  | { readonly status: "forbidden" }
  | { readonly status: "ignored" }
  | { readonly status: "accepted"; readonly events: ReadonlyArray<RepoMonitorEventRecord> };

/**
 * Handles one GitHub webhook delivery for a project. Headers are lowercased; the body is
 * the raw bytes the signature covers. A delivery with no valid signature changes nothing.
 */
export const handleRepoMonitorWebhook = Effect.fn("RepoMonitorRuntimeWiring.handleWebhook")(
  function* (request: {
    readonly projectId: ProjectId;
    readonly secret: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly body: Uint8Array;
  }) {
    const verified = yield* verifyWebhookSignature({
      signature: GITHUB_SIGNATURE,
      secret: request.secret,
      headers: request.headers,
      body: request.body,
    });
    if (!verified) return { status: "unauthorized" } satisfies RepoMonitorWebhookOutcome;

    const body = new TextDecoder().decode(request.body);
    const event = parseGitHubWebhookEvent({
      projectId: request.projectId,
      githubEvent: request.headers["x-github-event"] ?? "",
      body,
      receivedAt: DateTime.formatIso(yield* DateTime.now),
    });
    if (event === null) return { status: "ignored" } satisfies RepoMonitorWebhookOutcome;

    const repositoryPayload = Option.getOrNull(decodeWebhookRepository(body));
    const projects = yield* ProjectStore.ProjectStoreV2;
    const identities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
    const project = yield* projects
      .get(request.projectId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    const identity = Option.isSome(project)
      ? yield* identities.resolve(project.value.workspaceRoot)
      : null;
    if (repositoryPayload === null || identity === null)
      return { status: "forbidden" } satisfies RepoMonitorWebhookOutcome;
    const repository = repositoryPayload.repository;
    if (
      !repoMonitorWebhookRepositoryMatches(
        repository.html_url,
        repository.full_name,
        identity.canonicalKey,
      )
    ) {
      return { status: "forbidden" } satisfies RepoMonitorWebhookOutcome;
    }
    const service = yield* RepoMonitorService;
    const source = yield* RepoMonitorSnapshotSource;
    const events = yield* withProjectLock(
      request.projectId,
      Effect.gen(function* () {
        return yield* service.ingestWebhookEvent({
          projectId: request.projectId,
          event,
          selfAccountLogins: yield* source.lastSelfAccountLogins(request.projectId),
        });
      }),
    );
    return { status: "accepted", events } satisfies RepoMonitorWebhookOutcome;
  },
);
