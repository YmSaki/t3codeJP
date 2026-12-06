import type { OrchestrationV2PlanStep } from "@t3tools/contracts";
import {
  checklistProgressMessage,
  checklistStepStatusMessages,
  checklistTitle,
} from "@t3tools/client-runtime/state/turn-item-presentation";
import { useMessages } from "gt-react";
import {
  ChevronDownIcon,
  CircleCheckIcon,
  CircleDotIcon,
  CircleIcon,
  ListTodoIcon,
} from "lucide-react";

import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";

const stepIcons = { completed: CircleCheckIcon, running: CircleDotIcon, pending: CircleIcon };

export function ComposerWorkChecklist({
  steps,
}: {
  steps: ReadonlyArray<OrchestrationV2PlanStep>;
}) {
  const messages = useMessages();
  const current = steps.find((step) => step.status === "running");

  return (
    <Collapsible
      render={
        <div className="mb-1.5 overflow-hidden rounded-xl border border-border bg-card text-sm" />
      }
    >
      <CollapsibleTrigger className="group/checklist flex min-h-9 w-full items-center gap-2 rounded-[inherit] px-3 py-1.5 text-start hover:bg-accent/45 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring">
        <ListTodoIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        <span className="shrink-0 font-medium">{messages(checklistTitle)}</span>
        {current && (
          <span className="min-w-0 truncate text-muted-foreground group-data-panel-open/checklist:invisible">
            <CircleDotIcon aria-hidden className="me-1 inline size-3 align-[-0.1em]" />
            <span className="sr-only">{messages(checklistStepStatusMessages.running)} </span>
            {current.text}
          </span>
        )}
        <span className="ms-auto shrink-0 text-xs text-muted-foreground tabular-nums">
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
          className="max-h-[min(13rem,25dvh)] space-y-0.5 overflow-y-auto overscroll-contain border-t border-border px-2 py-1.5"
        >
          {steps.map((step) => {
            const Icon = stepIcons[step.status];
            return (
              <li
                key={step.id}
                data-status={step.status}
                className="flex items-start gap-2 rounded-md px-2 py-1 text-muted-foreground data-[status=running]:bg-accent/65 data-[status=running]:text-foreground motion-safe:transition-colors motion-safe:duration-150"
              >
                <Icon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
                <span className="min-w-0 flex-1 wrap-anywhere">{step.text}</span>
                <span className="mt-0.5 shrink-0 text-xs text-muted-foreground">
                  {messages(checklistStepStatusMessages[step.status])}
                </span>
              </li>
            );
          })}
        </ol>
      </CollapsiblePanel>
    </Collapsible>
  );
}
