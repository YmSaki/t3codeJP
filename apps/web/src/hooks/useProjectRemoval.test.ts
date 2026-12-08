import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { describe, expect, it, vi } from "vite-plus/test";
import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import type { SidebarProjectGroupMember } from "../sidebarProjectGrouping";
import { useProjectRemoval } from "./useProjectRemoval";

vi.mock("gt-react", async (original) => ({
  ...(await original<typeof import("gt-react")>()),
  useGT: () => (text: string) => text,
}));
vi.mock("../localApi", () => ({
  readLocalApi: () => ({ dialogs: { confirm: async () => true } }),
}));
vi.mock("../lib/composerDraftUploads", () => ({ releaseProjectDraftUploads: () => {} }));
vi.mock("../state/entities", () => ({
  readThreadShells: () => [],
  waitForProjectRemoval: async () => {},
}));
vi.mock("../state/environments", () => ({ usePrimaryEnvironmentId: () => null }));
vi.mock("../state/metaProjects", () => ({ metaProjectEnvironment: {} }));
vi.mock("../state/olderSettledShelf", () => ({ readProjectThreadCount: () => 0 }));
vi.mock("../state/projects", () => ({ projectEnvironment: {} }));
vi.mock("../state/use-orchestration-command", () => ({
  useOrchestrationCommand: () => async () => ({ _tag: "Success", value: undefined }),
}));
vi.mock("./useProjectGroupUpdate", () => ({
  checkProjectAccess: () => null,
  reportProjectFailure: () => {},
}));

const member = (suffix: string) =>
  ({
    environmentId: EnvironmentId.make(`environment-${suffix}`),
    id: ProjectId.make(`project-${suffix}`),
    title: `Repo ${suffix}`,
  }) as SidebarProjectGroupMember;
const a = member("a");
const b = member("b");

describe("useProjectRemoval", () => {
  it.each([
    ["manual", "typed text", { environmentId: a.environmentId, projectId: a.id }],
    ["manual", "", { environmentId: a.environmentId, projectId: a.id }],
    ["auto", "typed text", { environmentId: b.environmentId, projectId: b.id }],
  ] as const)(
    "leaves a %s draft (text: %j) on the removed checkout only when it was chosen",
    async (environmentSelection, prompt, target) => {
      useComposerDraftStore.setState({
        draftsByThreadKey: {},
        draftThreadsByThreadKey: {},
        logicalProjectDraftThreadKeyByLogicalProjectKey: {},
      });
      const store = useComposerDraftStore.getState();
      const draftId = DraftId.make("draft-a");
      store.setLogicalProjectDraftThreadId(
        "same-repo",
        scopeProjectRef(a.environmentId, a.id),
        draftId,
        { threadId: ThreadId.make("thread-a"), environmentSelection },
      );
      store.setPrompt(draftId, prompt);

      await useProjectRemoval().removeProjectMembers({
        members: [a],
        scopeMemberCount: 1,
        allMembers: [a, b],
        displayName: "Repo",
      });

      expect(store.getDraftSession(draftId)).toMatchObject({
        ...target,
        environmentSelection: "manual",
      });
      expect(store.getComposerDraft(draftId)?.prompt ?? "").toBe(prompt);
    },
  );
});
