import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { toServerClock } from "@t3tools/client-runtime/clock";
import {
  createWorklogEnvironmentAtoms,
  mergeEnvironmentWorklogs,
  resolveWorklogEnvironmentSelection,
  resolveWorklogSources,
  type MergedWorklogViewModel,
  type WorklogSourceResponse,
} from "@t3tools/client-runtime/state/worklog";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type {
  AgentWorklogEntry,
  IcalFeedId,
  WorklogFilter,
  WorklogPeerSyncStatus,
} from "@t3tools/contracts/worklog";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg, useMessages } from "gt-react";
import { useContext } from "react";

import { connectionAtomRuntime } from "../connection/runtime";

import { useEnvironmentHttpBaseUrl } from "./environments";
import { environmentPresentations } from "./presentation";
import { useEnvironmentQuery } from "./query";
import { environmentSession, sessionHasScope, useEnvironmentScope } from "./session";
import { useAtomCommand } from "./use-atom-command";

export const worklogEnvironment = createWorklogEnvironmentAtoms(connectionAtomRuntime);

export interface EnvironmentWorklogStatus {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly isConnected: boolean;
  readonly canOperate: boolean;
  readonly isLoaded: boolean;
  readonly isPending: boolean;
  readonly error: string | null;
  readonly entries: ReadonlyArray<AgentWorklogEntry>;
  readonly peerSync?: WorklogPeerSyncStatus;
}

interface MultiEnvironmentWorklogAtomKey {
  readonly since: string;
  readonly until: string;
  readonly timeZone: string;
}

const worklogByWindowAtom = Atom.family((windowKey: string) =>
  Atom.make((get) => {
    const parsed = JSON.parse(windowKey) as MultiEnvironmentWorklogAtomKey;
    const presentations = get(environmentPresentations.presentationsAtom);
    const statuses = new Map<EnvironmentId, EnvironmentWorklogStatus>();
    const responses: WorklogSourceResponse[] = [];
    const queries: Array<ReturnType<typeof worklogEnvironment.query>> = [];

    for (const [environmentId, presentation] of presentations) {
      const isConnected = presentation.connection.phase === "connected";
      const sessionResult = get(environmentSession.sessionStateAtom(environmentId));
      const canRead = sessionHasScope(sessionResult, AuthOrchestrationReadScope);
      const canOperate = get(worklogEnvironment.backfill.permissionAtom(environmentId));

      const query =
        isConnected && canRead
          ? worklogEnvironment.query({
              environmentId,
              input: {
                filter: { since: parsed.since, until: parsed.until },
                mode: "raw",
                timeZone: parsed.timeZone,
                includePeers: true,
              },
            })
          : null;
      const result = query && get(query);
      if (query && !result?.waiting) queries.push(query);
      if (result && AsyncResult.isSuccess(result)) {
        responses.push({ environmentId, ...result.value });
      }
      statuses.set(environmentId, {
        environmentId,
        label: presentation.entry.target.label,
        isConnected,
        canOperate,
        isLoaded: false,
        isPending: result?.waiting ?? false,
        error: result?._tag === "Failure" ? msg("Failed to load worklog from environment.") : null,
        entries: [],
      });
    }

    for (const { environmentId, entries, peerSync } of resolveWorklogSources(responses)) {
      const existing = statuses.get(environmentId);
      statuses.set(environmentId, {
        environmentId,
        label: existing?.label ?? peerSync?.label ?? environmentId,
        isConnected: existing?.isConnected ?? false,
        canOperate: existing?.canOperate ?? false,
        isLoaded: true,
        isPending: existing?.isPending ?? false,
        error: existing?.error ?? null,
        entries,
        ...(peerSync ? { peerSync } : {}),
      });
    }
    return { statuses: [...statuses.values()], queries };
  }).pipe(Atom.withLabel(`web-worklog:window:${windowKey}`)),
);

export interface MultiEnvironmentWorklogState {
  readonly environmentStatuses: ReadonlyArray<EnvironmentWorklogStatus>;
  readonly selectedEnvironmentIds: ReadonlyArray<EnvironmentId>;
  readonly activeStatuses: ReadonlyArray<EnvironmentWorklogStatus>;
  readonly merged: MergedWorklogViewModel;
  readonly isPending: boolean;
  readonly isPartial: boolean;
  readonly refresh: () => void;
}

