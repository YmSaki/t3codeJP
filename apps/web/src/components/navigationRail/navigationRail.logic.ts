import type { ServerProvider, ServerProviderUsageWindow } from "@t3tools/contracts";
import { remainingPercent } from "@t3tools/shared/usageLimits";

import { isAppModalPage } from "../sidebar/mainAppLocation";

export type NavigationRailItem =
  | "home"
  | "worklog"
  | "plugins"
  | "issues"
  | "pullRequests"
  | "usage"
  | "settings";

const ITEM_BY_PATH: Readonly<Record<string, NavigationRailItem>> = {
  "/worklog": "worklog",
  "/plugins": "plugins",
  "/issues": "issues",
  "/pull-requests": "pullRequests",
  "/usage": "usage",
};

/** Threads, drafts and workspaces are all part of Home. */
export function resolveNavigationRailItem(pathname: string): NavigationRailItem {
  const item = ITEM_BY_PATH[pathname];
  if (item !== undefined) return item;
  return isAppModalPage(pathname) ? "settings" : "home";
}

export interface LowestRemainingLimit {
  readonly driver: ServerProvider["driver"];
  readonly window: ServerProviderUsageWindow;
  readonly remainingPercent: number;
}

/** The single window closest to running out, which is what the rail's gauge shows. */
export function resolveLowestRemainingLimit(
  accounts: ReadonlyArray<{
    readonly driver: ServerProvider["driver"];
    readonly limits: { readonly windows: ReadonlyArray<ServerProviderUsageWindow> };
  }>,
): LowestRemainingLimit | null {
  let lowest: LowestRemainingLimit | null = null;
  for (const account of accounts) {
    for (const window of account.limits.windows) {
      const remaining = remainingPercent(window);
      if (lowest === null || remaining < lowest.remainingPercent) {
        lowest = { driver: account.driver, window, remainingPercent: remaining };
      }
    }
  }
  return lowest;
}
