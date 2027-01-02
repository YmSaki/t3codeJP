import type {
  AgentWorklogEntry,
  WorklogFilter,
  WorklogPeerSyncStatus,
} from "@t3tools/contracts/worklog";
import { RunId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import {
  deduplicateWorklogEntries,
  getDayBoundsForLocalDate,
  getLocalDateTimeParts,
  groupWorklogEntries,
  summarizeWorklogByDay,
  type DailyWorklogDurationSummary,
  type MergedWorklogCoreBlock,
  type WorklogCoreEntry,
  type WorklogDaySlice,
} from "@t3tools/shared/worklogGrouping.core";
import { layoutWorklogDaySlices, type WorklogLayoutItem } from "@t3tools/shared/worklogLayout.core";
import {
  calculateWorklogRangeStats,
  type WorklogRangeStatsSummary,
} from "@t3tools/shared/worklogStats.core";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { type M, msg } from "gt-i18n";
import type { PmWorklogSnapshot } from "@t3tools/contracts/pm";
import { formatWholeSecondsDuration } from "@t3tools/shared/orchestrationTimingCopy";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

export {
  isWorklogHistoryEmpty,
  resolveWorklogEnvironmentSelection,
} from "./worklogSelection.core.ts";

export function worklogComparisonRows(
  wp: Exclude<PmWorklogSnapshot["runs"][number]["wp"], null | "ownerDeleted">,
  resolve: M,
) {
  if (wp.withdrawn) return [{ label: resolve(msg("Withdrawn")), value: "" }];
  const duration = (ms: number) => formatWholeSecondsDuration(ms, resolve);
  const rows = [
    {
      label: resolve(msg("Planned")),
      value:
        wp.plannedMinutes === null
          ? resolve(msg("Not estimated"))
          : duration(wp.plannedMinutes * 60_000),
    },
    { label: resolve(msg("Total active time")), value: duration(wp.actualMs) },
  ];
  if (wp.differenceMs !== null) {
    const label =
      wp.differenceMs > 0
        ? msg("Over estimate")
        : wp.running
          ? msg("Remaining")
          : wp.differenceMs === 0
            ? msg("On estimate")
            : msg("Under estimate");
    rows.push({ label: resolve(label), value: duration(Math.abs(wp.differenceMs)) });
  }
  return rows;
}

export function worklogRunIds(entries: ReadonlyArray<WorklogCoreEntry>) {
  return entries.flatMap((entry) =>
    entry.source === "t3_run" && entry.runId ? [RunId.make(entry.runId)] : [],
  );
}

export interface MergedWorklogViewModel {
  readonly entries: ReadonlyArray<WorklogCoreEntry>;
  readonly blocks: ReadonlyArray<MergedWorklogCoreBlock>;
  readonly dailySummaries: ReadonlyArray<DailyWorklogDurationSummary>;
  readonly dayLayouts: Readonly<Record<string, ReadonlyArray<WorklogLayoutItem<WorklogDaySlice>>>>;
  readonly stats: WorklogRangeStatsSummary;
}

export interface WorklogDayHeaderDescriptor {
  readonly dayKey: string;
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly weekdayIndex: number;
  readonly dayStartMs: number;
  readonly dayEndMs: number;
  readonly dateLabel: string;
}

export type WorklogViewMode = "day" | "week" | "month";

export interface WorklogWindowRange {
  readonly viewMode: WorklogViewMode;
  readonly sinceIso: string;
  readonly untilIso: string;
  readonly days: ReadonlyArray<WorklogDayHeaderDescriptor>;
}

export function createWorklogEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const worklogRevision = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(0).pipe(Atom.withLabel(`environment-data:worklog:revision:${environmentId}`)),
  );
  const icalFeedRevision = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(0).pipe(Atom.withLabel(`environment-data:worklog:ical-revision:${environmentId}`)),
  );

  const bumpWorklog = (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) =>
    Effect.sync(() => {
      registry.update(worklogRevision(environmentId), (n) => n + 1);
    });

  const bumpIcalFeeds = (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) =>
    Effect.sync(() => {
      registry.update(icalFeedRevision(environmentId), (n) => n + 1);
    });

  const query = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:worklog:query",
    tag: WS_METHODS.worklogQuery,
    staleTimeMs: 15_000,
    refreshTrigger: ({ environmentId }) => worklogRevision(environmentId),
  });

  const stats = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:worklog:stats",
    tag: WS_METHODS.worklogGetStats,
    staleTimeMs: 15_000,
    refreshTrigger: ({ environmentId }) => worklogRevision(environmentId),
  });

  const listIcalFeeds = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:worklog:list-ical-feeds",
    tag: WS_METHODS.worklogListIcalFeeds,
    staleTimeMs: 15_000,
    refreshTrigger: ({ environmentId }) => icalFeedRevision(environmentId),
  });

  return {
    query,
    stats,
    listIcalFeeds,
    comparisons: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:worklog:comparisons",
      tag: WS_METHODS.pmReadWorklog,
      staleTimeMs: 0,
      refreshIntervalMs: 60_000,
      refreshTrigger: ({ environmentId }) => worklogRevision(environmentId),
    }),
    link: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:worklog:link",
      tag: WS_METHODS.pmLinkWorklog,
      onSuccess: ({ environmentId }, registry) => bumpWorklog(registry, environmentId),
    }),
    backfill: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:worklog:backfill",
      tag: WS_METHODS.worklogBackfill,
      onSuccess: ({ environmentId }, registry) => bumpWorklog(registry, environmentId),
    }),
    createIcalFeed: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:worklog:create-ical-feed",
      tag: WS_METHODS.worklogCreateIcalFeed,
      onSuccess: ({ environmentId }, registry) => bumpIcalFeeds(registry, environmentId),
    }),
    rotateIcalFeedToken: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:worklog:rotate-ical-feed-token",
      tag: WS_METHODS.worklogRotateIcalFeedToken,
      onSuccess: ({ environmentId }, registry) => bumpIcalFeeds(registry, environmentId),
    }),
    deleteIcalFeed: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:worklog:delete-ical-feed",
      tag: WS_METHODS.worklogDeleteIcalFeed,
      onSuccess: ({ environmentId }, registry) => bumpIcalFeeds(registry, environmentId),
    }),
  };
}