export function useMultiEnvironmentWorklog(params: {
  readonly since: string;
  readonly until: string;
  readonly timeZone: string;
  readonly mode: "raw" | "merged";
  readonly gapToleranceMinutes: number | null;
  readonly filter?: WorklogFilter | undefined;
  readonly nowMs: number;
}): MultiEnvironmentWorklogState {
  const windowKey = JSON.stringify({
    since: params.since,
    until: params.until,
    timeZone: params.timeZone,
  });
  const atom = worklogByWindowAtom(windowKey);
  const m = useMessages();
  const { statuses } = useAtomValue(atom);
  const environmentStatuses = statuses.map((status) => ({
    ...status,
    error: status.error === null ? null : m(status.error),
  }));
  const registry = useContext(RegistryContext);
  const refresh = () => {
    for (const query of registry.get(atom).queries) registry.refresh(query);
  };

  const selection = resolveWorklogEnvironmentSelection(
    environmentStatuses,
    params.filter?.environmentIds ?? [],
  );
  const activeStatuses = selection.statuses;
  const filter =
    params.filter === undefined
      ? undefined
      : {
          ...params.filter,
          environmentIds: selection.environmentIds,
        };

  const merged = mergeEnvironmentWorklogs({
    entriesByEnvironment: activeStatuses.map(({ environmentId, entries, peerSync }) => ({
      environmentId,
      entries,
      nowMs: peerSync ? undefined : toServerClock(environmentId, params.nowMs),
    })),
    mode: params.mode,
    gapToleranceMinutes: params.gapToleranceMinutes,
    timeZone: params.timeZone,
    filter,
    since: params.since,
    until: params.until,
  });

  const pendingCount = activeStatuses.filter((status) => status.isPending).length;
  const loadedCount = activeStatuses.filter((status) => status.isLoaded).length;

  return {
    environmentStatuses,
    selectedEnvironmentIds: selection.environmentIds,
    activeStatuses,
    merged,
    isPending: pendingCount > 0 && loadedCount === 0,
    isPartial: pendingCount > 0 && loadedCount > 0,
    refresh,
  };
}

export function useWorklogIcalFeeds(environmentId: EnvironmentId | null) {
  const feedsQuery = useEnvironmentQuery(
    environmentId !== null
      ? worklogEnvironment.listIcalFeeds({
          environmentId,
          input: { includeRevoked: false },
        })
      : null,
  );
  const httpBaseUrl = useEnvironmentHttpBaseUrl(environmentId);
  const canManage = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);

  const backfill = useAtomCommand(worklogEnvironment.backfill);
  const createIcalFeed = useAtomCommand(worklogEnvironment.createIcalFeed);
  const rotateIcalFeedToken = useAtomCommand(worklogEnvironment.rotateIcalFeedToken);
  const deleteIcalFeed = useAtomCommand(worklogEnvironment.deleteIcalFeed);

  return {
    feeds: feedsQuery.data?.feeds ?? [],
    isPending: feedsQuery.isPending,
    error: feedsQuery.error,
    refreshFeeds: feedsQuery.refresh,
    httpBaseUrl,
    canManage,
    backfill: (envId: EnvironmentId) => backfill({ environmentId: envId, input: {} }),
    createFeed: (
      envId: EnvironmentId,
      input: {
        readonly name: string;
        readonly timeZone?: string;
        readonly gapToleranceMinutes?: number;
        readonly filter?: WorklogFilter;
        readonly includeStatsInDescription?: boolean;
        readonly includeThreadUrl?: boolean;
      },
    ) => createIcalFeed({ environmentId: envId, input }),
    rotateToken: (envId: EnvironmentId, feedId: IcalFeedId) =>
      rotateIcalFeedToken({ environmentId: envId, input: { feedId } }),
    deleteFeed: (envId: EnvironmentId, feedId: IcalFeedId) =>
      deleteIcalFeed({ environmentId: envId, input: { feedId } }),
  };
}

export function buildIcalSubscriptionUrl(httpBaseUrl: string | null, rawToken: string): string {
  const cleanToken = rawToken.trim();
  const path = `/api/worklog/ical/${encodeURIComponent(cleanToken)}.ics`;
  if (!httpBaseUrl) return path;
  const trimmedBase = httpBaseUrl.replace(/\/+$/, "");
  return `${trimmedBase}${path}`;
}
