import {
  type AgentWorklogEntry,
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  type AuthSessionState,
  EnvironmentId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ProviderDriverKind,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
  WorklogEntryId,
  WorklogError,
  WS_METHODS,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import {
  generateWorklogIcalFeed,
  worklogEntriesToIcalEvents,
} from "@t3tools/shared/icalGenerator.core";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import { AVAILABLE_CONNECTION_STATE, PrimaryConnectionTarget } from "../connection/model.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import { RpcPermissionGuard } from "../rpc/client.ts";
import type { RpcSession } from "../rpc/session.ts";
import { runAtomCommand } from "./runtime.ts";

const grantedSession: AuthSessionState = {
  authenticated: true,
  auth: {
    policy: "remote-reachable",
    bootstrapMethods: [],
    sessionMethods: [],
    sessionCookieName: "test",
  },
  scopes: [AuthOrchestrationOperateScope, AuthAccessWriteScope],
  permissions: [AuthOrchestrationOperateScope, AuthAccessWriteScope],
};

const sessionsAtom = Atom.family((_id: EnvironmentId) =>
  Atom.make<AsyncResult.AsyncResult<AuthSessionState, string>>(AsyncResult.success(grantedSession)),
);

vi.mock("./session.ts", () => ({
  createEnvironmentSessionAtoms: () => ({ sessionStateAtom: sessionsAtom }),
}));
import {
  buildWorklogWindowRange,
  createWorklogEnvironmentAtoms,
  deriveWorklogProviderOptions,
  isWorklogHistoryEmpty,
  mergeEnvironmentWorklogs,
  resolveWorklogBackfillEnvironmentIds,
  runWorklogBackfill,
  shiftWorklogAnchorMs,
} from "./worklog.ts";

function makeWorklogEntry(
  overrides: Partial<AgentWorklogEntry> & { readonly id: string },
): AgentWorklogEntry {
  return {
    source: "t3_run",
    environmentId: EnvironmentId.make("env-1"),
    projectId: ProjectId.make("proj-1"),
    projectTitle: TrimmedNonEmptyString.make("T3 Code"),
    threadId: ThreadId.make(`thread-${overrides.id}`),
    runId: RunId.make(`run-${overrides.id}`),
    threadRole: "worker",
    provider: ProviderDriverKind.make("codex"),
    title: TrimmedNonEmptyString.make(`Task ${overrides.id}`),
    status: "completed",
    startedAt: "2026-11-22T01:00:00.000Z",
    endedAt: "2026-11-22T02:00:00.000Z",
    durationMs: NonNegativeInt.make(3_600_000),
    turnCount: PositiveInt.make(2),
    stats: {
      changedFilesCount: NonNegativeInt.make(2),
      commandsCount: NonNegativeInt.make(3),
      inputTokens: NonNegativeInt.make(4000),
      outputTokens: NonNegativeInt.make(1000),
      cachedTokens: NonNegativeInt.make(1500),
      estimatedCostUsd: 0.1,
    },
    ...overrides,
  };
}

describe("client-runtime worklog state", () => {
  it("merges entries across multiple environments, deduplicates overlapping imported CLI runs, and computes daily layout & stats", () => {
    const hubEntry = makeWorklogEntry({
      id: WorklogEntryId.make("wl-hub-1"),
      environmentId: EnvironmentId.make("env-hub"),
      provider: ProviderDriverKind.make("codex"),
      startedAt: "2026-11-22T01:00:00.000Z",
      endedAt: "2026-11-22T02:30:00.000Z",
      durationMs: NonNegativeInt.make(5_400_000),
    });

    const overlappingCli = makeWorklogEntry({
      id: WorklogEntryId.make("wl-hub-cli-dup"),
      source: "imported_cli",
      environmentId: EnvironmentId.make("env-hub"),
      provider: ProviderDriverKind.make("codex"),
      threadId: null,
      runId: null,
      startedAt: "2026-11-22T01:15:00.000Z",
      endedAt: "2026-11-22T02:00:00.000Z",
      durationMs: NonNegativeInt.make(2_700_000),
    });

    const workerPcEntry = makeWorklogEntry({
      id: WorklogEntryId.make("wl-pc-1"),
      environmentId: EnvironmentId.make("env-laptop"),
      provider: ProviderDriverKind.make("claudeAgent"),
      projectId: ProjectId.make("proj-2"),
      projectTitle: TrimmedNonEmptyString.make("Mobile App"),
      startedAt: "2026-11-22T01:30:00.000Z",
      endedAt: "2026-11-22T03:30:00.000Z",
      durationMs: NonNegativeInt.make(7_200_000),
    });

    const merged = mergeEnvironmentWorklogs({
      entriesByEnvironment: [
        { environmentId: EnvironmentId.make("env-hub"), entries: [hubEntry, overlappingCli] },
        { environmentId: EnvironmentId.make("env-laptop"), entries: [workerPcEntry] },
      ],
      mode: "merged",
      gapToleranceMinutes: 5,
      timeZone: "UTC",
    });

    expect(merged.entries.map((e) => e.id)).toEqual(["env-hub:wl-hub-1", "env-laptop:wl-pc-1"]);
    expect(merged.blocks).toHaveLength(2);
    expect(merged.stats.totalEntriesCount).toBe(2);
    expect(merged.stats.maxConcurrency).toBe(2);
    expect(merged.stats.byProvider).toHaveLength(2);
    expect(merged.dayLayouts["2026-11-22"]).toHaveLength(2);
    expect(merged.dayLayouts["2026-11-22"]?.[0]?.columnCount).toBe(2);

    // Servers file runs under their own local id (`env-local` by default) and `wl-run-<runId>`.
    const laptop = EnvironmentId.make("env-laptop");
    const desktop = EnvironmentId.make("env-desktop");
    const sharedRun = {
      id: WorklogEntryId.make("wl-run-shared"),
      runId: RunId.make("run-shared"),
      environmentId: EnvironmentId.make("env-local"),
    };
    const responses = [
      {
        environmentId: laptop,
        entries: [makeWorklogEntry({ ...sharedRun, title: TrimmedNonEmptyString.make("Laptop") })],
        error: null,
        isPending: false,
      },
      {
        environmentId: desktop,
        entries: [
          makeWorklogEntry({
            ...sharedRun,
            title: TrimmedNonEmptyString.make("Desktop"),
            startedAt: "2026-11-22T04:00:00.000Z",
            endedAt: "2026-11-22T05:00:00.000Z",
          }),
        ],
        error: null,
        isPending: false,
      },
    ];
    const visible = (environmentIds: ReadonlyArray<EnvironmentId>) => {
      const view = mergeEnvironmentWorklogs({
        entriesByEnvironment: responses,
        mode: "raw",
        timeZone: "UTC",
        filter: { environmentIds },
      });
      return {
        entries: view.entries.map((entry) => [entry.environmentId, entry.title]),
        blocks: view.blocks.map((block) => [block.environmentId, block.title]),
      };
    };
    const single = mergeEnvironmentWorklogs({
      entriesByEnvironment: [responses[0]!],
      mode: "raw",
      timeZone: "UTC",
    });
    expect(
      generateWorklogIcalFeed(worklogEntriesToIcalEvents(single.entries, laptop, { mode: "raw" }), {
        generatedAt: 0,
      }),
    ).toContain("UID:wl-run-shared@t3.codes");
    for (const mode of ["raw", "merged"] as const) {
      const exportResponses = responses.map((response) => ({
        ...response,
        entries:
          mode === "raw"
            ? response.entries
            : [
                response.entries[0]!,
                makeWorklogEntry({
                  ...response.entries[0]!,
                  id: WorklogEntryId.make("wl-run-next"),
                  runId: RunId.make("run-next"),
                  startedAt: response.entries[0]!.endedAt,
                  endedAt:
                    response.environmentId === laptop
                      ? "2026-11-22T02:30:00.000Z"
                      : "2026-11-22T05:30:00.000Z",
                }),
              ],
      }));
      const originalId = mode === "raw" ? "wl-run-shared" : "merged:wl-run-shared:2";
      for (const selected of [[], [laptop], [desktop]]) {
        const subset = exportResponses.filter(
          (response) => selected.length === 0 || selected.includes(response.environmentId),
        );
        for (const entriesByEnvironment of [subset, subset.toReversed()]) {
          const view = mergeEnvironmentWorklogs({ entriesByEnvironment, mode, timeZone: "UTC" });
          const events = worklogEntriesToIcalEvents(view.entries, laptop, {
            mode,
            gapToleranceMinutes: 5,
          });
          expect(
            events.map((event, index) => [view.blocks[index]!.environmentId, event.id]),
          ).toEqual(
            subset.map((response) => [
              response.environmentId,
              response.environmentId === laptop ? originalId : `${desktop}:${originalId}`,
            ]),
          );
          const ics = generateWorklogIcalFeed(events, { generatedAt: 0 });
          for (const event of events) expect(ics).toContain(`UID:${event.id}@t3.codes`);
          expect(new Set(events.map((event) => event.id)).size).toBe(events.length);
          expect(() => worklogEntriesToIcalEvents(view.entries, null, { mode })).toThrow(
            "primary environment identity",
          );
        }
      }
    }
    const mixed = [
      {
        id: "wl-run-one",
        environmentId: "env-local",
        startedAt: "2026-11-22T01:00:00.000Z",
        endedAt: "2026-11-22T01:01:00.000Z",
      },
      {
        id: "wl-run-two",
        environmentId: laptop,
        startedAt: "2026-11-22T01:02:00.000Z",
        endedAt: "2026-11-22T01:03:00.000Z",
      },
      {
        id: "wl-run-three",
        environmentId: "env-local",
        startedAt: "2026-11-22T01:04:00.000Z",
        endedAt: "2026-11-22T01:05:00.000Z",
      },
    ].map((entry) =>
      makeWorklogEntry({
        ...entry,
        id: WorklogEntryId.make(entry.id),
        environmentId: EnvironmentId.make(entry.environmentId),
        threadId: ThreadId.make("same-primary-thread"),
      }),
    );
    for (const count of [2, 3]) {
      for (const mode of ["raw", "merged"] as const) {
        for (const gapToleranceMinutes of [0, 5, null]) {
          const entries = mixed.slice(0, count);
          for (const inputEntries of [entries, entries.toReversed()]) {
            const view = mergeEnvironmentWorklogs({
              entriesByEnvironment: [{ environmentId: laptop, entries: inputEntries }],
              mode,
              gapToleranceMinutes,
              timeZone: "UTC",
            });
            const events = worklogEntriesToIcalEvents(view.entries, laptop, {
              mode,
              gapToleranceMinutes,
            });
            const expected =
              mode === "merged" && gapToleranceMinutes === 5 && count === 3
                ? ["merged:wl-run-one:2", "wl-run-two"]
                : entries.map((entry) => entry.id);
            expect(events.map((event) => event.id)).toEqual(expected);
            const ics = generateWorklogIcalFeed(events, { generatedAt: 0 });
            for (const id of expected) expect(ics).toContain(`UID:${id}@t3.codes`);
            const nonPrimary = worklogEntriesToIcalEvents(view.entries, desktop, {
              mode,
              gapToleranceMinutes,
            });
            expect(nonPrimary.map((event) => event.id)).toEqual(
              mode === "merged" && gapToleranceMinutes === 5
                ? [`${laptop}:merged:wl-run-one:${count}`]
                : entries.map((entry) => `${laptop}:${entry.id}`),
            );
            expect(view.blocks.every((block) => block.environmentId === laptop)).toBe(true);
            expect(view.blocks).toHaveLength(
              mode === "merged" && gapToleranceMinutes === 5 ? 1 : count,
            );
          }
        }
      }
    }
    for (const cliEnvironmentId of ["legacy-storage", "env-local"]) {
      const sameOrigin = cliEnvironmentId === "legacy-storage";
      const imported = [
        makeWorklogEntry({
          id: WorklogEntryId.make("wl-run-one"),
          environmentId: EnvironmentId.make("legacy-storage"),
          startedAt: "2026-11-22T03:00:00.000Z",
          endedAt: "2026-11-22T03:04:00.000Z",
          durationMs: NonNegativeInt.make(240_000),
        }),
        makeWorklogEntry({
          id: WorklogEntryId.make("wl-cli-two"),
          environmentId: EnvironmentId.make(cliEnvironmentId),
          source: "imported_cli",
          threadId: null,
          runId: null,
          startedAt: "2026-11-22T03:01:00.000Z",
          endedAt: "2026-11-22T03:03:00.000Z",
          durationMs: NonNegativeInt.make(120_000),
        }),
      ];
      for (const mode of ["raw", "merged"] as const) {
        for (const entries of [imported, imported.toReversed()]) {
          const view = mergeEnvironmentWorklogs({
            entriesByEnvironment: [{ environmentId: laptop, entries }],
            mode,
            timeZone: "UTC",
          });
          const events = worklogEntriesToIcalEvents(view.entries, laptop, { mode });
          const expected = sameOrigin ? ["wl-run-one"] : ["wl-run-one", "wl-cli-two"];
          expect(events.map((event) => event.id)).toEqual(expected);
          expect(view.entries).toHaveLength(expected.length);
          expect(view.entries.every((entry) => entry.environmentId === laptop)).toBe(true);
          const ics = generateWorklogIcalFeed(events, { generatedAt: 0 });
          for (const id of expected) expect(ics).toContain(`UID:${id}@t3.codes`);
          expect(ics.includes("UID:wl-cli-two@t3.codes")).toBe(!sameOrigin);
        }
      }
    }
    expect(visible([])).toEqual({
      entries: [
        [laptop, "Laptop"],
        [desktop, "Desktop"],
      ],
      blocks: [
        [laptop, "Laptop"],
        [desktop, "Desktop"],
      ],
    });
    expect(visible([laptop])).toEqual({
      entries: [[laptop, "Laptop"]],
      blocks: [[laptop, "Laptop"]],
    });
    expect(visible([desktop]).entries).toEqual([[desktop, "Desktop"]]);
    // The empty-history notice stays hidden only while the selected response is on screen.
    expect(isWorklogHistoryEmpty([responses[0]!], false)).toBe(false);
  });

  it("builds deterministic week/day windows and shifts anchor timestamps", () => {
    // 2026-11-22 is a Sunday. With weekStartsOn=1 (Monday), the week is 2026-11-16..2026-11-22
    const anchorMs = Date.parse("2026-11-22T12:00:00.000Z");
    const week = buildWorklogWindowRange({
      anchorMs,
      viewMode: "week",
      timeZone: "Asia/Tokyo",
      weekStartsOn: 1,
    });

    expect(week.days).toHaveLength(7);
    expect(week.days[0]?.dayKey).toBe("2026-11-16");
    expect(week.days[6]?.dayKey).toBe("2026-11-22");
    expect(week.days[6]?.dateLabel).toBe("11/22");

    const dayOnly = buildWorklogWindowRange({
      anchorMs: shiftWorklogAnchorMs(anchorMs, -1, "day"),
      viewMode: "day",
      timeZone: "Asia/Tokyo",
    });
    expect(dayOnly.days).toHaveLength(1);
    expect(dayOnly.days[0]?.dayKey).toBe("2026-11-21");
  });

  it("lists configured, logged, and selected providers once each in a stable order", () => {
    const options = deriveWorklogProviderOptions({
      configuredProviders: ["grok", "codex", "muse", "codex", " fx "],
      entries: [{ provider: "claudeAgent" }, { provider: "grok" }],
      selectedProviders: ["retiredDriver", "  ", ""],
    });

    expect(options).toEqual(["claudeAgent", "codex", "fx", "grok", "muse", "retiredDriver"]);
    expect(
      deriveWorklogProviderOptions({
        configuredProviders: ["muse", "fx", "grok", "codex"],
        entries: [{ provider: "claudeAgent" }],
        selectedProviders: ["retiredDriver"],
      }),
    ).toEqual(options);
  });

  it("backfills only connected environments the session may operate, honoring the selection", () => {
    const hub = EnvironmentId.make("env-hub");
    const laptop = EnvironmentId.make("env-laptop");
    const readOnly = EnvironmentId.make("env-read-only");
    const offline = EnvironmentId.make("env-offline");
    const statuses = [
      { environmentId: hub, isConnected: true, canOperate: true },
      { environmentId: laptop, isConnected: true, canOperate: true },
      { environmentId: hub, isConnected: true, canOperate: true },
      { environmentId: readOnly, isConnected: true, canOperate: false },
      { environmentId: offline, isConnected: false, canOperate: true },
    ];

    expect(resolveWorklogBackfillEnvironmentIds(statuses, [])).toEqual([hub, laptop]);
    expect(resolveWorklogBackfillEnvironmentIds(statuses, [laptop, readOnly, offline])).toEqual([
      laptop,
    ]);
    expect(resolveWorklogBackfillEnvironmentIds(statuses, [readOnly])).toEqual([]);
  });

  it.effect(
    "wires query, stats, listIcalFeeds, and commands via createWorklogEnvironmentAtoms",
    () =>
      Effect.gen(function* () {
        const envId = EnvironmentId.make("env-hub");
        const sampleEntry = makeWorklogEntry({ id: WorklogEntryId.make("wl-rpc-1") });
        let feedCount = 0;
        let backfillCount = 0;
        const failedEnvId = EnvironmentId.make("env-laptop");
        const unselectedEnvId = EnvironmentId.make("env-idle");
        const backfillRecipients: Array<EnvironmentId> = [];

        const makeClient = (recipient: EnvironmentId) =>
          ({
            [WS_METHODS.worklogQuery]: () =>
              Effect.succeed({
                entries: Array.from({ length: 1 + backfillCount }, () => sampleEntry),
                blocks: [],
                dailySummaries: [],
                dayLayouts: {},
              }),
            [WS_METHODS.worklogBackfill]: () =>
              Effect.suspend(() => {
                backfillRecipients.push(recipient);
                return recipient === failedEnvId
                  ? Effect.fail(
                      new WorklogError({ reason: "queryFailed", message: "RPC unavailable" }),
                    )
                  : Effect.sync(() => {
                      backfillCount += 1;
                      return { backfilledCount: 1, entries: [sampleEntry] };
                    });
              }),
            [WS_METHODS.worklogListIcalFeeds]: () =>
              Effect.succeed({
                feeds: Array.from({ length: feedCount }, (_, index) => ({
                  id: `feed-${index + 1}`,
                  name: `Feed ${index + 1}`,
                  enabled: true,
                  timeZone: "UTC",
                  gapToleranceMinutes: 5,
                  filter: {},
                  includeStatsInDescription: true,
                  includeThreadUrl: true,
                  revokedAt: null,
                  createdAt: "2026-11-22T00:00:00.000Z",
                  updatedAt: "2026-11-22T00:00:00.000Z",
                })),
              }),
            [WS_METHODS.worklogCreateIcalFeed]: ({ name }: { name: string }) =>
              Effect.sync(() => {
                feedCount += 1;
                return {
                  feed: {
                    id: `feed-${feedCount}`,
                    name,
                    enabled: true,
                    timeZone: "UTC",
                    gapToleranceMinutes: 5,
                    filter: {},
                    includeStatsInDescription: true,
                    includeThreadUrl: true,
                    revokedAt: null,
                    createdAt: "2026-11-22T00:00:00.000Z",
                    updatedAt: "2026-11-22T00:00:00.000Z",
                  },
                  rawToken: "raw-token-123",
                };
              }),
          }) as unknown as RpcSession["client"];

        const supervisorState = yield* SubscriptionRef.make({
          ...AVAILABLE_CONNECTION_STATE,
          desired: true,
          network: "online" as const,
          phase: "connected" as const,
          attempt: 1,
          generation: 1,
        });
        const supervisors = new Map<EnvironmentId, EnvironmentSupervisor["Service"]>();
        for (const environmentId of [envId, failedEnvId, unselectedEnvId]) {
          supervisors.set(
            environmentId,
            EnvironmentSupervisor.of({
              target: new PrimaryConnectionTarget({
                environmentId,
                label: environmentId,
                httpBaseUrl: `https://${environmentId}.example.test`,
                wsBaseUrl: `wss://${environmentId}.example.test`,
              }),
              state: supervisorState,
              session: yield* SubscriptionRef.make(
                Option.some({
                  client: makeClient(environmentId),
                  scopes: ["orchestration.read", "orchestration.operate"],
                } as unknown as RpcSession),
              ),
            } as unknown as EnvironmentSupervisor["Service"]),
          );
        }
        const streamGeneration = yield* SubscriptionRef.make(0);
        const run: EnvironmentRegistry["Service"]["run"] = (id, effect) =>
          Effect.suspend(() => {
            const supervisor = supervisors.get(id);
            return supervisor === undefined
              ? Effect.die(`Unknown environment ${id}`)
              : effect.pipe(
                  Effect.provideService(EnvironmentSupervisor, supervisor),
                  Effect.provideService(RpcPermissionGuard, {
                    authorize: () => Effect.void,
                  }),
                );
          });
        const followStream: EnvironmentRegistry["Service"]["followStream"] = (id, stream) => {
          const supervisor = supervisors.get(id);
          return supervisor === undefined
            ? Stream.die(`Unknown environment ${id}`)
            : SubscriptionRef.changes(streamGeneration).pipe(
                Stream.switchMap(() =>
                  Stream.provideService(stream, EnvironmentSupervisor, supervisor),
                ),
              );
        };
        const environmentRegistry = EnvironmentRegistry.of({
          run,
          followStream,
          stateChanges: () => SubscriptionRef.changes(supervisorState),
        } as unknown as EnvironmentRegistry["Service"]);

        const runtime = Atom.runtime(Layer.succeed(EnvironmentRegistry, environmentRegistry));
        const worklogAtoms = createWorklogEnvironmentAtoms(runtime);
        const registry = yield* Effect.acquireRelease(
          Effect.sync(() => AtomRegistry.make()),
          (r) => Effect.sync(() => r.dispose()),
        );

        const queryAtom = worklogAtoms.query({
          environmentId: envId,
          input: { timeZone: "UTC" },
        });
        const feedsAtom = worklogAtoms.listIcalFeeds({
          environmentId: envId,
          input: {},
        });

        const unmountQuery = registry.mount(queryAtom);
        const unmountFeeds = registry.mount(feedsAtom);
        try {
          const queryResult = yield* AtomRegistry.getResult(registry, queryAtom, {
            suspendOnWaiting: true,
          });
          expect(queryResult.entries).toHaveLength(1);

          const feedsBefore = yield* AtomRegistry.getResult(registry, feedsAtom, {
            suspendOnWaiting: true,
          });
          expect(feedsBefore.feeds).toHaveLength(0);

          const created = yield* Effect.promise(() =>
            runAtomCommand(registry, worklogAtoms.createIcalFeed, {
              environmentId: envId,
              input: { name: "New Feed", timeZone: "UTC" },
            }),
          );
          expect(created._tag).toBe("Success");

          const feedsAfter = yield* AtomRegistry.getResult(registry, feedsAtom, {
            suspendOnWaiting: true,
          });
          expect(feedsAfter.feeds).toHaveLength(1);
          expect(feedsAfter.feeds[0]?.name).toBe("Feed 1");

          for (const rejectPromise of [false, true]) {
            backfillRecipients.length = 0;
            let backfilling = false;
            const failures: string[][] = [];
            const refresh = vi.fn();
            yield* Effect.promise(() =>
              runWorklogBackfill({
                targets: resolveWorklogBackfillEnvironmentIds(
                  [...supervisors.keys()].map((environmentId) => ({
                    environmentId,
                    isConnected: true,
                    canOperate: true,
                  })),
                  [envId, failedEnvId],
                ).map((environmentId) => ({
                  environmentId,
                  label: environmentId === envId ? "Hub" : "Laptop",
                })),
                backfill: (environmentId) => {
                  expect(backfilling).toBe(true);
                  if (rejectPromise && environmentId === failedEnvId) {
                    return Promise.reject(new Error("Disconnected"));
                  }
                  return runAtomCommand(registry, worklogAtoms.backfill, {
                    environmentId,
                    input: {},
                  });
                },
                refresh,
                setBackfilling: (value) => {
                  backfilling = value;
                },
                onFailure: (labels) => {
                  failures.push([...labels]);
                },
              }),
            );
            expect(backfilling).toBe(false);
            expect(backfillRecipients.toSorted()).toEqual(
              rejectPromise ? [envId] : [envId, failedEnvId],
            );
            expect(failures).toEqual([["Laptop"]]);
            expect(refresh).toHaveBeenCalledOnce();
            const refreshed = yield* AtomRegistry.getResult(registry, queryAtom, {
              suspendOnWaiting: true,
            });
            expect(refreshed.entries).toHaveLength(1 + backfillCount);
            expect(backfillCount).toBe(rejectPromise ? 2 : 1);
          }
        } finally {
          unmountQuery();
          unmountFeeds();
        }
      }).pipe(Effect.scoped),
  );
});
