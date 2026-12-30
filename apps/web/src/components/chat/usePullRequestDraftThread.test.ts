import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it, vi } from "vite-plus/test";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { usePullRequestDraftThread } from "./usePullRequestDraftThread";

vi.mock("gt-react", async (importOriginal) => {
  const gt = await importOriginal<typeof import("gt-react")>();
  return { ...gt, useMessages: () => gt.mSource };
});

const navigate = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }));
vi.mock("../../hooks/useStableCallback", () => ({ useStableCallback: (fn: unknown) => fn }));
vi.mock("./ChatOverlayHosts", () => ({ openPullRequestThreadDialog: () => {} }));
vi.mock("../../composerDraftStore", async (original) => {
  const actual = await original<typeof import("../../composerDraftStore")>();
  const store = actual.useComposerDraftStore;
  // Reads the real store outside React; the hook only selects stable actions from it.
  const useStore = Object.assign(
    (selector: (state: ReturnType<typeof store.getState>) => unknown) => selector(store.getState()),
    store,
  );
  return { ...actual, useComposerDraftStore: useStore };
});
vi.mock("@t3tools/client-runtime/state/project-grouping", () => ({
  deriveLogicalProjectKeyFromSettings: () => "same-repo",
}));

const project = {
  id: ProjectId.make("project-a"),
  environmentId: EnvironmentId.make("environment-a"),
  workspaceRoot: "/repo-a",
} as EnvironmentProject;
const a = scopeProjectRef(project.environmentId, project.id);
const b = scopeProjectRef(EnvironmentId.make("environment-b"), ProjectId.make("project-b"));

describe("usePullRequestDraftThread", () => {
  it.each([false, true])(
    "checks a pull request out into the open checkout draft (folder draft elsewhere: %s)",
    async (folderDraft) => {
      navigate.mockClear();
      useComposerDraftStore.setState({
        draftsByThreadKey: {},
        draftThreadsByThreadKey: {},
        logicalProjectDraftThreadKeyByLogicalProjectKey: {},
      });
      const store = useComposerDraftStore.getState();
      const draftId = DraftId.make("draft-checkout");
      store.setProjectDraftThreadId(a, draftId, {
        threadId: ThreadId.make("thread-checkout"),
        environmentSelection: "manual",
      });
      const folderId = DraftId.make("draft-folder");
      if (folderDraft) {
        store.setLogicalProjectDraftThreadId("same-repo", b, folderId, {
          threadId: ThreadId.make("thread-folder"),
        });
        store.setPrompt(folderId, "folder text");
      }

      await usePullRequestDraftThread({
        routeKind: "draft",
        draftId,
        settings: {} as never,
        projectGroupingSettings: {} as never,
        activeProject: project,
        activeThreadKey: null,
        isServerThread: false,
        canCheckoutPullRequestIntoThread: true,
      }).handlePreparedPullRequestThreadStable({
        branch: "pr-7",
        worktreePath: null,
        pullRequestUrl: "https://example.test/pull/7",
      });

      expect(navigate).not.toHaveBeenCalled();
      expect(store.getDraftSession(draftId)).toMatchObject({
        environmentId: a.environmentId,
        projectId: a.projectId,
        branch: "pr-7",
        environmentSelection: "manual",
      });
      if (folderDraft) {
        expect(store.getDraftSession(folderId)).toMatchObject({
          environmentId: b.environmentId,
          branch: null,
        });
      }
    },
  );
});
