import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { MetaProjectHierarchyTree } from "@t3tools/shared/metaProjectTree.core";
import { describe, expect, it } from "vite-plus/test";

import {
  canDropProjectIntoMetaProject,
  computeProjectDropAssignment,
  DEFAULT_SIDEBAR_META_PROJECT_EXPANSION,
  filterMetaProjectTree,
  formatEnvironmentBadgeLabel,
  isMetaProjectExpanded,
  makeMetaProjectDropId,
  makeSidebarProjectDragId,
  metaProjectMemberAvailability,
  metaProjectScopeKeys,
  threadSearchProjectTitles,
  scopedCheckoutRefs,
  parseMetaProjectDropId,
  resolveMetaProjectNewThreadTarget,
  parseSidebarProjectDragPayload,
  isActiveMetaProjectThread,
  summarizeMetaProjectCounts,
  toggleMetaProjectExpanded,
  toggleUncategorizedExpanded,
} from "./sidebarMetaProject.logic.ts";

const envLocal = "env-local" as EnvironmentId;
const envRemote = "env-remote" as EnvironmentId;
const projWeb = "proj-web" as ProjectId;
const projApi = "proj-api" as ProjectId;
const projSolo = "proj-solo" as ProjectId;
const thPm = "th-pm" as ThreadId;

it("keeps workspace and direct thread memberships in their environment when searching", () => {
  const titles = threadSearchProjectTitles(sampleTree.metaProjects);
  expect(titles({ environmentId: envLocal, projectId: projWeb, id: thPm }, "Web App")).toBe(
    "Core Platform / Web App",
  );
  expect(titles({ environmentId: envRemote, projectId: projWeb, id: thPm }, "Other")).toBe("Other");
  expect(titles({ environmentId: envLocal, projectId: projApi, id: thPm }, "API")).toBe(
    "Core Platform / API",
  );
});

const sampleTree: MetaProjectHierarchyTree = {
  metaProjects: [
    {
      metaProjectId: "mp-core",
      title: "Core Platform",
      description: "Main stack",
      pinned: true,
      archived: false,
      pmThreads: [
        {
          environmentId: envLocal,
          projectId: projWeb,
          threadId: thPm,
          title: "Release PM",
          role: "pm",
          environmentBadge: {
            environmentId: envLocal,
            label: "MacBook",
            isLocal: true,
            online: true,
          },
          updatedAt: "2026-03-01T10:00:00.000Z",
          isActive: true,
          missing: false,
        },
      ],
      crossCuttingThreads: [],
      repositories: [
        {
          environmentId: envLocal,
          projectId: projWeb,
          title: "Web App",
          workspaceRoot: "/work/web",
          role: "frontend",
          environmentBadge: {
            environmentId: envLocal,
            label: "MacBook",
            isLocal: true,
            online: true,
          },
          threads: [],
          missing: false,
        },
      ],
    },
    {
      metaProjectId: "mp-mobile",
      title: "Mobile Suite",
      description: null,
      pinned: false,
      archived: false,
      pmThreads: [],
      crossCuttingThreads: [],
      repositories: [],
    },
  ],
  uncategorizedRepositories: [
    {
      environmentId: envRemote,
      projectId: projSolo,
      title: "Sandbox CLI",
      workspaceRoot: "/srv/sandbox",
      environmentBadge: {
        environmentId: envRemote,
        label: "Build Box",
        isLocal: false,
        online: false,
      },
      threads: [],
    },
  ],
};

