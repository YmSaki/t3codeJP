import type { OrchestrationV2PlanStep } from "@t3tools/contracts/orchestrationV2";
import {
  checklistProgressMessage,
  checklistStepStatusMessages,
  checklistTitle,
} from "@t3tools/client-runtime/state/turn-item-presentation";
import { useMessages } from "gt-react";
import { useState } from "react";
import {
  ChevronDownIcon,
  CircleCheckIcon,
  CircleDotIcon,
  CircleIcon,
  ListTodoIcon,
} from "lucide-react";

import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Spinner } from "../ui/spinner";
import { cn } from "~/lib/utils";

function ChecklistStepIcon({
  status,
  live,
}: {
  status: OrchestrationV2PlanStep["status"];
  live: boolean;
}) {
  return (
    <span aria-hidden className="relative mt-0.5 size-3.5 shrink-0">
      {status === "pending" && <CircleIcon className="size-full" />}
      {status === "running" &&
        (live ? <Spinner size="sm" /> : <CircleDotIcon className="size-full" />)}
      <CircleCheckIcon
        className={cn(
          "absolute inset-0 size-full text-success-foreground motion-safe:transition-[opacity,scale] motion-safe:duration-200 motion-safe:ease-out",
          status === "completed" ? "scale-100 opacity-100" : "scale-75 opacity-0",
        )}
      />
    </span>
  );
}

export function TimelineWorkChecklist({
  steps,
  live,
}: {
  steps: ReadonlyArray<OrchestrationV2PlanStep>;
  live: boolean;
}) {
  const messages = useMessages();
  const [selection, setSelection] = useState<{ live: boolean; open: boolean } | null>(null);
  const open = selection?.live === live ? selection.open : live;
  const current = steps.find((step) => step.status === "running");

  return (
    <Collapsible
      open={open}
      onOpenChange={(next) => setSelection({ live, open: next })}
      render={<div className="py-1.5" data-work-checklist="" />}
    >
      <CollapsibleTrigger
        className={cn(
          "group/checklist flex items-center gap-2 rounded-md px-2 text-start text-xs hover:bg-accent focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
          live ? "min-h-8 w-full" : "min-h-7 border border-border text-muted-foreground",
        )}
      >
        <ListTodoIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        <span className={live ? "shrink-0 font-medium" : "sr-only"}>
          {messages(checklistTitle)}
        </span>
        {live && current && (
          <span className="min-w-0 truncate text-muted-foreground group-data-panel-open/checklist:hidden">
            <span aria-hidden className="me-1 inline-block align-[-0.1em]">
              <Spinner size="xs" />
            </span>
            <span className="sr-only">{messages(checklistStepStatusMessages.running)} </span>
            {current.text}
          </span>
        )}
        <span className="ms-auto shrink-0 text-muted-foreground tabular-nums">
          {messages(checklistProgressMessage(steps))}
        </span>
        <ChevronDownIcon
          aria-hidden
          className="size-3.5 shrink-0 text-muted-foreground group-data-panel-open/checklist:rotate-180 motion-safe:transition-transform motion-safe:duration-200"
        />
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <ol
          role="list"
          className="mt-1 max-h-[min(16rem,40dvh)] space-y-0.5 overflow-y-auto overscroll-contain rounded-lg border border-border bg-card/60 p-1.5"
        >
          {steps.map((step) => (
            <li
              key={step.id}
              data-status={step.status}
              className="flex items-start gap-2 rounded-md px-2 py-1 text-sm text-muted-foreground data-[status=running]:bg-accent/65 data-[status=running]:font-medium data-[status=running]:text-foreground motion-safe:transition-colors motion-safe:duration-150"
            >
              <ChecklistStepIcon status={step.status} live={live} />
              <span className="min-w-0 flex-1 wrap-anywhere">
                <span className="sr-only">
                  {messages(checklistStepStatusMessages[step.status])}{" "}
                </span>
                {step.text}
              </span>
            </li>
          ))}
        </ol>
      </CollapsiblePanel>
    </Collapsible>
  );
}