export async function runWorklogBackfill(input: {
  readonly targets: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
  readonly backfill: (
    environmentId: EnvironmentId,
  ) => Promise<{ readonly _tag: "Success" | "Failure" }>;
  readonly refresh: () => void;
  readonly setBackfilling: (value: boolean) => void;
  readonly onFailure: (labels: ReadonlyArray<string>) => void;
}) {
  input.setBackfilling(true);
  try {
    const outcomes = await Promise.allSettled(
      input.targets.map(async ({ environmentId }) => input.backfill(environmentId)),
    );
    input.refresh();
    const failedLabels = input.targets
      .filter((_, index) => {
        const outcome = outcomes[index];
        return outcome?.status !== "fulfilled" || outcome.value._tag === "Failure";
      })
      .map((target) => target.label);
    if (failedLabels.length > 0) input.onFailure(failedLabels);
  } finally {
    input.setBackfilling(false);
  }
}

// A running run's stored end is when it was last recorded, so it runs on to now until it ends.
function agentWorklogEntryToCore(entry: AgentWorklogEntry, nowMs?: number): WorklogCoreEntry {
  const startedAtMs = Date.parse(entry.startedAt);
  const liveEndMs =
    entry.status === "running" && nowMs !== undefined && nowMs > Date.parse(entry.endedAt)
      ? nowMs
      : null;
  return {
    id: entry.id,
    source: entry.source,
    environmentId: entry.environmentId,
    projectId: entry.projectId,
    ...(entry.projectTitle !== undefined ? { projectTitle: entry.projectTitle } : {}),
    threadId: entry.threadId,
    runId: entry.runId,
    threadRole: entry.threadRole,
    provider: entry.provider,
    ...(entry.providerInstanceId !== undefined
      ? { providerInstanceId: entry.providerInstanceId }
      : {}),
    ...(entry.model !== undefined ? { model: entry.model } : {}),
    title: entry.title,
    ...(entry.summary !== undefined ? { summary: entry.summary } : {}),
    status: entry.status,
    startedAt: entry.startedAt,
    endedAt:
      liveEndMs === null ? entry.endedAt : DateTime.formatIso(DateTime.makeUnsafe(liveEndMs)),
    durationMs: liveEndMs === null ? entry.durationMs : Math.max(0, liveEndMs - startedAtMs),
    turnCount: entry.turnCount,
    stats: entry.stats,
    ...(entry.threadUrl !== undefined ? { threadUrl: entry.threadUrl } : {}),
  };
}

