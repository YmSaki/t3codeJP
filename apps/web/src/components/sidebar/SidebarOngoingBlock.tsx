import { resolveThreadListStatus } from "@t3tools/client-runtime/state/thread-status";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react";
import { memo } from "react";
import { cn } from "~/lib/utils";
import type { SidebarThreadSummary } from "../../types";
import { resolveSidebarRowAccessibility } from "../Sidebar.logic";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { TopStatusIcon, resolveThreadStatusPresentation } from "./SidebarThreadRow";

const ONGOING_SHELF_ROW = "shelf:ongoing";

const SidebarOngoingRow = memo(function SidebarOngoingRow(props: {
  thread: SidebarThreadSummary;
  projectDisplayName: string | null;
  /** Set for a thread on another environment than the one this client opens by default. */
  environmentLabel: string | null;
  isActive: boolean;
  onOpenThread: (threadRef: ScopedThreadRef) => void;
}) {
  const { thread } = props;
  const threadRef = scopeThreadRef(thread.environmentId, thread.id);
  // A guest waiting doesn't hide that the agent is still working.
  const status = resolveThreadListStatus({ ...thread, pendingGuestMessageCount: 0 });
  const topStatus = resolveThreadStatusPresentation(useGT(), {
    // A thread held through the Working exit grace has no live status of its own.
    status:
      status === "approval" ||
      status === "input" ||
      status === "action" ||
      status === "preparing" ||
      status === "waiting"
        ? status
        : "working",
    goal: thread.goal?.status === "active",
    usageLimitResumeScheduled: false,
    woke: false,
    unread: false,
  });
  const owner = [props.projectDisplayName, props.environmentLabel]
    .filter((part) => part !== null)
    .join(" · ");
  // Never the current page: the thread's own row is, and workspace focus lands on the first one.
  const accessibility = resolveSidebarRowAccessibility({
    title: thread.title,
    statusLabel: topStatus?.label ?? null,
    projectDisplayName: owner === "" ? null : owner,
    isActive: false,
  });
  return (
    <li className="list-none">
      <button
        type="button"
        data-sidebar-row={`ongoing:${scopedThreadKey(threadRef)}`}
        data-sidebar-parent={ONGOING_SHELF_ROW}
        data-testid="sidebar-ongoing-row"
        aria-label={accessibility.label}
        onClick={() => props.onOpenThread(threadRef)}
        className={cn(
          "flex min-h-9 w-full cursor-pointer items-center gap-2 rounded-md px-2.5 py-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          props.isActive ? "bg-sidebar-row-active" : "hover:bg-sidebar-row-hover",
        )}
      >
        {topStatus ? (
          <TopStatusIcon icon={topStatus.icon} className={cn("size-4", topStatus.className)} />
        ) : null}
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-sm font-medium text-foreground">{thread.title}</span>
          {owner === "" ? null : (
            <span className="truncate text-xs text-sidebar-muted-foreground">{owner}</span>
          )}
        </span>
        {topStatus ? (
          <span className={cn("shrink-0 text-xs font-medium", topStatus.className)}>
            {topStatus.label}
          </span>
        ) : null}
      </button>
    </li>
  );
});

/**
 * Shortcuts to the threads that need the user or are working, above the thread list.
 * Each thread keeps its own row further down; these rows only open it.
 */
export const SidebarOngoingBlock = memo(function SidebarOngoingBlock(props: {
  needsUser: readonly SidebarThreadSummary[];
  working: readonly SidebarThreadSummary[];
  /** Folds the working rows. Rows that need the user stay listed. */
  expanded: boolean;
  onToggle: () => void;
  routeThreadKey: string | null;
  currentEnvironmentId: string | null;
  projectDisplayNameByKey: ReadonlyMap<string, string>;
  environmentLabelById: ReadonlyMap<string, string>;
  onOpenThread: (threadRef: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  const count = props.needsUser.length + props.working.length;
  if (count === 0) return null;
  const rows = props.expanded ? [...props.needsUser, ...props.working] : props.needsUser;
  return (
    <>
      <li className="mx-0.5 list-none">
        <CollapsibleSectionHeader
          data-sidebar-row={ONGOING_SHELF_ROW}
          data-testid="sidebar-ongoing-toggle"
          onClick={props.onToggle}
          expanded={props.expanded}
          accessory={<span className="font-normal tabular-nums">{count}</span>}
        >
          {gt({ context: "sidebar section" })`Needs you and working`}
        </CollapsibleSectionHeader>
      </li>
      {rows.map((thread) => {
        const threadKey = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
        return (
          <SidebarOngoingRow
            key={threadKey}
            thread={thread}
            projectDisplayName={
              props.projectDisplayNameByKey.get(`${thread.environmentId}:${thread.projectId}`) ??
              null
            }
            environmentLabel={
              thread.environmentId === props.currentEnvironmentId
                ? null
                : (props.environmentLabelById.get(thread.environmentId) ?? null)
            }
            isActive={props.routeThreadKey === threadKey}
            onOpenThread={props.onOpenThread}
          />
        );
      })}
      <li aria-hidden className="mx-2.5 my-1.5 h-px list-none bg-sidebar-border/60" />
    </>
  );
});
