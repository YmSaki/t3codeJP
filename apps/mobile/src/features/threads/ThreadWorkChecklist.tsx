import type { OrchestrationV2PlanStep } from "@t3tools/contracts";
import {
  checklistProgressMessage,
  checklistStepStatusMessages,
  checklistTitle,
} from "@t3tools/client-runtime/state/turn-item-presentation";
import { useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import Animated, { FadeIn, FadeOut, LinearTransition, ReduceMotion } from "react-native-reanimated";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";

const stepIcons = {
  completed: "checkmark.circle",
  running: "circle.dashed.inset.filled",
  pending: "circle.dashed",
} as const;
const checklistLayout = LinearTransition.duration(180).reduceMotion(ReduceMotion.System);
const checklistEnter = FadeIn.duration(140).reduceMotion(ReduceMotion.System);
const checklistExit = FadeOut.duration(100).reduceMotion(ReduceMotion.System);

export function WorkChecklistSteps({ steps }: { steps: ReadonlyArray<OrchestrationV2PlanStep> }) {
  const messages = useMessages();
  return (
    <View className="gap-0.5">
      {steps.map((step) => (
        <View
          key={step.id}
          accessible
          accessibilityLabel={`${messages(checklistStepStatusMessages[step.status])}, ${step.text}`}
          className={`flex-row items-start gap-2 rounded-md px-2 py-1.5 ${step.status === "running" ? "bg-card-alt" : ""}`}
        >
          <SymbolView
            name={stepIcons[step.status]}
            size={15}
            tintColorClassName="text-foreground-muted"
            className="mt-0.5"
            accessible={false}
          />
          <Text
            className={
              step.status === "running"
                ? "min-w-0 flex-1 font-t3-medium text-sm text-foreground"
                : "min-w-0 flex-1 text-sm text-foreground-muted"
            }
          >
            {step.text}
          </Text>
        </View>
      ))}
    </View>
  );
}

export function ThreadWorkChecklist({
  steps,
  live,
}: {
  steps: ReadonlyArray<OrchestrationV2PlanStep>;
  live: boolean;
}) {
  const messages = useMessages();
  const [selection, setSelection] = useState<{ live: boolean; expanded: boolean } | null>(null);
  const expanded = selection?.live === live ? selection.expanded : live;
  const current = steps.find((step) => step.status === "running");
  const title = messages(checklistTitle);
  const progress = messages(checklistProgressMessage(steps));

  return (
    <Animated.View className="overflow-hidden py-1" layout={checklistLayout}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={
          live && !expanded && current
            ? `${title}, ${progress}, ${messages(checklistStepStatusMessages.running)}, ${current.text}`
            : `${title}, ${progress}`
        }
        className={
          live
            ? "min-h-11 justify-center gap-1 rounded-md px-2 py-1 active:bg-card-alt"
            : "min-h-11 justify-center self-start rounded-md border border-border px-2 active:bg-card-alt"
        }
        onPress={() => setSelection({ live, expanded: !expanded })}
      >
        <View className="flex-row items-center gap-2">
          {live ? (
            <Text className="min-w-0 flex-1 font-t3-medium text-sm text-foreground">{title}</Text>
          ) : null}
          <Text className="text-xs text-foreground-muted tabular-nums">{progress}</Text>
          <SymbolView
            name={expanded ? "chevron.up" : "chevron.down"}
            size={13}
            tintColorClassName="text-foreground-muted"
            accessible={false}
          />
        </View>
        {live && !expanded && current && (
          <View className="flex-row items-center gap-2">
            <SymbolView
              name={stepIcons.running}
              size={13}
              tintColorClassName="text-foreground-muted"
              accessible={false}
            />
            <Text className="min-w-0 flex-1 text-xs text-foreground-muted" numberOfLines={1}>
              {current.text}
            </Text>
          </View>
        )}
      </Pressable>
      {expanded && (
        <Animated.View entering={checklistEnter} exiting={checklistExit}>
          <ScrollView
            className="mt-1 max-h-52 rounded-lg border border-border bg-card"
            contentContainerClassName="p-1.5"
            keyboardShouldPersistTaps="handled"
            nestedScrollEnabled
          >
            <WorkChecklistSteps steps={steps} />
          </ScrollView>
        </Animated.View>
      )}
    </Animated.View>
  );
}
