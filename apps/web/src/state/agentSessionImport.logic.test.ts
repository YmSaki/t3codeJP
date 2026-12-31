import { minuteTick } from "@t3tools/client-runtime/clock";
import { filterImportProjectCandidates } from "@t3tools/client-runtime/state/agentSessionImport";
import type { AgentSessionProjectCandidateExtended } from "@t3tools/contracts/agentSessions";
import { expect, it, vi } from "vite-plus/test";

import { getNowMinuteMs } from "../hooks/useNowMinute";

it("filters candidates at the 30-day UTC cutoff in Japan", () => {
  vi.stubEnv("TZ", "Asia/Tokyo");
  try {
    using _minute = vi.spyOn(minuteTick, "getSnapshot").mockReturnValue("2026-12-03T13:42");
    const atCutoff: AgentSessionProjectCandidateExtended = {
      path: "/workspace/at-cutoff",
      normalizedPath: "/workspace/at-cutoff",
      title: "At cutoff",
      sources: ["cursor"],
      threadCount: 1,
      messageCount: 1,
      ruleFileCount: 0,
      lastActiveAt: "2026-11-03T13:42:00.000Z",
      alreadyImported: false,
    };
    const beforeCutoff: AgentSessionProjectCandidateExtended = {
      ...atCutoff,
      path: "/workspace/before-cutoff",
      normalizedPath: "/workspace/before-cutoff",
      title: "Before cutoff",
      lastActiveAt: "2026-11-03T13:41:59.999Z",
    };
    expect(
      filterImportProjectCandidates([atCutoff, beforeCutoff], {
        timeWindow: "30d",
        nowMs: getNowMinuteMs(),
      }),
    ).toEqual([atCutoff]);
  } finally {
    vi.unstubAllEnvs();
  }
});
