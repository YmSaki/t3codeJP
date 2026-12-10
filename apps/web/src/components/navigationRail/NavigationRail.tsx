import { useAtomValue } from "@effect/atom-react";
import { providerClients } from "@t3tools/client-runtime/provider-clients";
import { collectLimitAccounts } from "@t3tools/shared/usageLimits";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { Atom } from "effect/reactivity";
import { useGT } from "gt-react";
import { CalendarDaysIcon, GaugeIcon, HouseIcon, PuzzleIcon, SettingsIcon } from "lucide-react";
import type { ReactNode } from "react";

import { isElectron } from "../../env";
import { observeResize } from "../../lib/observeResize";
import { cn } from "../../lib/utils";
import { useIssuesSupported, usePullRequestsSupported } from "../../state/environments";
import { environmentPresentations } from "../../state/presentation";
import { readIssueListPreferences } from "../issue/issueListPreferences";
import { IssueGlyph } from "../issue/issuePresentation";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { readPullRequestListPreferences } from "../pullRequest/pullRequestListPreferences";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { barColor } from "../usage/UsageLimits";
import {
  isSameLowestRemainingLimit,
  resolveLowestRemainingLimit,
  resolveNavigationRailItem,
  type NavigationRailItem,
} from "./navigationRail.logic";

// Provider pushes rebuild the presentations; the rail re-renders only when its gauge changes.
const lowestRemainingLimitAtom = Atom.make((get) =>
  resolveLowestRemainingLimit(
    collectLimitAccounts(get(environmentPresentations.presentationsWithProvidersAtom)),
    Date.now(),
  ),
).pipe(
  Atom.withEquality(isSameLowestRemainingLimit),
  Atom.withLabel("navigation-rail:lowest-remaining-limit"),
);

function RailItem({
  item,
  active,
  label,
  tooltip = label,
  onSelect,
  children,
}: {
  readonly item: NavigationRailItem;
  readonly active: NavigationRailItem;
  readonly label: string;
  readonly tooltip?: ReactNode;
  readonly onSelect: () => Promise<void>;
  readonly children: ReactNode;
}) {
  const isActive = item === active;
  // Home stays reachable from a thread, which also counts as Home.
  const reselects = item === "home";
  return (
    <SidebarMenuItem>
      <Tooltip>
        <TooltipTrigger
          render={
            <SidebarMenuButton
              aria-current={isActive ? "page" : undefined}
              aria-label={label}
              isActive={isActive}
              onClick={() => {
                if (!isActive || reselects) void onSelect();
              }}
              size="icon"
            >
              {children}
            </SidebarMenuButton>
          }
        />
        <TooltipPopup side="right">{tooltip}</TooltipPopup>
      </Tooltip>
    </SidebarMenuItem>
  );
}

function UsageGauge({ remainingPercent, color }: { remainingPercent: number; color: string }) {
  return (
    <span className="relative flex size-6 items-center justify-center">
      <svg aria-hidden className="absolute inset-0 size-6 -rotate-90" viewBox="0 0 24 24">
        <circle className="stroke-border" cx="12" cy="12" fill="none" r="10.5" strokeWidth="2" />
        <circle
          cx="12"
          cy="12"
          fill="none"
          pathLength={100}
          r="10.5"
          // A style, not the stroke attribute, so a var() fallback colour resolves.
          style={{ stroke: color }}
          strokeDasharray={`${remainingPercent} 100`}
          strokeLinecap="round"
          strokeWidth="2"
        />
      </svg>
      <span className="relative text-4xs font-medium tabular-nums">{remainingPercent}</span>
    </span>
  );
}

/** Desktop-width app navigation left of the thread sidebar; phones use the bottom bar instead. */
export function NavigationRail({
  onWidthChange,
}: {
  readonly onWidthChange: (width: number) => void;
}) {
  const gt = useGT();
  // The sidebar's width limits leave room for the rail, which is hidden (0 wide) on phones.
  const observeWidth = (rail: HTMLElement) =>
    observeResize(rail, ([entry]) => {
      if (entry) onWidthChange(entry.borderBoxSize[0]?.inlineSize ?? rail.offsetWidth);
    });
  const navigate = useNavigate();
  const active = useLocation({
    select: (location) => resolveNavigationRailItem(location.pathname),
  });
  const pullRequestsSupported = usePullRequestsSupported();
  const issuesSupported = useIssuesSupported();
  const lowestLimit = useAtomValue(lowestRemainingLimitAtom);
  const usageLabel = gt("Usage");
  const usageDetail = lowestLimit
    ? `${providerClients.get(lowestLimit.driver)?.label ?? lowestLimit.driver} · ${lowestLimit.label} · ${gt("{remaining}% left", { remaining: lowestLimit.remainingPercent })}`
    : null;

  return (
    <nav
      aria-label={gt("Main navigation")}
      className="relative z-20 hidden h-dvh w-(--navigation-rail-width) shrink-0 flex-col items-center border-r border-sidebar-border bg-sidebar surface-grain pb-3 text-sidebar-foreground md:flex"
      data-app-sidebar=""
      data-navigation-rail=""
      ref={observeWidth}
    >
      <div
        className={cn(
          "h-[var(--workspace-topbar-height)] w-full shrink-0",
          isElectron && "drag-region",
        )}
      />
      <SidebarMenu className="items-center">
        <RailItem
          item="home"
          active={active}
          label={gt("Home")}
          onSelect={() => navigate({ to: "/" })}
        >
          <HouseIcon />
        </RailItem>
        <RailItem
          item="worklog"
          active={active}
          label={gt("Worklog")}
          onSelect={() => navigate({ to: "/worklog" })}
        >
          <CalendarDaysIcon />
        </RailItem>
        <RailItem
          item="plugins"
          active={active}
          label={gt("Plugins")}
          onSelect={() => navigate({ to: "/plugins" })}
        >
          <PuzzleIcon />
        </RailItem>
        {issuesSupported ? (
          <RailItem
            item="issues"
            active={active}
            label={gt("Issues", { $context: "sidebar link to the list of issues" })}
            onSelect={() => navigate({ to: "/issues", search: readIssueListPreferences() })}
          >
            <IssueGlyph.issue />
          </RailItem>
        ) : null}
        {pullRequestsSupported ? (
          <RailItem
            item="pullRequests"
            active={active}
            label={gt("Pull requests")}
            onSelect={() =>
              navigate({ to: "/pull-requests", search: readPullRequestListPreferences() })
            }
          >
            <PullRequestGlyph.pullRequest />
          </RailItem>
        ) : null}
      </SidebarMenu>
      <SidebarMenu className="mt-auto items-center">
        <RailItem
          item="usage"
          active={active}
          label={usageDetail ? `${usageLabel} · ${usageDetail}` : usageLabel}
          tooltip={
            <span className="flex flex-col">
              <span className="font-medium">{usageLabel}</span>
              {usageDetail ? <span className="text-muted-foreground">{usageDetail}</span> : null}
            </span>
          }
          onSelect={() => navigate({ to: "/usage" })}
        >
          {lowestLimit ? (
            <UsageGauge
              color={barColor(lowestLimit.driver)}
              remainingPercent={lowestLimit.remainingPercent}
            />
          ) : (
            <GaugeIcon />
          )}
        </RailItem>
        <RailItem
          item="settings"
          active={active}
          label={gt("Settings")}
          onSelect={() => navigate({ to: "/settings" })}
        >
          <SettingsIcon />
        </RailItem>
      </SidebarMenu>
    </nav>
  );
}
