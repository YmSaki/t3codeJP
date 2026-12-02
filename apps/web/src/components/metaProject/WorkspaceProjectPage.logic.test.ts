import { expect, it } from "vite-plus/test";

import { workspaceThreadListState } from "./WorkspaceProjectPage.logic";

it("only reports an empty workspace after all conversation sources are exhausted", () => {
  const ready = { available: true, listedCount: 0, remaining: 0, loading: false, failed: false };
  const cases = [
    { input: { ...ready, remaining: 4 }, expected: "unloaded" },
    { input: { ...ready, loading: true }, expected: "loading" },
    { input: { ...ready, failed: true }, expected: "failed" },
    { input: { ...ready, available: false }, expected: "unavailable" },
    { input: { ...ready, listedCount: 1, remaining: 4 }, expected: "populated" },
    { input: ready, expected: "empty" },
  ];
  for (const { input, expected } of cases) {
    expect(workspaceThreadListState(input)).toBe(expected);
  }
});
