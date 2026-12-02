import { describe, expect, it } from "vite-plus/test";
import {
  approveWindowShare,
  canReleaseWindowImage,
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
    const pending = requestWindowShare([], request, 0);
    const wrongWindow = approveWindowShare(pending, request.id, 2, 1);
    expect(wrongWindow[0]?.status).toBe("pending");
    expect(requestWindowShare(pending, { ...request, id: "next", windowId: 2 }, 2)).toEqual(
      pending,
    );
    const active = approveWindowShare(wrongWindow, request.id, 1, 3);
    expect(active[0]?.status).toBe("active");
  });

  it("drops a frame if its approval expired or was replaced during capture", () => {
    const pending = requestWindowShare([], request, 0);
    const active: WindowShares = approveWindowShare(pending, request.id, 1, 100);
    const grant = active[0]!;
    expect(canReleaseWindowImage(active, grant, 300_099)).toBe(true);
    expect(canReleaseWindowImage(active, grant, 300_100)).toBe(false);
    expect(canReleaseWindowImage([], grant, 150)).toBe(false);
    const replacement = approveWindowShare(
      requestWindowShare([], { ...request, id: "replacement" }, 150),
      "replacement",
      1,
      160,
    );
    expect(canReleaseWindowImage(replacement, grant, 170)).toBe(false);
  });
});
