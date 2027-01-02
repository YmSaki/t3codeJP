import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PmWorkPlan } from "@t3tools/contracts/pm";
import { useGT } from "gt-react-native";
import { View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { pmBoardEnvironment } from "../../state/pmBoard";
import { useEnvironmentQuery } from "../../state/query";

export function PmWorkPlanReservations({
  environmentId,
  plan,
}: {
  environmentId: EnvironmentId;
  plan: PmWorkPlan;
}) {
  const gt = useGT();
  const { pmThreadId, planId } = plan;
  const reservations = useEnvironmentQuery(
    pmBoardEnvironment.reservations({
      environmentId,
      input: { environmentId, pmThreadId, planId },
    }),
  );
  if (reservations.error)
    return (
      <View className="gap-1">
        <Text>{gt`Could not load reservations.`}</Text>
        <Button label={gt`Retry`} size="compact" onPress={reservations.refresh} />
      </View>
    );
  if (!reservations.data?.some((row) => row.target)) return null;
  const byId = new Map(reservations.data.map((row) => [row.wpId, row.target]));
  return (
    <View className="gap-2">
      <Text className="font-t3-bold text-sm text-foreground">{gt`Work package reservations`}</Text>
      {plan.packages.map((wp) => {
        const target = byId.get(wp.wpId);
        return target ? (
          <View key={wp.wpId} className="gap-1">
            <Text className="text-sm text-foreground">
              {wp.key} · {wp.title}
            </Text>
            <Text className="text-xs text-muted-foreground">
              {gt`Reserved parent`} · {target.parentThreadId}
            </Text>
            <Text className="text-xs text-muted-foreground">{target.branch}</Text>
            {target.preparation ? (
              <>
                <Text className="text-xs text-muted-foreground">
                  {target.preparation.baseCommit}
                </Text>
                <Text className="text-xs text-muted-foreground">
                  {target.preparation.worktreePath ??
                    gt`Preparation unconfirmed. This reservation is locked.`}
                </Text>
              </>
            ) : null}
          </View>
        ) : null;
      })}
    </View>
  );
}
