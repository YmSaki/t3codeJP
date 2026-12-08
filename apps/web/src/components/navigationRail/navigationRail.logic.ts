import type { ServerProvider } from "@t3tools/contracts";
import {
  collectLimitPools,
  displayLimitWindows,
  type LimitAccount,
} from "@t3tools/shared/usageLimits";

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
  readonly label: string;
  readonly remainingPercent: number;
}

/** The Usage page's pooled window closest to running out, which the rail's gauge shows. */
export function resolveLowestRemainingLimit(
  accounts: readonly LimitAccount[],
  now: number,
): LowestRemainingLimit | null {
  let lowest: LowestRemainingLimit | null = null;
  for (const pool of collectLimitPools(accounts, now)) {
    for (const window of displayLimitWindows(pool)) {
      if (lowest === null || window.remainingPercent < lowest.remainingPercent) {
        lowest = {
          driver: pool.driver,
          label: window.label,
          remainingPercent: window.remainingPercent,
        };
      }
    }
  }
  return lowest;
}

export function isSameLowestRemainingLimit(
  left: LowestRemainingLimit | null,
  right: LowestRemainingLimit | null,
): boolean {
  return (
    left?.driver === right?.driver &&
    left?.label === right?.label &&
    left?.remainingPercent === right?.remainingPercent
  );
}