function matchesClientWorklogFilter(entry: WorklogCoreEntry, filter?: WorklogFilter): boolean {
  if (!filter) return true;
  if (filter.since !== undefined && entry.endedAt < filter.since) {
    return false;
  }
  if (filter.until !== undefined && entry.startedAt > filter.until) {
    return false;
  }
  if (
    filter.environmentIds !== undefined &&
    filter.environmentIds.length > 0 &&
    !(filter.environmentIds as ReadonlyArray<string>).includes(
      entry.queriedEnvironmentId ?? entry.environmentId,
    )
  ) {
    return false;
  }
  if (
    filter.projectIds !== undefined &&
    filter.projectIds.length > 0 &&
    (entry.projectId === null ||
      !(filter.projectIds as ReadonlyArray<string>).includes(entry.projectId))
  ) {
    return false;
  }
  if (
    filter.threadIds !== undefined &&
    filter.threadIds.length > 0 &&
    (entry.threadId === null ||
      !(filter.threadIds as ReadonlyArray<string>).includes(entry.threadId))
  ) {
    return false;
  }
  if (
    filter.providers !== undefined &&
    filter.providers.length > 0 &&
    !(filter.providers as ReadonlyArray<string>).includes(entry.provider)
  ) {
    return false;
  }
  if (
    filter.sources !== undefined &&
    filter.sources.length > 0 &&
    !filter.sources.includes(entry.source)
  ) {
    return false;
  }
  if (
    filter.threadRoles !== undefined &&
    filter.threadRoles.length > 0 &&
    !filter.threadRoles.includes(entry.threadRole)
  ) {
    return false;
  }
  if (
    filter.statuses !== undefined &&
    filter.statuses.length > 0 &&
    !filter.statuses.includes(entry.status)
  ) {
    return false;
  }
  if (
    filter.minDurationMs !== undefined &&
    entry.durationMs !== undefined &&
    entry.durationMs < filter.minDurationMs
  ) {
    return false;
  }
  if (filter.searchQuery !== undefined && filter.searchQuery.trim().length > 0) {
    const needle = filter.searchQuery.trim().toLowerCase();
    const fields = [
      entry.title,
      entry.summary ?? "",
      entry.projectTitle ?? "",
      entry.provider,
      entry.model ?? "",
    ];
    if (!fields.some((f) => f.toLowerCase().includes(needle))) {
      return false;
    }
  }
  return true;
}

export interface EnvironmentWorklogEntries {
  readonly environmentId: EnvironmentId;
  readonly entries: ReadonlyArray<AgentWorklogEntry>;
  /** Now on this environment's clock, which stamped its entries; running entries extend to it. */
  readonly nowMs?: number | undefined;
}

