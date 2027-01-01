import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  createWorklogEnvironmentAtoms,
  resolveWorklogSources,
  type EnvironmentWorklogEntries,
} from "@t3tools/client-runtime/state/worklog";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorklogPeerSyncStatus } from "@t3tools/contracts/worklog";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime";

export const worklogEnvironment = createWorklogEnvironmentAtoms(connectionAtomRuntime);

export interface WorklogWindowQuery {
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly sinceIso: string;
  readonly untilIso: string;
  readonly timeZone: string;
}

export interface WorklogWindowEntries {
  readonly entriesByEnvironment: ReadonlyArray<EnvironmentWorklogEntries>;
  readonly pending: boolean;
  readonly failedEnvironmentIds: ReadonlyArray<EnvironmentId>;
  /** Linked environments seen only through another environment's cache. */
  readonly peerSync: ReadonlyArray<WorklogPeerSyncStatus>;
}

const worklogWindows = Atom.family((key: string) => {
  const query = JSON.parse(key) as WorklogWindowQuery;
  const machineQuery = (environmentId: EnvironmentId) =>
    worklogEnvironment.query({
      environmentId,
      input: {
        filter: { since: query.sinceIso, until: query.untilIso },
        mode: "merged",
        timeZone: query.timeZone,
        includePeers: true,
      },
    });
  return Atom.readable(
    (get): WorklogWindowEntries => {
      const results = query.environmentIds.map((environmentId) => ({
        environmentId,
        result: get(machineQuery(environmentId)),
      }));
      const sources = resolveWorklogSources(
        results.flatMap(({ environmentId, result }) =>
          AsyncResult.isSuccess(result) ? [{ environmentId, ...result.value }] : [],
        ),
      );
      return {
        entriesByEnvironment: sources,
        pending: results.some(({ result }) => result.waiting),
        failedEnvironmentIds: results
          .filter(({ result }) => result._tag === "Failure")
          .map(({ environmentId }) => environmentId),
        peerSync: sources.flatMap((source) => source.peerSync ?? []),
      };
    },
    (refresh) =>
      query.environmentIds.forEach((environmentId) => refresh(machineQuery(environmentId))),
  ).pipe(Atom.withLabel(`mobile-worklog-window:${key}`));
});

export function useWorklogWindow(query: WorklogWindowQuery) {
  const atom = worklogWindows(JSON.stringify(query));
  return { ...useAtomValue(atom), refresh: useAtomRefresh(atom) };
}