describe("sidebarMetaProject.logic", () => {
  it("toggles MetaProject and uncategorized expansion states purely", () => {
    const expanded = toggleMetaProjectExpanded(DEFAULT_SIDEBAR_META_PROJECT_EXPANSION, "mp-core");
    expect(isMetaProjectExpanded(expanded, "mp-core")).toBe(true);

    const collapsed = toggleMetaProjectExpanded(expanded, "mp-core");
    expect(isMetaProjectExpanded(collapsed, "mp-core")).toBe(false);

    const toggledUncat = toggleUncategorizedExpanded(collapsed);
    expect(toggledUncat.uncategorizedExpanded).toBe(false);
  });

  it("validates @dnd-kit drag payloads and computes project drop assignments", () => {
    const dragId = makeSidebarProjectDragId(envRemote, projApi);
    expect(dragId).toBe("meta-project-drag:env-remote:proj-api");

    const dropId = makeMetaProjectDropId("mp-mobile");
    expect(parseMetaProjectDropId(dropId)).toBe("mp-mobile");
    expect(parseMetaProjectDropId("other-id")).toBeNull();

    const parsed = parseSidebarProjectDragPayload({
      kind: "physical_project",
      environmentId: envLocal,
      projectId: projWeb,
      sourceMetaProjectId: "mp-core",
    });
    expect(parsed).not.toBeNull();

    expect(canDropProjectIntoMetaProject(parsed!, sampleTree.metaProjects[0]!)).toEqual({
      allowed: false,
      reason: "same_meta_project",
    });

    const dupInTarget = parseSidebarProjectDragPayload({
      kind: "physical_project",
      environmentId: envLocal,
      projectId: projWeb,
      sourceMetaProjectId: null,
    });
    expect(canDropProjectIntoMetaProject(dupInTarget!, sampleTree.metaProjects[0]!)).toEqual({
      allowed: false,
      reason: "already_member",
    });

    const assignment = computeProjectDropAssignment(parsed!, sampleTree.metaProjects[1]!, "mobile");
    expect(assignment).toEqual({
      shouldAdd: true,
      shouldRemoveFromSource: true,
      sourceMetaProjectId: "mp-core",
      targetMetaProjectId: "mp-mobile",
      environmentId: envLocal,
      projectId: projWeb,
      role: "mobile",
    });
  });

  it("summarizes counts, formats environment badges, and filters the hierarchy tree", () => {
    expect(summarizeMetaProjectCounts(sampleTree)).toEqual({
      metaProjectCount: 2,
      categorizedRepositoryCount: 1,
      uncategorizedRepositoryCount: 1,
      activePmThreadCount: 1,
      activeCrossCuttingThreadCount: 0,
    });

    expect(
      formatEnvironmentBadgeLabel(sampleTree.uncategorizedRepositories[0]!.environmentBadge, {
        offlineSuffix: "offline",
      }),
    ).toBe("Build Box (offline)");

    const filtered = filterMetaProjectTree(sampleTree, "sandbox");
    expect(filtered.metaProjects).toEqual([]);
    expect(filtered.uncategorizedRepositories.map((r) => r.projectId)).toEqual(["proj-solo"]);
  });

  it("marks a workspace thread row active only in its own environment", () => {
    const row = { environmentId: envLocal, threadId: "th-pm" as ThreadId };
    expect(isActiveMetaProjectThread(row, row)).toBe(true);
    expect(isActiveMetaProjectThread(row, { ...row, environmentId: envRemote })).toBe(false);
    expect(isActiveMetaProjectThread(row, null)).toBe(false);
  });

  it("starts a new thread directly only on a sole reachable member, never on another", () => {
    const member = (environmentId: EnvironmentId, projectId: ProjectId) => ({
      environmentId,
      projectId,
    });
    const projects = [
      { environmentId: envLocal, id: projWeb, archivedAt: null },
      { environmentId: envRemote, id: projWeb, archivedAt: null },
      { environmentId: envLocal, id: projApi, archivedAt: "2026-03-01T10:00:00.000Z" },
    ];
    const local = member(envLocal, projWeb);
    const remote = member(envRemote, projWeb);
    const archived = member(envLocal, projApi);
    const deleted = member(envLocal, projSolo);
    const availabilityOf = (connected: readonly EnvironmentId[]) => (ref: typeof local) =>
      metaProjectMemberAvailability(ref, { projects, connectedEnvironmentIds: new Set(connected) });

    const cases = [
      { members: [local], connected: [envLocal], expected: { kind: "start", member: local } },
      { members: [remote], connected: [envLocal], expected: { kind: "choose" } },
      { members: [deleted], connected: [envLocal], expected: { kind: "choose" } },
      { members: [archived], connected: [envLocal], expected: { kind: "choose" } },
      { members: [local, remote], connected: [envLocal], expected: { kind: "choose" } },
      { members: [], connected: [envLocal], expected: { kind: "none" } },
    ] as const;
    for (const { members, connected, expected } of cases) {
      const target = resolveMetaProjectNewThreadTarget(members, availabilityOf(connected));
      expect(target.kind).toBe(expected.kind);
      if (expected.kind === "start") expect(target).toEqual(expected);
    }

    // Same project id and title on two machines stay two choices, each with its own state.
    const choice = resolveMetaProjectNewThreadTarget(
      [local, remote, deleted, archived],
      availabilityOf([envLocal]),
    );
    expect(choice).toEqual({
      kind: "choose",
      options: [
        { member: local, availability: "ready" },
        { member: remote, availability: "offline" },
        { member: deleted, availability: "missing" },
        { member: archived, availability: "missing" },
      ],
    });
  });

  it("scopes the thread list to the project groups that hold a workspace's members", () => {
    const groups = [
      { projectKey: "api", memberProjectRefs: [{ environmentId: envLocal, projectId: projApi }] },
      {
        projectKey: "web",
        memberProjectRefs: [
          { environmentId: envLocal, projectId: projWeb },
          { environmentId: envRemote, projectId: projWeb },
        ],
      },
    ];
    expect(
      metaProjectScopeKeys(
        [
          { environmentId: envRemote, projectId: projWeb },
          { environmentId: envLocal, projectId: projWeb },
          { environmentId: envRemote, projectId: projApi },
        ],
        groups,
      ),
    ).toEqual(["web"]);
    // The group is the folder; its conversations come only from the members in it.
    expect(scopedCheckoutRefs(groups, [`${envLocal}:${projWeb}`])).toEqual([
      { environmentId: envLocal, projectId: projWeb },
    ]);
    expect(scopedCheckoutRefs(groups, [])).toHaveLength(3);
  });
});