export function mergeEnvironmentWorklogs(input: {
  readonly entriesByEnvironment: ReadonlyArray<EnvironmentWorklogEntries>;
  readonly mode?: "raw" | "merged" | undefined;
  readonly gapToleranceMinutes?: number | null | undefined;
  readonly timeZone: string;
  readonly filter?: WorklogFilter | undefined;
  readonly since?: string | undefined;
  readonly until?: string | undefined;
  readonly topProjectsLimit?: number | undefined;
}): MergedWorklogViewModel {
  const byCompositeKey = new Map<string, WorklogCoreEntry>();
  for (const { environmentId, entries: envEntries, nowMs } of input.entriesByEnvironment) {
    for (const entry of envEntries) {
      const core: WorklogCoreEntry = {
        queriedEnvironmentId: environmentId,
        ...agentWorklogEntryToCore(entry, nowMs),
      };
      const key = JSON.stringify([
        core.queriedEnvironmentId,
        core.environmentId,
        core.source,
        core.runId ?? core.id,
      ]);
      const existing = byCompositeKey.get(key);
      if (!existing || core.endedAt >= existing.endedAt) {
        byCompositeKey.set(key, core);
      }
    }
  }

  // Filtering older copies first can bring back a running run that has already finished.
  const deduped = deduplicateWorklogEntries(
    [...byCompositeKey.values()].filter((entry) => matchesClientWorklogFilter(entry, input.filter)),
  );
  const entries = [...deduped.entries].sort(
    (a, b) =>
      a.startedAt.localeCompare(b.startedAt) ||
      a.endedAt.localeCompare(b.endedAt) ||
      a.id.localeCompare(b.id),
  );

  const blocks = groupWorklogEntries(entries, {
    mode: input.mode,
    gapToleranceMinutes: input.gapToleranceMinutes,
    deduplicateImported: false,
  });

  const dailySummaries = summarizeWorklogByDay(blocks, input.timeZone);
  const dayLayouts: Record<string, ReadonlyArray<WorklogLayoutItem<WorklogDaySlice>>> = {};
  for (const summary of dailySummaries) {
    dayLayouts[summary.dayKey] = layoutWorklogDaySlices(summary.slices);
  }

  const stats = calculateWorklogRangeStats(entries, {
    since: input.since ?? input.filter?.since,
    until: input.until ?? input.filter?.until,
    timeZone: input.timeZone,
    topProjectsLimit: input.topProjectsLimit,
    deduplicateImported: false,
  });

  return {
    entries,
    blocks,
    dailySummaries,
    dayLayouts,
    stats,
  };
}

