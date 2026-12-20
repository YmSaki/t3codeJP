import { describe, expect, it } from "vite-plus/test";
import {
  approveWindowShare,
  canReleaseWindowObservation,
  requestWindowShare,
  type WindowShares,
} from "./WindowSharing.core.ts";

describe("window sharing", () => {
  const request = {
    connection: { authSessionId: "oauth-session", mcpSessionId: "mcp-session" },
    id: "grant",
    clientLabel: "External client",
    windowId: 1,
    windowTitle: "Workspace",
  };

  it("keeps one target per connection and requires consent from that window", () => {
    const pending = requestWindowShare([], request, 0, 7);
    const wrongWindow = approveWindowShare(pending, request.id, 2, 1);
    expect(wrongWindow[0]?.status).toBe("pending");
    expect(requestWindowShare(pending, { ...request, id: "next", windowId: 2 }, 2, 10)).toEqual(
      pending,
    );
    const active = approveWindowShare(wrongWindow, request.id, 1, 3);
    expect(active[0]?.status).toBe("active");
  });

  it("assigns different approval codes even if same-name requests draw the same number", () => {
    const first = requestWindowShare([], request, 0, 999_999);
    const both = requestWindowShare(
      first,
      {
        ...request,
        id: "other",
        connection: { ...request.connection, mcpSessionId: "other-session" },
      },
      1,
      999_999,
    );
    expect(both.map((share) => share.approvalCode)).toEqual(["999999", "000000"]);
    const approved = approveWindowShare(both, "other", request.windowId, 2);
    expect(approved.map((share) => share.status)).toEqual(["pending", "active"]);
  });

  it("drops a frame if its approval expired or was replaced during capture", () => {
    const pending = requestWindowShare([], request, 0, 7);
    const active: WindowShares = approveWindowShare(pending, request.id, 1, 100);
    const grant = active[0]!;
    expect(canReleaseWindowObservation(active, grant, 300_099)).toBe(true);
    expect(canReleaseWindowObservation(active, grant, 300_100)).toBe(false);
    expect(canReleaseWindowObservation([], grant, 150)).toBe(false);
    const replacement = approveWindowShare(
      requestWindowShare([], { ...request, id: "replacement" }, 150, 7),
      "replacement",
      1,
      160,
    );
    expect(canReleaseWindowObservation(replacement, grant, 170)).toBe(false);
  });
});
