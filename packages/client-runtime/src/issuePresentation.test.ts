import type { IssueDetail, IssueState } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { issueWriteAccess } from "./issuePresentation.ts";

const workflow: ReadonlyArray<IssueState> = [
  { category: "open", name: "Backlog" },
  { category: "open", name: "Todo" },
  { category: "open", name: "In Progress" },
  { category: "closed", name: "Done", closeReason: "completed" },
  { category: "closed", name: "Canceled", closeReason: "canceled" },
  { category: "closed", name: "Duplicate", closeReason: "duplicate" },
];

function issue(overrides: {
  writable?: boolean;
  readOnlyReason?: IssueDetail["readOnlyReason"];
  setState?: boolean;
  states?: typeof workflow;
}) {
  return {
    writable: overrides.writable ?? true,
    readOnlyReason: overrides.readOnlyReason,
    state: { category: "open", name: "Todo" },
    states: overrides.states ?? workflow,
    capabilities: {},
    viewerPermissions: { setState: overrides.setState ?? true },
  } as unknown as IssueDetail;
}

describe("issueWriteAccess", () => {
  it("offers every other state of the issue's workflow, in the tracker's order", () => {
    expect(issueWriteAccess(issue({}), true).states.map((state) => state.name)).toEqual([
      "Backlog",
      "In Progress",
      "Done",
      "Canceled",
      "Duplicate",
    ]);
  });

  it("offers no state when the issue cannot be moved", () => {
    expect(issueWriteAccess(issue({ setState: false }), true).states).toEqual([]);
    expect(issueWriteAccess(issue({ writable: false }), true).states).toEqual([]);
    expect(issueWriteAccess(issue({}), false).states).toEqual([]);
    expect(issueWriteAccess(issue({ states: [] }), true).states).toEqual([]);
  });

  it("names the server's reason a read-only issue cannot be changed", () => {
    const outside = "This issue is outside every project's own scope, so it is read-only here.";
    expect(
      [
        issue({}),
        // A server that predates the reason reports only that the issue is read-only.
        issue({ writable: false }),
        issue({ writable: false, readOnlyReason: "outside-scope" }),
        issue({ writable: false, readOnlyReason: "scope-unverified" }),
      ].map((detail) => issueWriteAccess(detail, true).blocked),
    ).toEqual([
      null,
      outside,
      outside,
      "This issue's repository could not be matched to its project, so it is read-only here. Refresh to try again.",
    ]);
    expect(
      issueWriteAccess(issue({ writable: false, readOnlyReason: "scope-unverified" }), false)
        .blocked,
    ).toBe("Writing to this tracker needs the source-control write scope.");
  });
});
