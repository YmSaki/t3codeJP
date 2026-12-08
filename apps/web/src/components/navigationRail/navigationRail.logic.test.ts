import { ProviderDriverKind, type ServerProviderUsageWindow } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  resolveLowestRemainingLimit,
  resolveNavigationRailItem,
  type NavigationRailItem,
} from "./navigationRail.logic";

const window = (
  id: string,
  kind: ServerProviderUsageWindow["kind"],
  usedPercent: number,
): ServerProviderUsageWindow => ({ id, kind, label: id, usedPercent });

describe("resolveNavigationRailItem", () => {
  const cases: ReadonlyArray<readonly [string, NavigationRailItem]> = [
    ["/", "home"],
    ["/env-1/thread-1", "home"],
    ["/draft/draft-1", "home"],
    ["/workspace/meta-1", "home"],
    ["/worklog", "worklog"],
    ["/plugins", "plugins"],
    ["/issues", "issues"],
    ["/pull-requests", "pullRequests"],
    ["/usage", "usage"],
    ["/settings", "settings"],
    ["/settings/providers", "settings"],
    // Near misses stay on Home rather than lighting an unrelated item.
    ["/issuesx", "home"],
    ["/pull-requests-archive", "home"],
    ["/settings-foo", "home"],
    ["/usage/x", "home"],
    ["/worklogs", "home"],
    ["/plugins/x", "home"],
  ];

  it.each(cases)("maps %s to %s", (pathname, item) => {
    expect(resolveNavigationRailItem(pathname)).toBe(item);
  });
});

describe("resolveLowestRemainingLimit", () => {
  it("picks the window with the least quota left across accounts", () => {
    const codex = ProviderDriverKind.make("codex");
    const claude = ProviderDriverKind.make("claudeAgent");
    const result = resolveLowestRemainingLimit([
      {
        driver: codex,
        limits: { windows: [window("5h", "session", 10), window("week", "weekly", 40)] },
      },
      { driver: claude, limits: { windows: [window("claude-week", "weekly", 72.4)] } },
    ]);
    expect(result).toEqual({
      driver: claude,
      window: window("claude-week", "weekly", 72.4),
      remainingPercent: 28,
    });
  });

  it("returns null when no account reports a window", () => {
    expect(resolveLowestRemainingLimit([])).toBeNull();
    expect(
      resolveLowestRemainingLimit([
        { driver: ProviderDriverKind.make("codex"), limits: { windows: [] } },
      ]),
    ).toBeNull();
  });
});
