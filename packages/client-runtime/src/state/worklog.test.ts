import { AgentWorklogEntry, WorklogEntryId, WorklogError } from "@t3tools/contracts/worklog";
import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  type AuthSessionState,
} from "@t3tools/contracts/auth";
import {
  EnvironmentId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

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
  resolveWorklogSources,
  runWorklogBackfill,
  shiftWorklogAnchorMs,
} from "./worklog.ts";

const decodeWorklogEntry = Schema.decodeUnknownSync(AgentWorklogEntry);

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
  it.each(["raw", "merged"] as const)(
    "preserves stored labels while separating queried servers in %s mode",
    (mode) => {
      const response = () => ({
        entries: [
          decodeWorklogEntry(
            makeWorklogEntry({
              id: WorklogEntryId.make("wl-shared"),
              runId: RunId.make("run-shared"),
              environmentId: EnvironmentId.make("env-local"),
            }),
          ),
        ],
        blocks: [],
        dailySummaries: [],
        dayLayouts: {},
      });
      const first = response();
      const second = response();
      const sources = [
        { environmentId: EnvironmentId.make("server-a"), entries: first.entries },
        { environmentId: EnvironmentId.make("server-b"), entries: second.entries },
      ];
      const merged = mergeEnvironmentWorklogs({
        entriesByEnvironment: sources,
        mode,
        timeZone: "UTC",
      });
      expect(
        merged.entries.map((entry) => [entry.queriedEnvironmentId, entry.environmentId]),
      ).toEqual([
        ["server-a", "env-local"],
        ["server-b", "env-local"],
      ]);
      expect(merged.blocks).toHaveLength(2);
      expect(new Set(merged.blocks.map((block) => block.id)).size).toBe(2);
      expect(merged.stats.totalEntriesCount).toBe(2);
      expect(first.entries[0]?.environmentId).toBe("env-local");
      const filtered = mergeEnvironmentWorklogs({
        entriesByEnvironment: sources,
        mode,
        timeZone: "UTC",
        filter: { environmentIds: [EnvironmentId.make("server-b")] },
      });
      expect(
        filtered.entries.map((entry) => [entry.queriedEnvironmentId, entry.environmentId]),
      ).toEqual([["server-b", "env-local"]]);
    },
  );

  it.each(["raw", "merged"] as const)(
    "filters by queried connection despite a backfilled label in %s mode",
    (mode) => {
      const row = makeWorklogEntry({
        id: WorklogEntryId.make("shared"),
        environmentId: EnvironmentId.make("env-b"),
        threadId: ThreadId.make("shared-thread"),
      });
      const sources = [
        { environmentId: EnvironmentId.make("env-a"), entries: [row] },
        { environmentId: EnvironmentId.make("env-b"), entries: [row] },
      ];
      for (const selected of ["env-a", "env-b"]) {
        const result = mergeEnvironmentWorklogs({
          entriesByEnvironment: resolveWorklogSources(sources),
          mode,
          timeZone: "UTC",
          filter: { environmentIds: [EnvironmentId.make(selected)] },
        });
        expect(
          result.entries.map((entry) => [entry.queriedEnvironmentId, entry.environmentId]),
        ).toEqual([[selected, "env-b"]]);
      }
    },
  );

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
        { environmentId: hubEntry.environmentId, entries: [hubEntry, overlappingCli] },
        { environmentId: workerPcEntry.environmentId, entries: [workerPcEntry] },
      ],
      mode: "merged",
      gapToleranceMinutes: 5,
      timeZone: "UTC",
    });

    expect(merged.entries.map((e) => e.id)).toEqual(["wl-hub-1", "wl-pc-1"]);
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
        entries: view.entries.map((entry) => [entry.queriedEnvironmentId, entry.title]),
        blocks: view.blocks.map((block) => [block.queriedEnvironmentId, block.title]),
      };
    };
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
          const expected = sameOrigin ? ["wl-run-one"] : ["wl-run-one", "wl-cli-two"];
          expect(view.entries.map((entry) => entry.id)).toEqual(expected);
          expect(view.blocks).toHaveLength(expected.length);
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

  it.each(["raw", "merged"] as const)("extends running runs to now in %s mode", (mode) => {
    const running = makeWorklogEntry({
      id: WorklogEntryId.make("wl-running"),
      status: "running",
      // Recorded at creation, so the stored end is the start and predates the window.
      startedAt: "2026-11-21T23:30:00.000Z",
      endedAt: "2026-11-21T23:30:00.000Z",
      durationMs: NonNegativeInt.make(0),
    });
    const finished = makeWorklogEntry({ id: WorklogEntryId.make("wl-finished") });
    const merged = mergeEnvironmentWorklogs({
      entriesByEnvironment: [
        {
          environmentId: EnvironmentId.make("env-1"),
          entries: [running, finished],
          nowMs: Date.parse("2026-11-22T00:15:00.000Z"),
        },
      ],
      mode,
      gapToleranceMinutes: 0,
      timeZone: "UTC",
      filter: { since: "2026-11-22T00:00:00.000Z", until: "2026-11-23T00:00:00.000Z" },
    });
    expect(
      merged.entries.map((entry) => [entry.id, entry.endedAt, entry.durationMs]),
    ).toStrictEqual([
      ["wl-running", "2026-11-22T00:15:00.000Z", 45 * 60_000],
      ["wl-finished", "2026-11-22T02:00:00.000Z", 3_600_000],
    ]);
    expect(merged.blocks.find((block) => block.status === "running")?.durationMs).toBe(45 * 60_000);
  });

  it("keeps cached history under its origin and replaces it with the direct response", () => {
    const hub = EnvironmentId.make("hub");
    const laptop = EnvironmentId.make("laptop");
    const entry = makeWorklogEntry({ id: WorklogEntryId.make("shared"), environmentId: laptop });
    const cached = {
      environmentId: hub,
      entries: [
        { ...entry, environmentId: hub },
        {
          ...entry,
          status: "running" as const,
          endedAt: entry.startedAt,
          durationMs: NonNegativeInt.make(0),
        },
      ],
      peerSync: [
        {
          environmentId: laptop,
          state: "failed" as const,
          lastSyncedAt: "2026-11-22T01:00:00.000Z",
        },
      ],
    };
    const direct = { environmentId: laptop, entries: [entry] };
    for (const responses of [
      [cached, direct],
      [direct, cached],
    ]) {
      const view = mergeEnvironmentWorklogs({
        entriesByEnvironment: resolveWorklogSources(responses),
        timeZone: "UTC",
      });
      expect(view.stats.totalEntriesCount).toBe(2);
      expect(view.entries.map((row) => row.status)).toEqual(["completed", "completed"]);
      expect(view.blocks.map((block) => block.queriedEnvironmentId).sort()).toEqual([hub, laptop]);
    }
    const offline = mergeEnvironmentWorklogs({
      entriesByEnvironment: resolveWorklogSources([cached]),
      timeZone: "UTC",
      filter: { environmentIds: [laptop] },
    });
    expect(offline.entries.map((row) => row.queriedEnvironmentId)).toEqual([laptop]);
    expect(offline.entries[0]?.endedAt).toBe(entry.startedAt);
  });

  it("reports each cache-only peer once, by its freshest copy", () => {
    const mac = EnvironmentId.make("env-mac");
    const linux = EnvironmentId.make("env-linux");
    const entry = makeWorklogEntry({ id: WorklogEntryId.make("cached"), environmentId: mac });
    const [older, newer] = [
      {
        environmentId: linux,
        entries: [
          {
            ...entry,
            status: "cancelled",
          },
        ],
        peerSync: [
          {
            environmentId: mac,
            label: TrimmedNonEmptyString.make("Mac"),
            state: "failed",
            lastSyncedAt: "2026-12-06T09:00:00.000Z",
          },
        ],
      },
      {
        environmentId: EnvironmentId.make("hub"),
        entries: [entry],
        peerSync: [
          { environmentId: linux, state: "synced", lastSyncedAt: "2026-12-06T10:00:00.000Z" },
          {
            environmentId: mac,
            label: TrimmedNonEmptyString.make("Mac"),
            state: "synced",
            lastSyncedAt: "2026-12-06T10:05:00.000Z",
          },
        ],
      },
    ] as const;
    const running = {
      ...older,
      entries: [
        {
          ...entry,
          status: "running" as const,
          endedAt: entry.startedAt,
          durationMs: NonNegativeInt.make(0),
        },
      ],
    };
    for (const responses of [
      [older, newer],
      [newer, older],
      [running, newer],
    ]) {
      const sources = resolveWorklogSources(responses);
      const peerSync = sources.flatMap((source) => source.peerSync ?? []);
      expect(peerSync.map((peer) => [peer.environmentId, peer.state])).toEqual([[mac, "synced"]]);
      const merged = mergeEnvironmentWorklogs({ entriesByEnvironment: sources, timeZone: "UTC" });
      expect(merged.entries.map((row) => [row.queriedEnvironmentId, row.status])).toEqual([
        [mac, "completed"],
      ]);
      expect(
        mergeEnvironmentWorklogs({
          entriesByEnvironment: sources,
          filter: { statuses: ["running"] },
          timeZone: "UTC",
        }).entries,
      ).toEqual([]);
    }
    const other = makeWorklogEntry({ id: WorklogEntryId.make("next-page"), environmentId: mac });
    const complete = { ...newer, entries: [entry, other] };
    const interrupted = {
      ...older,
      peerSync: [{ ...older.peerSync[0], lastSyncedAt: null }],
    };
    for (const responses of [
      [complete, interrupted],
      [interrupted, complete],
    ]) {
      const cached = resolveWorklogSources(responses).find(
        (source) => source.environmentId === mac,
      );
      expect(cached?.peerSync).toEqual(newer.peerSync[1]);
      expect(cached?.entries).toEqual([entry, other]);
    }
    const noPage = { ...interrupted, environmentId: newer.environmentId, entries: [] };
    for (const responses of [
      [noPage, interrupted],
      [interrupted, noPage],
    ]) {
      const cached = resolveWorklogSources(responses).find(
        (source) => source.environmentId === mac,
      );
      expect(cached?.entries).toEqual(interrupted.entries);
    }
    const offline = {
      ...newer,
      entries: [],
      peerSync: [{ ...newer.peerSync[1], state: "failed" as const }],
    };
    const offlineSources = resolveWorklogSources([older, offline]);
    expect(offlineSources.find((source) => source.environmentId === mac)?.entries).toEqual([]);
    const empty = resolveWorklogSources([older, { ...newer, entries: [] }]);
    expect(empty.find((source) => source.environmentId === mac)?.entries).toEqual([]);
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
  it.each([
    {
      timeZone: "Pacific/Kiritimati",
      anchor: "2023-12-31T12:00:00.000Z",
      firstDay: "2024-01-01",
      lastDay: "2024-01-31",
      since: "2023-12-31T10:00:00.000Z",
      until: "2024-01-31T10:00:00.000Z",
      previous: "2023-12-01",
      nextLastDay: "2024-02-29",
    },
    {
      timeZone: "America/Los_Angeles",
      anchor: "2026-04-01T06:30:00.000Z",
      firstDay: "2026-03-01",
      lastDay: "2026-03-31",
      since: "2026-03-01T08:00:00.000Z",
      until: "2026-04-01T07:00:00.000Z",
      previous: "2026-02-01",
      nextLastDay: "2026-04-30",
    },
  ])("builds and shifts complete local months in $timeZone", (example) => {
    const anchorMs = Date.parse(example.anchor);
    const { timeZone } = example;
    const month = buildWorklogWindowRange({ anchorMs, viewMode: "month", timeZone });

    expect(month.sinceIso).toBe(example.since);
    expect(month.untilIso).toBe(example.until);
    expect(month.days.map((day) => day.dayKey)).toEqual(
      Array.from(
        { length: 31 },
        (_, index) => `${example.firstDay.slice(0, 7)}-${String(index + 1).padStart(2, "0")}`,
      ),
    );
    const last = month.days.at(-1)!;
    const day = buildWorklogWindowRange({
      anchorMs: (last.dayStartMs + last.dayEndMs) / 2,
      viewMode: "day",
      timeZone,
    });
    expect(day.days[0]?.dayKey).toBe(example.lastDay);

    const previous = buildWorklogWindowRange({
      anchorMs: shiftWorklogAnchorMs(anchorMs, -1, "month", timeZone),
      viewMode: "month",
      timeZone,
    });
    const next = buildWorklogWindowRange({
      anchorMs: shiftWorklogAnchorMs(anchorMs, 1, "month", timeZone),
      viewMode: "month",
      timeZone,
    });
    expect(previous.days[0]?.dayKey).toBe(example.previous);
    expect(previous.untilIso).toBe(month.sinceIso);
    expect(next.sinceIso).toBe(month.untilIso);
    expect(next.days.at(-1)?.dayKey).toBe(example.nextLastDay);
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
