import { selectPmWorkPlan } from "@t3tools/client-runtime/state/pmBoard";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PmWorkStage } from "@t3tools/contracts/pm";
import { msg, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { PmWorkPlanReservations } from "./PmWorkPlanReservations";
import { Button } from "../../components/ui/Button";
import { pmBoardEnvironment } from "../../state/pmBoard";
import { useEnvironmentQuery } from "../../state/query";

import { useEnvironmentServerConfig } from "../../state/entities";

import { PmPlanReferences } from "./PmReferences";

const stages = {
  unstarted: msg("Not started"),
  preparing: msg("Preparing"),
  implementing: msg("Implementing"),
  published: msg("PR open"),
  review: msg("In review"),
  fixing: msg("Revising"),
  merged: msg("Merged"),
  closed: msg("Closed without merge"),
} satisfies Record<PmWorkStage, string>;

export function PmWorkPlans({
  environmentId,
  pmThreadId,
}: {
  environmentId: EnvironmentId;
  pmThreadId: ThreadId;
}) {
  const gt = useGT();
  const m = useMessages();
  const capabilities = useEnvironmentServerConfig(environmentId)?.environment.capabilities;
  const estimates = capabilities?.pmWorklog === true;
  const [selection, select] = useState<{ planId: string; revision?: number } | null>(null);
  const plans = useEnvironmentQuery(
    pmBoardEnvironment.workPlans({ environmentId, input: { pmThreadId } }),
  );
  const input = selectPmWorkPlan(plans.data, selection);
  const detail = useEnvironmentQuery(
    input ? pmBoardEnvironment.workPlan({ environmentId, input }) : null,
  );
  const plan = detail.error ? null : detail.data;
  const latest = plans.data?.find((row) => row.planId === input?.planId);
  const loadError = (
    <View className="gap-2">
      <Text>{gt`Could not load work plans.`}</Text>
      <Button
        label={gt`Retry`}
        size="compact"
        onPress={plans.error ? plans.refresh : detail.refresh}
      />
      {latest && input?.revision !== latest.revision ? (
        <Button
          size="compact"
          label={gt`Latest`}
          onPress={() => select({ planId: latest.planId })}
        />
      ) : null}
    </View>
  );
  if (plans.error) return loadError;
  if (!plans.data?.length) return null;
  return (
    <View className="gap-2">
      <Text className="font-t3-bold text-sm text-foreground">{gt`Work plans`}</Text>
      <Text className="text-xs text-muted-foreground">{gt`Progress is recorded manually.`}</Text>
      {plans.data.map((row) => (
        <View key={row.planId} className="gap-1">
          <Button
            size="compact"
            label={row.title + " · " + gt`Work packages` + " " + row.total}
            onPress={() => select({ planId: row.planId })}
          />
          <Text className="text-xs text-muted-foreground">
            {row.counts.map(({ stage, count }) => m(stages[stage]) + " " + count).join(" · ")}
          </Text>
        </View>
      ))}
      {detail.error ? loadError : null}
      {plan && latest ? (
        <>
          <Text className="font-t3-bold text-sm text-foreground">
            {plan.title} · {gt`Revision`} {plan.revision} / {latest.revision}
          </Text>
          <View className="flex-row flex-wrap gap-2">
            {plan.revision > 1 ? (
              <Button
                size="compact"
                label={gt`Previous`}
                onPress={() => select({ planId: plan.planId, revision: plan.revision - 1 })}
              />
            ) : null}
            {plan.revision !== latest.revision ? (
              <Button
                size="compact"
                label={gt`Latest`}
                onPress={() => select({ planId: plan.planId })}
              />
            ) : null}
          </View>
          {capabilities?.pmWorkReservations && plan.revision === latest.revision ? (
            <PmWorkPlanReservations key={plan.planId} environmentId={environmentId} plan={plan} />
          ) : null}
          {plan.packages.map((wp) => (
            <View key={wp.wpId} className="gap-1 rounded-xl border border-border bg-card p-3">
              <Text className="font-t3-bold text-sm text-foreground">
                {[...wp.path, wp.key + " " + wp.title].join(" / ")}
              </Text>
              <Text className="text-sm text-foreground">
                {[wp.withdrawn ? gt`Withdrawn` : m(stages[wp.stage]), wp.waiting]
                  .filter(Boolean)
                  .join(" · ")}
              </Text>
              <PmPlanReferences values={wp.issues} />
              <Text className="text-xs text-muted-foreground">
                {gt`Requirement`} · {wp.requirement}
              </Text>
              {estimates ? (
                <Text className="text-xs text-muted-foreground">
                  {gt`Planned minutes`} · {wp.plannedMinutes ?? gt`Not estimated`}
                </Text>
              ) : null}
              <Text className="text-xs text-muted-foreground">
                {gt`Specification`} · {wp.specification}
              </Text>
              {wp.dependencies.length ? (
                <Text className="text-xs text-muted-foreground">
                  {gt`Depends on`} · {wp.dependencies.join(", ")}
                </Text>
              ) : null}
            </View>
          ))}
        </>
      ) : null}
    </View>
  );
}
