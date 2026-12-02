import type { AnyRouter } from "@tanstack/react-router";
import { EnvironmentId, ProjectId, type DesktopWindowDraftRequest } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import * as newThread from "../../hooks/useHandleNewThread";
import * as localStorage from "../../hooks/useLocalStorage";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import * as entities from "../../state/entities";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { defaultProjectFallbackReadyAtom } from "../../state/projects";
import type { Project } from "../../types";
import { runWindowDraftAction } from "./WindowDraftCoordinator";

const local = EnvironmentId.make("local");
const remote = EnvironmentId.make("remote");
const localProjectId = ProjectId.make("local-project");
const draftId = DraftId.make("window-draft-under-test");
const existingPrompt = " \n ";

function project(id: ProjectId, environmentId: EnvironmentId): Project {
  return {
    id,
    environmentId,
    title: id,
    workspaceRoot: `/projects/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  };
}

function routerAt(pathname: string, params: Record<string, string> = {}) {
  return { state: { location: { pathname }, matches: [{ params }] } } as unknown as AnyRouter;
}

function fixture() {
  const claimDraftAction = vi.fn<() => Promise<boolean>>().mockResolvedValue(true);
  const finishDraftAction = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  return {
    claimDraftAction,
    finishDraftAction,
    run: (router: AnyRouter, request: DesktopWindowDraftRequest) =>
      runWindowDraftAction(router, { claimDraftAction, finishDraftAction }, () => false, request),
  };
}

function mockEnvironment(fallbackReady = true) {
  const get = appAtomRegistry.get.bind(appAtomRegistry);
  return vi.spyOn(appAtomRegistry, "get").mockImplementation((atom) => {
    if (atom === primaryEnvironmentIdAtom) return local;
    if (atom === defaultProjectFallbackReadyAtom("remote:remembered")) return fallbackReady;
    return get(atom);
  });
}

const openRequest: DesktopWindowDraftRequest = {
  id: "open-request",
  action: { _tag: "openDraft", observationId: "observation" },
};
const fillRequest: DesktopWindowDraftRequest = {
  id: "fill-request",
  draftId,
  action: { _tag: "fillDraft", observationId: "observation", text: "External text" },
};

describe("window draft input", () => {
  it.each([
    {
      name: "unresolved server thread",
      pathname: "/remote/thread",
      params: { environmentId: remote, threadId: "thread" },
      remotePresent: false,
      fallbackReady: true,
    },
    {
      name: "unresolved draft",
      pathname: "/draft/missing",
      params: { draftId: "missing" },
      remotePresent: false,
      fallbackReady: true,
    },
    {
      name: "remote project selected on Home",
      pathname: "/",
      params: {},
      remotePresent: true,
      fallbackReady: true,
    },
    {
      name: "Home waiting for its selected environment",
      pathname: "/",
      params: {},
      remotePresent: false,
      fallbackReady: false,
    },
  ])(
    "denies open on $name without falling back to a local project",
    async ({ pathname, params, remotePresent, fallbackReady }) => {
      using _environment = mockEnvironment(fallbackReady);
      using _remembered = vi
        .spyOn(localStorage, "getLocalStorageItem")
        .mockReturnValue("remote:remembered");
      using _projects = vi
        .spyOn(entities, "readProjects")
        .mockReturnValue([
          project(localProjectId, local),
          ...(remotePresent ? [project(ProjectId.make("remembered"), remote)] : []),
        ]);
      using _thread = vi.spyOn(entities, "readThreadShell").mockReturnValue(null);
      using create = vi
        .spyOn(newThread, "createNewThreadHandler")
        .mockReturnValue(vi.fn().mockResolvedValue(null));
      const bridge = fixture();

      await bridge.run(routerAt(pathname, params), openRequest);

      expect(create).not.toHaveBeenCalled();
      expect(bridge.finishDraftAction).toHaveBeenCalledWith({ id: openRequest.id });
    },
  );

  it.each(["already present", "entered while input is being claimed"])(
    "preserves a whitespace-only prompt %s",
    async (scenario) => {
      using _environment = mockEnvironment();
      const store = useComposerDraftStore.getState();
      store.setProjectDraftThreadId({ environmentId: local, projectId: localProjectId }, draftId);
      using cleanup = new DisposableStack();
      cleanup.defer(() => store.clearDraftThread(draftId));
      const bridge = fixture();
      const awaiting = scenario === "entered while input is being claimed";
      const claim = Promise.withResolvers<boolean>();
      if (awaiting) bridge.claimDraftAction.mockReturnValue(claim.promise);
      else store.setPrompt(draftId, existingPrompt);

      const result = bridge.run(routerAt(`/draft/${draftId}`, { draftId }), fillRequest);
      if (awaiting) {
        expect(bridge.claimDraftAction).toHaveBeenCalledOnce();
        store.setPrompt(draftId, existingPrompt);
        claim.resolve(true);
      }
      await result;

      if (!awaiting) expect(bridge.claimDraftAction).not.toHaveBeenCalled();
      expect(store.getComposerDraft(draftId)?.prompt).toBe(existingPrompt);
      expect(bridge.finishDraftAction).toHaveBeenCalledWith({ id: fillRequest.id });
    },
  );
});
