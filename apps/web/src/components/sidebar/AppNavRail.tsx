import { useAtomValue } from "@effect/atom-react";
import { collectLimitAccounts, collectLimitPools } from "@t3tools/shared/usageLimits";
import { useLocation, useNavigate, useRouter } from "@tanstack/react-router";
import { useGT } from "gt-react";
import {
  WorkflowIcon,
  CalendarDaysIcon,
  ChartNoAxesColumnIcon,
  HouseIcon,
  PuzzleIcon,
  SettingsIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { environmentPresentations } from "../../state/presentation";
import { useIssuesSupported, usePullRequestsSupported } from "../../state/environments";
import { readIssueListPreferences } from "../issue/issueListPreferences";
import { IssueGlyph } from "../issue/issuePresentation";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { readPullRequestListPreferences } from "../pullRequest/pullRequestListPreferences";
import { useWorkflowEnvironmentIds } from "../workflows/useWorkflowEnvironmentIds";
import { providerClients } from "../settings/providerDriverMeta";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { readUsagePagePreferences, saveUsagePagePreferences } from "../usage/usagePagePreferences";
import { useHandleNewThread } from "../../hooks/useHandleNewThread";
import { useEnvironmentIdentificationMode } from "../../hooks/useSettings";
import { resolveThreadActionProjectRef } from "../../lib/chatThreadActions";
import { cn } from "../../lib/utils";
import { SidebarStageBackdrop, useSidebarStageBackdropVariant } from "../SidebarStageBackdrop";
import { lowestRemainingLimit, resolveAppNavRailSection, startHomeChat } from "./AppNavRail.logic";

function RailItem({
  active,
  icon,
  label,
  tooltip = label,
  onClick,
}: {
  readonly active: boolean;
  readonly icon: ReactNode;
  readonly label: string;
  readonly tooltip?: ReactNode;
  readonly onClick: () => void;
}) {
  return (
    <SidebarMenuItem>
      <Tooltip>
        <TooltipTrigger
          render={
            <SidebarMenuButton
              aria-current={active ? "page" : undefined}
              aria-label={label}
              isActive={active}
              onClick={onClick}
              size="icon"
            >
              {icon}
            </SidebarMenuButton>
          }
        />
        <TooltipPopup side="right">{tooltip}</TooltipPopup>
      </Tooltip>
    </SidebarMenuItem>
  );
}

function RemainingRing({ percent }: { readonly percent: number }) {
  const radius = 13;
  const circumference = 2 * Math.PI * radius;
  return (
    <span aria-hidden className="relative flex size-7 items-center justify-center">
      <svg className="absolute inset-0 size-7 -rotate-90" viewBox="0 0 32 32">
        <circle
          cx="16"
          cy="16"
          r={radius}
          fill="none"
          stroke="currentColor"
          strokeOpacity={0.2}
          strokeWidth="3"
        />
        <circle
          cx="16"
          cy="16"
          r={radius}
          fill="none"
          stroke="currentColor"
          strokeDasharray={circumference}
          strokeDashoffset={circumference * (1 - percent / 100)}
          strokeLinecap="round"
          strokeWidth="3"
        />
      </svg>
      <ChartNoAxesColumnIcon className="size-3.5" />
    </span>
  );
}

function UsageLimitsRailItem({ active }: { readonly active: boolean }) {
  const gt = useGT();
  const navigate = useNavigate();
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  // Fixed at mount like the Usage page, so the rail never repaints on a timer.
  const [now] = useState(() => Date.now());
  const lowest = lowestRemainingLimit(collectLimitPools(collectLimitAccounts(presentations), now));
  const label = gt("Usage limits");
  const provider = lowest
    ? (providerClients.get(lowest.driver)?.label ?? String(lowest.driver))
    : null;
  return (
    <RailItem
      active={active}
      icon={lowest ? <RemainingRing percent={lowest.percent} /> : <ChartNoAxesColumnIcon />}
      label={
        lowest && provider
          ? gt("Usage limits: {percent}% left on {provider}", {
              percent: lowest.percent,
              provider,
            })
          : label
      }
      tooltip={
        lowest && provider ? (
          <span className="flex flex-col">
            <span className="font-medium">{label}</span>
            <span>
              {gt("{percent}% left on {provider}", { percent: lowest.percent, provider })}
            </span>
          </span>
        ) : (
          label
        )
      }
      onClick={() => {
        saveUsagePagePreferences({ ...readUsagePagePreferences(), metric: "limits" });
        void navigate({ to: "/usage" });
      }}
    />
  );
}

function HomeRailItem({ active }: { readonly active: boolean }) {
  const gt = useGT();
  const navigate = useNavigate();
  const router = useRouter();
  const { activeDraftThread, activeThread, defaultProjectRef, handleNewThread } =
    useHandleNewThread();
  return (
    <RailItem
      active={active}
      icon={<HouseIcon />}
      label={gt("Home")}
      onClick={() => {
        const clickedPath = router.state.location.pathname;
        // The open thread or draft project, else the last used one.
        const projectRef = resolveThreadActionProjectRef({
          activeDraftThread,
          activeThread: activeThread ?? undefined,
          defaultProjectRef,
          handleNewThread,
        });
        void startHomeChat({
          start: projectRef ? () => handleNewThread(projectRef) : null,
          isStillOnClickedPage: () => router.state.location.pathname === clickedPath,
          openIndex: () => void navigate({ to: "/" }),
        });
      }}
    />
  );
}

/** The stage backdrop spanning the rail and the thread list on wide layouts. */
export function AppNavRailBackdrop() {
  const variant = useSidebarStageBackdropVariant(useEnvironmentIdentificationMode());
  return variant ? (
    <div className="hidden md:contents">
      <SidebarStageBackdrop variant={variant} />
    </div>
  ) : null;
}

/** Switches between the app's top-level pages, left of the thread list on wide layouts. */
export function AppNavRail({ isElectron }: { readonly isElectron: boolean }) {
  const gt = useGT();
  const navigate = useNavigate();
  const section = useLocation({
    select: (location) => resolveAppNavRailSection(location.pathname),
  });
  const pullRequestsSupported = usePullRequestsSupported();
  const workflowsReachable = useWorkflowEnvironmentIds().length > 0;
  const issuesSupported = useIssuesSupported();

  return (
    <nav
      aria-label={gt("App navigation")}
      className="relative z-10 hidden w-(--app-nav-rail-width) shrink-0 flex-col items-center border-r border-sidebar-border pb-2 md:flex"
      data-app-nav-rail=""
    >
      {/* Keeps the sidebar toggle above the rail and the titlebar draggable. */}
      <div
        className={cn(
          "h-[var(--workspace-topbar-height)] w-full shrink-0",
          isElectron && "drag-region",
        )}
      />
      <SidebarMenu className="flex-1 items-center">
        <HomeRailItem active={section === "home"} />
        <RailItem
          active={section === "worklog"}
          icon={<CalendarDaysIcon />}
          label={gt("Worklog")}
          onClick={() => void navigate({ to: "/worklog" })}
        />
        {workflowsReachable ? (
          <RailItem
            active={section === "workflows"}
            icon={<WorkflowIcon />}
            label={gt("Workflows")}
            onClick={() => void navigate({ to: "/workflows" })}
          />
        ) : null}
        <RailItem
          active={section === "plugins"}
          icon={<PuzzleIcon />}
          label={gt("Plugins")}
          onClick={() => void navigate({ to: "/plugins" })}
        />
        {issuesSupported ? (
          <RailItem
            active={section === "issues"}
            icon={<IssueGlyph.issue />}
            label={gt("Issues", { $context: "sidebar link to the list of issues" })}
            onClick={() => void navigate({ to: "/issues", search: readIssueListPreferences() })}
          />
        ) : null}
        {pullRequestsSupported ? (
          <RailItem
            active={section === "pullRequests"}
            icon={<PullRequestGlyph.pullRequest />}
            label={gt("Pull requests")}
            onClick={() =>
              void navigate({ to: "/pull-requests", search: readPullRequestListPreferences() })
            }
          />
        ) : null}
      </SidebarMenu>
      <SidebarMenu className="items-center">
        <UsageLimitsRailItem active={section === "usage"} />
        <RailItem
          active={section === "settings"}
          icon={<SettingsIcon />}
          label={gt("Settings")}
          onClick={() => void navigate({ to: "/settings" })}
        />
      </SidebarMenu>
    </nav>
  );
}
