import { describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { T3ProjectFile } from "@t3tools/contracts/t3ProjectFile";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { AnyRouter } from "@tanstack/react-router";
import { DraftId, retargetDraftProject, useComposerDraftStore } from "../composerDraftStore";
import { readPendingWorkspaceDefault } from "../lib/draftWorkspaceDefaults";
import { createNewThreadHandler } from "./useHandleNewThread";
import { useProjectRemoval } from "./useProjectRemoval";

const state = vi.hoisted(() => ({
  archived: false,
  commands: [] as unknown[],
  deletedUploads: [] as string[],
  delayed: false,
  reading: Promise.withResolvers<void>(),
  finish: (_value: T3ProjectFile | null) => {},
  fileRead: Promise.resolve<T3ProjectFile | null>(null),
}));
vi.mock("../rpc/atomRegistry", () => ({
  appAtomRegistry: {
    get: (atom: unknown) => (atom === "connected" ? ["environment-a", "environment-b"] : new Map()),
  },
}));
vi.mock("../state/server", () => ({ environmentServerConfigsAtom: {} }));
vi.mock("../previewStateStore", async (original) => ({
  ...(await original<typeof import("../previewStateStore")>()),
  readThreadPreviewState: () => ({ sessions: {} }),
}));
vi.mock("../state/presentation", () => ({
  environmentSummaries: { connectedEnvironmentIdsAtom: "connected" },
}));
vi.mock("../state/entities", () => {
  const projects = [
    ["a", "a"],
    ["b", "b"],
    ["c", "a"],
    ["d", "a"],
  ].map(([project, environment]) => ({
    id: `project-${project}`,
    environmentId: `environment-${environment}`,
    workspaceRoot: `/repo-${project}`,
    archivedAt: null,
  }));
  return {
    readProjects: () => projects,
    readProject: (ref: { environmentId: string; projectId: string }) => {
      const project = projects.find(
        (project) => project.environmentId === ref.environmentId && project.id === ref.projectId,
      );
      return project
        ? { ...project, archivedAt: state.archived ? "2026-12-02T00:00:00.000Z" : null }
        : null;
    },
    readThreadShell: () => null,
    readShellSnapshotSequence: () => undefined,
    readThreadShells: () => [],
    waitForProjectRemoval: async () => {},
  };
});
vi.mock("../state/projects", () => ({
  defaultProjectFallbackReadyAtom: () => true,
  projectEnvironment: { delete: "project.delete" },
}));
vi.mock("../state/olderSettledShelf", () => ({
  readUnloadedThreadCount: () => 0,
  readProjectThreadCount: () => ({ count: 0, complete: true }),
}));
// Removal runs for real against the draft store; only its I/O is stubbed.
vi.mock("gt-react", async (original) => ({
  ...(await original<typeof import("gt-react")>()),
  useGT: () => (text: TemplateStringsArray) => text[0],
  useMessages: () => (text: string) => text,
}));
vi.mock("../localApi", () => ({
  readLocalApi: () => ({ dialogs: { confirm: async () => true } }),
}));
// Uploads are released for real; only the server's delete request is recorded.
vi.mock("@t3tools/client-runtime/state/attachments", async (original) => ({
  ...(await original<typeof import("@t3tools/client-runtime/state/attachments")>()),
  deletePendingAttachmentUpload: ({ attachmentId }: { attachmentId: string }) => {
    state.deletedUploads.push(attachmentId);
  },
}));
vi.mock("../state/session", () => ({
  readEnvironmentScope: () => true,
  readPreparedConnection: () => null,
}));
vi.mock("../state/attachments", () => ({ attachmentEnvironment: { remove: {} } }));
vi.mock("../state/assets", () => ({ assetEnvironment: {} }));
vi.mock("../connection/catalog", () => ({ environmentCatalog: {} }));
vi.mock("../state/environments", () => ({ usePrimaryEnvironmentId: () => null }));
vi.mock("../state/metaProjects", () => ({ metaProjectEnvironment: {} }));
vi.mock("../state/use-orchestration-command", () => ({
  useOrchestrationCommand: (command: unknown) => async (input: unknown) => {
    state.commands.push([command, input]);
    return { _tag: "Success", value: undefined };
  },
}));
vi.mock("./useProjectGroupUpdate", () => ({
  checkProjectConnection: () => null,
  checkProjectAccess: () => null,
  reportProjectFailure: () => {},
}));
vi.mock("../lib/t3ProjectFileDefaults", () => ({
  peekT3ProjectFile: () => undefined,
  readT3ProjectFile: () => {
    state.reading.resolve();
    return state.delayed ? state.fileRead : Promise.resolve(null);
  },
}));
vi.mock("./useSettings", () => ({ getClientSettings: () => ({}) }));
vi.mock("@t3tools/client-runtime/state/project-grouping", () => ({
  deriveLogicalProjectKeyFromSettings: () => "same-repo",
  selectProjectGroupingSettings: () => ({}),
}));

const a = scopeProjectRef(EnvironmentId.make("environment-a"), ProjectId.make("project-a"));
const b = scopeProjectRef(EnvironmentId.make("environment-b"), ProjectId.make("project-b"));
const c = scopeProjectRef(EnvironmentId.make("environment-a"), ProjectId.make("project-c"));
const d = scopeProjectRef(EnvironmentId.make("environment-a"), ProjectId.make("project-d"));
const manual = { environmentSelection: "manual" } as const;
function setup() {
  state.archived = false;
  state.commands = [];
  state.deletedUploads = [];
  state.delayed = false;
  state.reading = Promise.withResolvers<void>();
  state.fileRead = new Promise((resolve) => {
    state.finish = resolve;
  });
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
    stickyModelSelectionByProvider: {},
    stickyOptionsByModelByProvider: {},
    stickyActiveProvider: null,
  });
  const router = {
    state: { location: { href: "/" }, matches: [{ params: {} }] },
    navigate: vi.fn(async ({ params }: { params: { draftId: string } }) => {
      router.state.location.href = `/draft/${params.draftId}`;
      router.state.matches = [{ params: {} }];
    }),
    buildLocation: ({ params }: { params: { draftId: string } }) => ({
      href: `/draft/${params.draftId}`,
    }),
  };
  return {
    router,
    open: createNewThreadHandler(router as unknown as AnyRouter),
    store: useComposerDraftStore.getState(),
  };
}
function invest(draftId: DraftId, text: string) {
  const store = useComposerDraftStore.getState();
  store.setPrompt(draftId, text);
  const file = new File([text], `${draftId}.txt`, { type: "text/plain" });
  store.addFiles(draftId, [
    {
      type: "file",
      id: `${draftId}-file`,
      name: file.name,
      mimeType: file.type,
      sizeBytes: file.size,
      file,
    },
  ]);
  store.setDraftThreadContext(draftId, {
    branch: `branch-${draftId}`,
    worktreePath: `/worktrees/${draftId}`,
    envMode: "worktree",
    startFromOrigin: true,
  });
}

