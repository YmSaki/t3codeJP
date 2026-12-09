import type { ServerProvider } from "@t3tools/contracts";
import { displayLimitWindows, type LimitPool } from "@t3tools/shared/usageLimits";

export type AppNavRailSection =
  | "home"
  | "worklog"
  | "issues"
  | "pullRequests"
  | "usage"
  | "settings";

export function resolveAppNavRailSection(pathname: string): AppNavRailSection {
  if (pathname === "/worklog") return "worklog";
  if (pathname === "/issues") return "issues";
  if (pathname === "/pull-requests") return "pullRequests";
  if (pathname === "/usage") return "usage";
  if (pathname === "/settings" || pathname.startsWith("/settings/")) return "settings";
  return "home";
}

/** The tightest window across every provider, which is what runs out first. */
export function lowestRemainingLimit(
  pools: readonly LimitPool[],
): { readonly percent: number; readonly driver: ServerProvider["driver"] } | null {
  let lowest: { percent: number; driver: ServerProvider["driver"] } | null = null;
  for (const pool of pools) {
    for (const window of displayLimitWindows(pool)) {
      const percent = Math.round(window.remainingPercent);
      if (lowest === null || percent < lowest.percent) lowest = { percent, driver: pool.driver };
    }
  }
  return lowest;
}
