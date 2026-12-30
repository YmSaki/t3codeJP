import type { OrchestrationV2PlanStep } from "@t3tools/contracts/orchestrationV2";
import {
  checklistProgressMessage,
  checklistStepStatusMessages,
  checklistTitle,
} from "@t3tools/client-runtime/state/turn-item-presentation";
import { useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import Animated, {
  FadeIn,
  FadeOut,
  LinearTransition,
  ReduceMotion,
  useReducedMotion,
} from "react-native-reanimated";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";

const checklistLayout = LinearTransition.duration(180).reduceMotion(ReduceMotion.System);
const checklistEnter = FadeIn.duration(140).reduceMotion(ReduceMotion.System);
const checklistExit = FadeOut.duration(100).reduceMotion(ReduceMotion.System);
const CHECKLIST_MAX_HEIGHT = 208;

function ChecklistRunningIcon({ size }: { size: number }) {
  const reducedMotion = useReducedMotion();
  return (
    <Animated.View
      accessible={false}
      className="shrink-0 rounded-full border-[1.5px] border-foreground border-r-transparent"
      style={{
        width: size,
        height: size,
        animationName: reducedMotion
          ? "none"
          : {
              from: { transform: [{ rotate: "0deg" }] },
              to: { transform: [{ rotate: "360deg" }] },
            },
        animationDuration: 1000,
        animationTimingFunction: "linear",
        animationIterationCount: "infinite",
      }}
    />
  );
}

function ChecklistStepIcon({
  status,
  live,
}: {
  status: OrchestrationV2PlanStep["status"];
  live: boolean;
}) {
  const reducedMotion = useReducedMotion();
  const completed = status === "completed";
  return (
    <View className="relative mt-0.5 size-[15px] shrink-0">
      {!completed &&
        (status === "running" && live ? (
          <ChecklistRunningIcon size={15} />
        ) : (
          <SymbolView
            name={status === "running" ? "circle.dashed.inset.filled" : "circle"}
            size={15}
            tintColorClassName="text-foreground-muted"
            accessible={false}
          />
        ))}
      <Animated.View
        className="absolute inset-0"
        style={{
          opacity: completed ? 1 : 0,
          transform: [{ scale: completed ? 1 : 0.75 }],
          transitionProperty: reducedMotion ? "none" : ["opacity", "transform"],
          transitionDuration: 200,
          transitionTimingFunction: "ease-out",
        }}
      >
        <SymbolView
          name="checkmark.circle"
          size={15}
          tintColorClassName="text-foreground"
          accessible={false}
        />
      </Animated.View>
    </View>
  );
}

export function WorkChecklistSteps({
  steps,
  live = false,
}: {
  steps: ReadonlyArray<OrchestrationV2PlanStep>;
  live?: boolean;
}) {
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
          <ChecklistStepIcon status={step.status} live={live} />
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
  maxListHeight = CHECKLIST_MAX_HEIGHT,
}: {
  steps: ReadonlyArray<OrchestrationV2PlanStep>;
  live: boolean;
  maxListHeight?: number;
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
            <ChecklistRunningIcon size={13} />
            <Text className="min-w-0 flex-1 text-xs text-foreground-muted" numberOfLines={1}>
              {current.text}
            </Text>
          </View>
        )}
      </Pressable>
      {expanded && (
        <Animated.View entering={checklistEnter} exiting={checklistExit}>
          <ScrollView
            className="mt-1 rounded-lg border border-border bg-card"
            style={{ maxHeight: Math.min(maxListHeight, CHECKLIST_MAX_HEIGHT) }}
            contentContainerClassName="p-1.5"
            keyboardShouldPersistTaps="handled"
            nestedScrollEnabled
          >
            <WorkChecklistSteps steps={steps} live={live} />
          </ScrollView>
        </Animated.View>
      )}
    </Animated.View>
  );
}
