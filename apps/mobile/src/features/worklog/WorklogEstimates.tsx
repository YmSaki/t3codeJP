import { worklogComparisonRows, worklogRunIds } from "@t3tools/client-runtime/state/worklog";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorklogCoreEntry } from "@t3tools/shared/worklogGrouping.core";
import { useGT, useMessages } from "gt-react-native";
import { View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { ListSection } from "../../components/ui/ListSection";
import { useEnvironmentServerConfig } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { worklogEnvironment } from "../../state/worklog";

export function WorklogEstimates({
  entries,
  environmentId,
  cached,
}: {
  readonly entries: ReadonlyArray<WorklogCoreEntry>;
  readonly environmentId: EnvironmentId;
  readonly cached: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const supported = useEnvironmentServerConfig(environmentId)?.environment.capabilities.pmWorklog;
  const runIds = worklogRunIds(entries);
  const query = useEnvironmentQuery(
    supported && !cached && runIds.length
      ? worklogEnvironment.comparisons({
          environmentId,
          input: { environmentId, runIds, includeChoices: false },
        })
      : null,
  );
  if (!runIds.length) return null;
  return (
    <ListSection title={gt`Work package`}>
      {runIds.map((runId) => {
        const run = query.isSuccess ? query.data?.runs.find((r) => r.runId === runId) : null;
        const wp = run?.wp;
        return (
          <View key={runId} className="gap-1 px-4 py-3">
            {runIds.length > 1 && <Text className="text-xs text-foreground-muted">{runId}</Text>}
            {wp === "ownerDeleted" ? (
              <Text className="text-sm text-foreground-muted">{gt`Linked to a deleted PM thread`}</Text>
            ) : wp ? (
              <>
                <Text className="font-t3-medium text-sm text-foreground">
                  {wp.pmTitle} · {wp.planTitle} · {wp.key} {wp.title}
                </Text>
                {worklogComparisonRows(wp, m).map((row) => (
                  <View className="flex-row justify-between gap-3" key={row.label}>
                    <Text className="text-sm text-foreground-muted">{row.label}</Text>
                    <Text className="font-t3-medium text-sm text-foreground">{row.value}</Text>
                  </View>
                ))}
              </>
            ) : (
              <Text className="text-sm text-foreground-muted">
                {run
                  ? gt`No work package linked`
                  : query.isPending
                    ? gt`Loading…`
                    : gt`Estimate unavailable`}
              </Text>
            )}
          </View>
        );
      })}
    </ListSection>
  );
}
