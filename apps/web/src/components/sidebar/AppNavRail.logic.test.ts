import { describe, expect, it, vi } from "vite-plus/test";

import { startHomeChat } from "./AppNavRail.logic";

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
