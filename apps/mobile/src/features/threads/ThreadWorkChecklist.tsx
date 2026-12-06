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
          className={`flex-row items-start gap-2 rounded-md px-2 py-1.5 ${step.status === "running" ? "bg-card-alt" : ""}`}
        >
          <SymbolView
            name={stepIcons[step.status]}
            size={15}
            tintColorClassName="text-foreground-muted"
            className="mt-0.5"
            accessible={false}
          />
          <Text className="min-w-0 flex-1 text-sm text-foreground">{step.text}</Text>
          <Text className="shrink-0 text-xs text-foreground-muted">
            {messages(checklistStepStatusMessages[step.status])}
          </Text>
        </View>
      ))}
    </View>
  );
}

export function ThreadWorkChecklist({ steps }: { steps: ReadonlyArray<OrchestrationV2PlanStep> }) {
  const messages = useMessages();
  const [expanded, setExpanded] = useState(false);
  const current = steps.find((step) => step.status === "running");
  const title = messages(checklistTitle);
  const progress = messages(checklistProgressMessage(steps));

  return (
    <Animated.View
      className="overflow-hidden rounded-xl border border-border bg-card"
      layout={checklistLayout}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={
          !expanded && current
            ? `${title}, ${progress}, ${messages(checklistStepStatusMessages.running)}, ${current.text}`
            : `${title}, ${progress}`
        }
        className="min-h-11 justify-center gap-1 px-3 py-2 active:bg-card-alt"
        onPress={() => setExpanded((previous) => !previous)}
      >
        <View className="flex-row items-center gap-2">
          <Text className="min-w-0 flex-1 font-t3-medium text-sm text-foreground">{title}</Text>
          <Text className="text-xs text-foreground-muted tabular-nums">{progress}</Text>
          <SymbolView
            name={expanded ? "chevron.up" : "chevron.down"}
            size={13}
            tintColorClassName="text-foreground-muted"
            accessible={false}
          />
        </View>
        {!expanded && current && (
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
            className="max-h-36 border-t border-border"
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