describe("manual new thread with composerDraftStore", () => {
  it.each(["typing", "branch", "worktree", "mode", "move"])(
    "opens before t3.json and respects changes while it loads: %s",
    async (change) => {
      const { router, open, store } = setup();
      state.delayed = true;
      const opening = open(a, manual);
      await Promise.race([state.reading.promise, opening]);
      expect(router.state.location.href).toMatch(/^\/draft\//);
      const { draftId } = (await opening)!;
      const pending = readPendingWorkspaceDefault(draftId);
      expect(pending).not.toBeNull();
      const mode = store.getDraftSession(draftId)!.envMode === "local" ? "worktree" : "local";
      store.setPrompt(draftId, "keep this text");
      if (change === "branch")
        store.setDraftThreadContext(draftId, { branch: "release", workspaceExplicit: true });
      if (change === "worktree")
        store.setDraftThreadContext(draftId, {
          worktreePath: "/worktrees/release",
          envMode: "worktree",
        });
      if (change === "mode") store.setDraftThreadContext(draftId, { envMode: mode });
      if (change === "move") retargetDraftProject(draftId, c, "same-repo");
      const before = store.getDraftSession(draftId);
      expect(readPendingWorkspaceDefault(draftId) !== null).toBe(change === "typing");
      state.finish({
        defaultThreadEnvMode: change === "mode" ? (mode === "local" ? "worktree" : "local") : mode,
      });
      await pending;
      expect(readPendingWorkspaceDefault(draftId)).toBeNull();
      if (change === "typing") {
        expect(store.getDraftSession(draftId)).toMatchObject({
          envMode: mode,
          projectId: a.projectId,
          environmentId: a.environmentId,
          environmentSelection: "manual",
        });
      } else {
        expect(store.getDraftSession(draftId)).toEqual(before);
      }
      expect(store.getComposerDraft(draftId)?.prompt).toBe("keep this text");
      expect(router.navigate).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["stored", "raced"] as const)(
    "a %s folder draft chosen for its checkout stays there with its text when that checkout is removed",
    async (path) => {
      const { open, store } = setup();
      const folderId = DraftId.make("draft-folder");
      const registerFolderDraft = () => {
        store.setLogicalProjectDraftThreadId("same-repo", a, folderId, {
          threadId: ThreadId.make("thread-folder"),
        });
        invest(folderId, "folder text");
      };
      let opened;
      if (path === "stored") {
        registerFolderDraft();
        opened = await open(a, manual);
      } else {
        // Another opener registers the folder draft while this open waits for the project file.
        state.delayed = true;
        const pending = open(a, manual);
        registerFolderDraft();
        state.finish(null);
        opened = await pending;
      }
      expect(opened?.draftId).toBe(folderId);
      const composer = store.getComposerDraft(folderId);
      expect(store.getDraftSession(folderId)).toMatchObject({
        environmentId: a.environmentId,
        projectId: a.projectId,
        logicalProjectKey: `${a.environmentId}:${a.projectId}`,
        branch: `branch-${folderId}`,
        worktreePath: `/worktrees/${folderId}`,
        environmentSelection: "manual",
      });

      await useProjectRemoval().removeProjectMembers({
        members: [{ environmentId: a.environmentId, id: a.projectId, title: "A" } as never],
        scopeMemberCount: 1,
        allMembers: [
          { environmentId: a.environmentId, id: a.projectId, title: "A" } as never,
          { environmentId: b.environmentId, id: b.projectId, title: "B" } as never,
        ],
        displayName: "Repo",
      });

      expect(store.getDraftSession(folderId)).toMatchObject({
        environmentId: a.environmentId,
        projectId: a.projectId,
      });
      expect(store.getComposerDraft(folderId)).toEqual(composer);
      expect(composer?.prompt).toBe("folder text");
      expect(composer?.files).toHaveLength(1);
      // Only A's removal is dispatched, and nothing is left to send from B.
      expect(state.commands).toEqual([["project.delete", expect.anything()]]);
      expect(store.getDraftSessionByProjectRef(b)).toBeNull();
    },
  );

  it.each([
    ["no checkout remains", [], ["upload-folder"]],
    ["the folder moves to a checkout on the same machine", [c], []],
    ["the folder moves to another machine", [b], ["upload-folder"]],
  ] as const)(
    "a reloaded chosen draft keeps its uploads and checkout through removing A and then C when %s",
    async (_label, remaining, deleted) => {
      const { open, store } = setup();
      const reloaded = (draftId: DraftId, uploadId: string) =>
        store.addFiles(draftId, [
          {
            type: "file",
            id: `${draftId}-file`,
            name: `${uploadId}.txt`,
            mimeType: "text/plain",
            sizeBytes: 4,
            file: null,
            uploadedAttachmentId: uploadId,
            uploadEnvironmentId: a.environmentId,
          },
        ]);
      const chosenId = DraftId.make("draft-chosen");
      store.setLogicalProjectDraftThreadId("same-repo", a, chosenId, {
        threadId: ThreadId.make("thread-chosen"),
      });
      store.setPrompt(chosenId, "chosen text");
      reloaded(chosenId, "upload-chosen");
      expect((await open(a, manual))?.draftId).toBe(chosenId);
      const folderId = DraftId.make("draft-folder");
      store.setLogicalProjectDraftThreadId("same-repo", a, folderId, {
        threadId: ThreadId.make("thread-folder"),
      });
      reloaded(folderId, "upload-folder");
      const chosenFiles = store.getComposerDraft(chosenId)?.files;
      const asMember = (ref: typeof a, title: string) =>
        ({ environmentId: ref.environmentId, id: ref.projectId, title }) as never;

      const { removeProjectMembers } = useProjectRemoval();
      await removeProjectMembers({
        members: [asMember(a, "A")],
        scopeMemberCount: 1,
        allMembers: [asMember(a, "A"), ...remaining.map((ref) => asMember(ref, "other"))],
        displayName: "Repo",
      });
      // The draft's project picker chooses C on the same machine; then C goes too, leaving D.
      retargetDraftProject(chosenId, c, "same-repo");
      await removeProjectMembers({
        members: [asMember(c, "C")],
        scopeMemberCount: 1,
        allMembers: [asMember(c, "C"), asMember(d, "D")],
        displayName: "Repo",
      });

      expect(state.deletedUploads).toEqual(deleted);
      // Still C's, so its send stops at the missing project instead of reaching D.
      expect(store.getDraftSession(chosenId)).toMatchObject({
        environmentId: c.environmentId,
        projectId: c.projectId,
        logicalProjectKey: `${c.environmentId}:${c.projectId}`,
        environmentSelection: "manual",
      });
      expect(store.getComposerDraft(chosenId)?.prompt).toContain("chosen text");
      expect(store.getComposerDraft(chosenId)?.files).toEqual(chosenFiles);
      expect(chosenFiles?.[0]).toMatchObject({
        file: null,
        uploadedAttachmentId: "upload-chosen",
        uploadEnvironmentId: a.environmentId,
      });
    },
  );

  it.each([
    ["project picker", false],
    ["environment switch", false],
    ["project picker", true],
    ["environment switch", true],
  ] as const)(
    "a chosen draft moved from A to another machine by the %s stays there when that checkout is removed (B has a picked branch: %s)",
    async (entry, bHasBranch) => {
      const { open, store } = setup();
      // B's own draft with only a branch and worktree picked, which the move must not discard.
      const bDraft = bHasBranch ? (await open(b, manual))! : null;
      if (bDraft) {
        store.setDraftThreadContext(bDraft.draftId, {
          branch: "b-branch",
          worktreePath: "/worktrees/b",
          envMode: "worktree",
        });
      }
      const bSession = bDraft ? store.getDraftSession(bDraft.draftId) : null;
      const chosen = (await open(a, manual))!;
      invest(chosen.draftId, "chosen text");
      if (entry === "project picker") retargetDraftProject(chosen.draftId, b, "same-repo");
      // What the composer's environment picker writes for a draft that moves machine.
      else
        store.setDraftThreadContext(chosen.draftId, {
          projectRef: b,
          environmentSelection: "manual",
          loadBalancedEnvironmentId: null,
        });
      const composer = store.getComposerDraft(chosen.draftId);
      if (bDraft) {
        expect(store.getDraftSession(bDraft.draftId)).toEqual(bSession);
        expect(bSession).toMatchObject({ branch: "b-branch", worktreePath: "/worktrees/b" });
        // Opening B still finds its own draft with that branch and worktree.
        expect((await open(b, manual))?.draftId).toBe(bDraft.draftId);
        expect(store.getDraftSession(bDraft.draftId)).toEqual(bSession);
      }

      await useProjectRemoval().removeProjectMembers({
        members: [{ environmentId: b.environmentId, id: b.projectId, title: "B" } as never],
        scopeMemberCount: 1,
        allMembers: [
          { environmentId: b.environmentId, id: b.projectId, title: "B" } as never,
          { environmentId: a.environmentId, id: a.projectId, title: "A" } as never,
        ],
        displayName: "Repo",
      });

      // Still B's, so its send stops at the missing project instead of reaching A.
      expect(store.getDraftSession(chosen.draftId)).toMatchObject({
        environmentId: b.environmentId,
        projectId: b.projectId,
        logicalProjectKey: `${b.environmentId}:${b.projectId}`,
        environmentSelection: "manual",
      });
      expect(store.getComposerDraft(chosen.draftId)).toEqual(composer);
      expect(composer?.prompt).toBe("chosen text");
      expect(composer?.files).toHaveLength(1);
      expect(store.getDraftSessionByProjectRef(a)).toBeNull();
      expect(state.commands).toEqual([["project.delete", expect.anything()]]);
    },
  );

  it("opens a checkout's own draft before a folder draft on the same checkout", async () => {
    const { open, store } = setup();
    const folderId = DraftId.make("draft-folder");
    store.setLogicalProjectDraftThreadId("same-repo", a, folderId, {
      threadId: ThreadId.make("thread-folder"),
    });
    const ownId = DraftId.make("draft-own");
    store.setProjectDraftThreadId(a, ownId, { threadId: ThreadId.make("thread-own") });
    invest(ownId, "A text");
    const folder = store.getDraftSession(folderId);
    expect((await open(a, manual))?.draftId).toBe(ownId);
    expect(store.getDraftSession(folderId)).toEqual(folder);
  });

  it.each([false, true])(
    "resumes each checkout's draft with its text and checkout after A to B to A (empty: %s)",
    async (empty) => {
      const { open, store } = setup();
      const first = (await open(a, manual))!;
      if (empty) {
        store.setDraftThreadContext(first.draftId, {
          branch: "branch-a",
          worktreePath: "/worktrees/a",
          envMode: "worktree",
        });
      } else invest(first.draftId, "A text");
      const firstSession = store.getDraftSession(first.draftId);
      const firstComposer = store.getComposerDraft(first.draftId);
      const second = (await open(b, manual))!;
      expect(second.draftId).not.toBe(first.draftId);
      invest(second.draftId, "B text");
      const secondSession = store.getDraftSession(second.draftId);
      const secondComposer = store.getComposerDraft(second.draftId);
      expect(await open(a, manual)).toEqual(first);
      expect(await open(b, manual)).toEqual(second);
      expect(store.getDraftSession(first.draftId)).toMatchObject({
        ...firstSession!,
        environmentId: a.environmentId,
        projectId: a.projectId,
        environmentSelection: "manual",
      });
      expect(store.getComposerDraft(first.draftId)).toEqual(firstComposer);
      expect(store.getDraftSession(second.draftId)).toMatchObject({
        ...secondSession!,
        environmentId: b.environmentId,
        projectId: b.projectId,
        environmentSelection: "manual",
      });
      expect(store.getComposerDraft(second.draftId)).toEqual(secondComposer);
    },
  );

  it.each([false, true])(
    "leaves another checkout's empty draft where it is (current route: %s)",
    async (current) => {
      const { open, store, router } = setup();
      const otherId = DraftId.make("draft-b");
      store.setLogicalProjectDraftThreadId("same-repo", b, otherId, {
        threadId: ThreadId.make("thread-b"),
        branch: "keep-b",
        worktreePath: "/worktrees/b",
        envMode: "worktree",
        startFromOrigin: true,
      });
      const before = store.getDraftSession(otherId);
      if (current) {
        router.state.location.href = `/draft/${otherId}`;
        router.state.matches = [{ params: { draftId: otherId } } as never];
      }
      const opened = await open(a, manual);
      expect(opened?.draftId).not.toBe(otherId);
      expect(store.getDraftSession(otherId)).toEqual(before);
      expect(store.getDraftSessionByProjectRef(b)?.draftId).toBe(otherId);
    },
  );

  it.each(["same", "same-open", "other", "other-open", "archived"])(
    "settles a delayed open against the checkouts as they are now: %s",
    async (change) => {
      const { open, store, router } = setup();
      router.state.location.href = "/workspace/release";
      state.delayed = true;
      const pending = open(a, manual);
      const racedId = DraftId.make("draft-raced");
      const same = change.startsWith("same");
      if (change === "archived") state.archived = true;
      else {
        store.setLogicalProjectDraftThreadId("same-repo", same ? a : b, racedId, {
          threadId: ThreadId.make("thread-raced"),
          branch: "keep-raced",
          worktreePath: "/worktrees/raced",
          envMode: "worktree",
        });
        if (change.endsWith("-open")) router.state.location.href = `/draft/${racedId}`;
      }
      const before = store.getDraftSession(racedId);
      state.finish(null);
      const opened = await pending;
      if (change === "archived" || change.endsWith("-open")) {
        expect(opened).toEqual(same ? { draftId: racedId, threadId: "thread-raced" } : null);
        expect(router.navigate).not.toHaveBeenCalled();
        expect(Object.keys(useComposerDraftStore.getState().draftThreadsByThreadKey)).toEqual(
          change === "archived" ? [] : [racedId],
        );
      } else if (same) expect(opened?.draftId).toBe(racedId);
      else expect(opened?.draftId).not.toBe(racedId);
      if (same)
        expect(store.getDraftSession(racedId)).toMatchObject({
          ...before,
          logicalProjectKey: `${a.environmentId}:${a.projectId}`,
          environmentSelection: "manual",
          loadBalancedEnvironmentId: null,
        });
      else expect(store.getDraftSession(racedId)).toEqual(before);
    },
  );
});
