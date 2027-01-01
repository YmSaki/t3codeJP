import {
  buildWorklogWindowRange,
  mergeEnvironmentWorklogs,
} from "@t3tools/client-runtime/state/worklog";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";

import { useEnvironments } from "../../state/environments";
import { useEnvironmentsWithScope } from "../../state/session";
import { useWorklogWindow } from "../../state/worklog";

const deviceTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** One local day of agent work across connected and linked machines, merged on this device. */
export function useWorklogDay(anchorMs: number) {
  const timeZone = deviceTimeZone();
  const range = buildWorklogWindowRange({ anchorMs, viewMode: "day", timeZone });
  const { environments } = useEnvironments();
  const readable = useEnvironmentsWithScope(environments, AuthOrchestrationReadScope);
  const window = useWorklogWindow({
    environmentIds: environments
      .filter((env) => env.connection.phase === "connected" && readable.has(env.environmentId))
      .map((env) => env.environmentId)
      .sort(),
    sinceIso: range.sinceIso,
    untilIso: range.untilIso,
    timeZone,
  });
  const view = mergeEnvironmentWorklogs({
    entriesByEnvironment: window.entriesByEnvironment,
    mode: "merged",
    timeZone,
    since: range.sinceIso,
    until: range.untilIso,
  });
  const day = range.days[0]!;
  return {
    day,
    pending: window.pending,
    failedEnvironmentIds: window.failedEnvironmentIds,
    peerSync: window.peerSync,
    refresh: window.refresh,
    view,
    summary: view.dailySummaries.find((summary) => summary.dayKey === day.dayKey) ?? null,
    layout: view.dayLayouts[day.dayKey] ?? [],
  };
}
