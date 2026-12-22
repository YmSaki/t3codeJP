import { describe, expect, it, vi } from "vite-plus/test";

import {
  resolveAppNavRailSection,
  startHomeChat,
  type AppNavRailSection,
} from "./AppNavRail.logic";

describe("resolveAppNavRailSection", () => {
  const cases: ReadonlyArray<readonly [string, AppNavRailSection]> = [
    ["/", "home"],
    ["/env-1/thread-1", "home"],
    ["/draft/draft-1", "home"],
    ["/workspace/meta-1", "home"],
    ["/workflows", "workflows"],
    ["/workflows-old", "home"],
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
    expect(resolveAppNavRailSection(pathname)).toBe(item);
  });
});

describe("startHomeChat", () => {
  it.each([
    ["opens the index when there is no project to start in", null, true, 1],
    ["opens the index when the start is abandoned", () => Promise.resolve(null), true, 1],
    ["opens the index when the start throws", () => Promise.reject(new Error("boom")), true, 1],
    ["stays put once the user has left the page", () => Promise.resolve(null), false, 0],
    ["stays on the opened draft", () => Promise.resolve({ draftId: "d" }), true, 0],
  ] as const)("%s", async (_name, start, stillOnPage, indexOpens) => {
    const openIndex = vi.fn();
    await startHomeChat({ start, isStillOnClickedPage: () => stillOnPage, openIndex });
    expect(openIndex).toHaveBeenCalledTimes(indexOpens);
  });
});
