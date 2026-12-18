import { describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { AnyRouter } from "@tanstack/react-router";
import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { createNewThreadHandler } from "./useHandleNewThread";

const state = vi.hoisted(() => ({
  archived: false,
  delayed: false,
  finish: (_value: null) => {},
  fileRead: Promise.resolve<null>(null),
}));
vi.mock("../rpc/atomRegistry", () => ({
  appAtomRegistry: {
    get: (atom: unknown) => (atom === "connected" ? ["environment-a", "environment-b"] : new Map()),
  },
}));
vi.mock("../state/server", () => ({ environmentServerConfigsAtom: {} }));
vi.mock("../state/presentation", () => ({
  environmentSummaries: { connectedEnvironmentIdsAtom: "connected" },
}));
vi.mock("../state/entities", () => {
  const projects = ["a", "b"].map((suffix) => ({
    id: `project-${suffix}`,
    environmentId: `environment-${suffix}`,
    workspaceRoot: `/repo-${suffix}`,
    archivedAt: null,
  }));
  return {
    readProjects: () => projects,
    readProject: (ref: { environmentId: string }) => {
      const project = projects.find((project) => project.environmentId === ref.environmentId);
      return project
        ? { ...project, archivedAt: state.archived ? "2026-12-02T00:00:00.000Z" : null }
        : null;
    },
    readThreadShell: () => null,
    readThreadShells: () => [],
  };
});
vi.mock("../state/projects", () => ({ defaultProjectFallbackReadyAtom: () => true }));
vi.mock("../state/olderSettledShelf", () => ({ readUnloadedThreadCount: () => 0 }));
vi.mock("../components/Sidebar.logic", () => ({
  orderItemsByPreferredIds: ({ items }: { items: unknown[] }) => items,
}));
vi.mock("../lib/t3ProjectFileDefaults", () => ({
  readT3ProjectFile: () => (state.delayed ? state.fileRead : Promise.resolve(null)),
}));
vi.mock("./useSettings", () => ({ getClientSettings: () => ({}) }));
vi.mock("@t3tools/client-runtime/state/project-grouping", () => ({
  deriveLogicalProjectKeyFromSettings: () => "same-repo",
  selectProjectGroupingSettings: () => ({}),
}));
vi.mock("../uiStateStore", () => ({ legacyProjectCwdPreferenceKey: () => "same-repo" }));

const a = scopeProjectRef(EnvironmentId.make("environment-a"), ProjectId.make("project-a"));
const b = scopeProjectRef(EnvironmentId.make("environment-b"), ProjectId.make("project-b"));
const manual = { environmentSelection: "manual" } as const;
function setup() {
  state.archived = false;
  state.delayed = false;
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
  const image = new File(["image"], `${draftId}.png`, { type: "image/png" });
  store.addImage(draftId, {
    type: "image",
    id: `${draftId}-image`,
    name: image.name,
    mimeType: image.type,
    sizeBytes: image.size,
    file: image,
    previewUrl: `blob:${draftId}`,
  });
  store.setDraftThreadContext(draftId, {
    branch: `branch-${draftId}`,
    worktreePath: `/worktrees/${draftId}`,
    envMode: "worktree",
    startFromOrigin: true,
  });
}

describe("manual new thread with composerDraftStore", () => {
  it.each([false, true])(
    "resumes both physical drafts with their text, attachments and checkout after A to B to A (logical index: %s)",
    async (logicalIndex) => {
      const { open, store } = setup();
      const first = (await open(a, manual))!;
      invest(first.draftId, "A text");
      if (logicalIndex) store.setLogicalProjectDraftThreadId("same-repo", a, first.draftId);
      const firstSession = store.getDraftSession(first.draftId);
      const firstComposer = store.getComposerDraft(first.draftId);
      expect(firstComposer?.images).toHaveLength(1);
      expect(firstComposer?.files).toHaveLength(1);
      const second = (await open(b, manual))!;
      invest(second.draftId, "B text");
      if (logicalIndex) store.setLogicalProjectDraftThreadId("same-repo", b, second.draftId);
      const secondSession = store.getDraftSession(second.draftId);
      const secondComposer = store.getComposerDraft(second.draftId);
      expect(secondComposer?.images).toHaveLength(1);
      expect(secondComposer?.files).toHaveLength(1);
      expect(second.draftId).not.toBe(first.draftId);
      expect(await open(a, manual)).toEqual(first);
      expect(await open(b, manual)).toEqual(second);
      expect(store.getDraftSession(first.draftId)).toMatchObject(firstSession!);
      expect(store.getComposerDraft(first.draftId)).toEqual(firstComposer);
      expect(store.getDraftSession(second.draftId)).toMatchObject(secondSession!);
      expect(store.getComposerDraft(second.draftId)).toEqual(secondComposer);
    },
  );

  it.each([false, true])(
    "preserves another physical empty draft's checkout (current route: %s)",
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
    "resolves delayed manual opens against current physical state: %s",
    async (change) => {
      const { open, store, router } = setup();
      router.state.location.href = "/projects/workspace-a";
      state.delayed = true;
      const pending = open(a, manual);
      const racedId = DraftId.make("draft-raced");
      if (change === "archived") state.archived = true;
      else {
        store.setLogicalProjectDraftThreadId(
          "same-repo",
          change.startsWith("same") ? a : b,
          racedId,
          {
            threadId: ThreadId.make("thread-raced"),
            branch: "keep-raced",
            worktreePath: "/worktrees/raced",
            envMode: "worktree",
          },
        );
        if (change.endsWith("-open")) router.state.location.href = `/draft/${racedId}`;
      }
      const before = store.getDraftSession(racedId);
      state.finish(null);
      const opened = await pending;
      if (change === "archived" || change === "other-open") {
        expect(opened).toBeNull();
        expect(router.state.location.href).toBe(
          change === "archived" ? "/projects/workspace-a" : `/draft/${racedId}`,
        );
        expect(router.navigate).not.toHaveBeenCalled();
        expect(Object.keys(useComposerDraftStore.getState().draftThreadsByThreadKey)).toEqual(
          change === "archived" ? [] : [racedId],
        );
      } else if (change.startsWith("same")) expect(opened?.draftId).toBe(racedId);
      else expect(opened?.draftId).not.toBe(racedId);
      if (change === "same")
        expect(store.getDraftSession(racedId)).toMatchObject({
          ...before,
          environmentSelection: "manual",
          loadBalancedEnvironmentId: null,
        });
      else expect(store.getDraftSession(racedId)).toEqual(before);
    },
  );
});
