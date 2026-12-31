import type { ServerProvider } from "@t3tools/contracts/server";
import { displayLimitWindows, type LimitPool } from "@t3tools/shared/usageLimits";

export type AppNavRailSection =
  | "home"
  | "workflows"
  | "worklog"
  | "plugins"
  | "issues"
  | "pullRequests"
  | "usage"
  | "settings";

export function resolveAppNavRailSection(pathname: string): AppNavRailSection {
  if (pathname === "/workflows") return "workflows";
  if (pathname === "/worklog") return "worklog";
  if (pathname === "/plugins") return "plugins";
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

/**
 * Starts Home's new chat. A start that is abandoned (null) or throws while the user is still on
 * the page they clicked from hands over to the index page, which retries and offers Try again.
 */
export async function startHomeChat(options: {
  readonly start: (() => Promise<unknown>) | null;
  readonly isStillOnClickedPage: () => boolean;
  readonly openIndex: () => void;
}): Promise<void> {
  let opened: unknown = null;
  if (options.start) {
    try {
      opened = await options.start();
    } catch {
      opened = null;
    }
  }
  if (opened === null && options.isStillOnClickedPage()) options.openIndex();
}
