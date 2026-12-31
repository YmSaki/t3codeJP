import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { describe, expect, it, vi } from "vite-plus/test";
import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import type { SidebarProjectGroupMember } from "../sidebarProjectGrouping";
import { useProjectRemoval } from "./useProjectRemoval";

vi.mock("gt-react", async (original) => ({
  ...(await original<typeof import("gt-react")>()),
  useGT: () => (text: TemplateStringsArray) => text[0],
  useMessages: () => (text: string) => text,
}));
vi.mock("../localApi", () => ({
  readLocalApi: () => ({ dialogs: { confirm: async () => true } }),
}));
vi.mock("../lib/composerDraftUploads", () => ({ releaseProjectDraftUploads: () => {} }));
vi.mock("../state/entities", () => ({
  readShellSnapshotSequence: () => undefined,
  readThreadShells: () => [],
  waitForProjectRemoval: async () => {},
}));
vi.mock("../state/environments", () => ({ usePrimaryEnvironmentId: () => null }));
vi.mock("../state/metaProjects", () => ({ metaProjectEnvironment: {} }));
vi.mock("../state/olderSettledShelf", () => ({
  readProjectThreadCount: () => ({ count: 0, complete: true }),
}));
vi.mock("../state/projects", () => ({ projectEnvironment: {} }));
vi.mock("../state/use-orchestration-command", () => ({
  useOrchestrationCommand: () => async () => ({ _tag: "Success", value: undefined }),
}));
vi.mock("./useProjectGroupUpdate", () => ({
  checkProjectConnection: () => null,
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

const onA = { environmentId: a.environmentId, projectId: a.id };
const onB = { environmentId: b.environmentId, projectId: b.id };

describe("useProjectRemoval", () => {
  // A checkout draft is one opened for that checkout; a folder draft follows its project group.
  it.each([
    ["a checkout draft with text", [["checkout", "auto", "typed text", onA]]],
    ["an empty checkout draft", [["checkout", "auto", "", onA]]],
    ["a folder draft with a picked branch", [["folder", "manual", "typed text", onB]]],
    [
      "a folder draft and a thread group draft",
      [
        ["folder", "auto", "first", onB],
        ["group", "auto", "second", onB],
      ],
    ],
    ["a folder draft", [["folder", "auto", "typed text", onB]]],
    [
      "a checkout draft beside a folder draft",
      [
        ["checkout", "auto", "chosen text", onA],
        ["folder", "auto", "folder text", onB],
      ],
    ],
    [
      "a folder draft beside a checkout draft",
      [
        ["folder", "auto", "folder text", onB],
        ["checkout", "auto", "chosen text", onA],
      ],
    ],
  ] as const)("removing a checkout keeps %s where it belongs", async (_label, drafts) => {
    useComposerDraftStore.setState({
      draftsByThreadKey: {},
      draftThreadsByThreadKey: {},
      logicalProjectDraftThreadKeyByLogicalProjectKey: {},
    });
    const store = useComposerDraftStore.getState();
    const projectRef = scopeProjectRef(a.environmentId, a.id);
    for (const [index, [kind, environmentSelection, prompt]] of drafts.entries()) {
      const draftId = DraftId.make(`draft-${index}`);
      const context = { threadId: ThreadId.make(`thread-${index}`), environmentSelection };
      if (kind === "checkout") store.setProjectDraftThreadId(projectRef, draftId, context);
      else
        store.setLogicalProjectDraftThreadId("same-repo", projectRef, draftId, {
          ...context,
          ...(kind === "group" ? { group: { id: "group", name: "Demo" } } : {}),
        });
      store.setPrompt(draftId, prompt);
    }

    await useProjectRemoval().removeProjectMembers({
      members: [a],
      scopeMemberCount: 1,
      allMembers: [a, b],
      displayName: "Repo",
    });

    for (const [index, [, , prompt, target]] of drafts.entries()) {
      const draftId = DraftId.make(`draft-${index}`);
      expect(store.getDraftSession(draftId)).toMatchObject(target);
      expect(store.getComposerDraft(draftId)?.prompt ?? "").toBe(prompt);
    }
  });
});
