import { ProviderDriverKind, type ServerProviderUsageWindow } from "@t3tools/contracts";
import type { LimitAccount } from "@t3tools/shared/usageLimits";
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
  const now = Date.parse("2026-12-01T00:00:00.000Z");
  const account = (
    key: string,
    driver: string,
    windows: ReadonlyArray<ServerProviderUsageWindow>,
  ): LimitAccount => ({
    key,
    driver: ProviderDriverKind.make(driver),
    displayName: key,
    email: undefined,
    plan: undefined,
    accentColor: undefined,
    environments: [],
    sourceLabel: null,
    redeem: null,
    limits: { checkedAt: "2026-12-01T00:00:00.000Z", windows },
  });

  it("shows the pooled window with the least quota left, as the Usage page pools it", () => {
    const result = resolveLowestRemainingLimit(
      [
        // Two Codex accounts pool to half their weekly quota, not the drained account's 0%.
        account("codex-a", "codex", [window("week", "weekly", 100)]),
        account("codex-b", "codex", [window("week", "weekly", 0)]),
        account("claude", "claudeAgent", [
          window("5h", "session", 10),
          window("claude-week", "weekly", 72.4),
        ]),
      ],
      now,
    );
    expect(result).toEqual({
      driver: ProviderDriverKind.make("claudeAgent"),
      label: "claude-week",
      remainingPercent: 28,
    });
  });

  it("returns null when no account reports a window", () => {
    expect(resolveLowestRemainingLimit([], now)).toBeNull();
    expect(resolveLowestRemainingLimit([account("codex", "codex", [])], now)).toBeNull();
  });
});