/** Selected providers stay listed so a filter can always be cleared; matching is exact. */
export function deriveWorklogProviderOptions(input: {
  readonly configuredProviders: ReadonlyArray<string>;
  readonly entries: ReadonlyArray<{ readonly provider: string }>;
  readonly selectedProviders: ReadonlyArray<string>;
}): ReadonlyArray<string> {
  const providers = new Set<string>();
  for (const provider of [
    ...input.configuredProviders,
    ...input.entries.map((entry) => entry.provider),
    ...input.selectedProviders,
  ]) {
    const trimmed = provider.trim();
    if (trimmed.length > 0) {
      providers.add(trimmed);
    }
  }
  return [...providers].sort((a, b) => {
    const lowerA = a.toLowerCase();
    const lowerB = b.toLowerCase();
    if (lowerA !== lowerB) return lowerA < lowerB ? -1 : 1;
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

export function resolveWorklogBackfillEnvironmentIds(
  statuses: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly isConnected: boolean;
    readonly canOperate: boolean;
  }>,
  selectedEnvironmentIds: ReadonlyArray<EnvironmentId>,
): ReadonlyArray<EnvironmentId> {
  const targets = new Set<EnvironmentId>();
  for (const status of statuses) {
    if (!status.isConnected || !status.canOperate) continue;
    if (
      selectedEnvironmentIds.length > 0 &&
      !selectedEnvironmentIds.includes(status.environmentId)
    ) {
      continue;
    }
    targets.add(status.environmentId);
  }
  return [...targets];
}

export interface WorklogSourceResponse {
  readonly environmentId: EnvironmentId;
  readonly entries: ReadonlyArray<AgentWorklogEntry>;
  readonly peerSync?: ReadonlyArray<WorklogPeerSyncStatus> | undefined;
}

/** Only successful reads count as direct. A legacy stored environment label is not a peer link. */
export function resolveWorklogSources(
  responses: ReadonlyArray<WorklogSourceResponse>,
): ReadonlyArray<EnvironmentWorklogEntries & { readonly peerSync?: WorklogPeerSyncStatus }> {
  const direct = new Set(responses.map(({ environmentId }) => environmentId));
  type PeerCopy = {
    environmentId: EnvironmentId;
    peerSync: WorklogPeerSyncStatus;
    entries: AgentWorklogEntry[];
  };
  const peers = new Map<EnvironmentId, PeerCopy>();
  const local = responses.map(({ environmentId, entries, peerSync }) => {
    if (!peerSync?.length) return { environmentId, entries };
    const linked = new Map<EnvironmentId, PeerCopy | null>();
    for (const status of peerSync) {
      const id = status.environmentId;
      if (id === environmentId) continue;
      linked.set(id, direct.has(id) ? null : { environmentId: id, peerSync: status, entries: [] });
    }
    const own: AgentWorklogEntry[] = [];
    for (const entry of entries) {
      const copy = linked.get(entry.environmentId);
      if (copy === undefined) own.push(entry);
      else copy?.entries.push(entry);
    }
    for (const [id, copy] of linked) {
      if (!copy) continue;
      const current = peers.get(id);
      const syncedAt = copy.peerSync.lastSyncedAt;
      // Before any host completes its first pull, keep the copy with the most rows.
      if (
        !current ||
        (syncedAt ?? "") > (current.peerSync.lastSyncedAt ?? "") ||
        (syncedAt === null &&
          current.peerSync.lastSyncedAt === null &&
          copy.entries.length > current.entries.length)
      ) {
        peers.set(id, copy);
      }
    }
    return { environmentId, entries: own };
  });
  const cached = [...peers.values()].sort((a, b) =>
    (a.peerSync.label ?? a.environmentId).localeCompare(b.peerSync.label ?? b.environmentId),
  );
  return [...local, ...cached];
}

export function buildWorklogWindowRange(input: {
  readonly anchorMs: number;
  readonly viewMode: WorklogViewMode;
  readonly timeZone: string;
  readonly weekStartsOn?: 0 | 1 | undefined;
}): WorklogWindowRange {
  const anchorParts = getLocalDateTimeParts(input.anchorMs, input.timeZone);
  const anchorDate = DateTime.makeUnsafe({
    year: anchorParts.year,
    month: anchorParts.month,
    day: anchorParts.day,
  });
  const weekStartsOn = input.weekStartsOn ?? 1;

  let firstDate = anchorDate;
  let dayCount = 1;
  if (input.viewMode === "week") {
    const weekDay = DateTime.getPartUtc(anchorDate, "weekDay");
    firstDate = DateTime.subtract(anchorDate, { days: (weekDay - weekStartsOn + 7) % 7 });
    dayCount = 7;
  } else if (input.viewMode === "month") {
    firstDate = DateTime.startOf(anchorDate, "month");
    dayCount = DateTime.getPartUtc(DateTime.endOf(anchorDate, "month"), "day");
  }

  const days: Array<WorklogDayHeaderDescriptor> = [];
  for (let i = 0; i < dayCount; i++) {
    const parts = DateTime.toPartsUtc(DateTime.add(firstDate, { days: i }));
    const bounds = getDayBoundsForLocalDate(parts, input.timeZone);
    days.push({
      ...bounds,
      year: parts.year,
      month: parts.month,
      day: parts.day,
      weekdayIndex: parts.weekDay,
      dateLabel: `${parts.month}/${parts.day}`,
    });
  }

  const firstDay = days[0]!;
  const lastDay = days[days.length - 1]!;

  return {
    viewMode: input.viewMode,
    sinceIso: DateTime.formatIso(DateTime.makeUnsafe(firstDay.dayStartMs)),
    untilIso: DateTime.formatIso(DateTime.makeUnsafe(lastDay.dayEndMs)),
    days,
  };
}

export function shiftWorklogAnchorMs(
  anchorMs: number,
  direction: -1 | 1,
  viewMode: WorklogViewMode,
  timeZone = "UTC",
): number {
  if (viewMode === "month") {
    const { year, month } = getLocalDateTimeParts(anchorMs, timeZone);
    const firstDate = DateTime.makeUnsafe({ year, month, day: 1 });
    const nextDate = DateTime.toPartsUtc(DateTime.add(firstDate, { months: direction }));
    const { dayStartMs, dayEndMs } = getDayBoundsForLocalDate(nextDate, timeZone);
    return (dayStartMs + dayEndMs) / 2;
  }
  const deltaDays = viewMode === "week" ? 7 : 1;
  return anchorMs + direction * deltaDays * 86_400_000;
}
