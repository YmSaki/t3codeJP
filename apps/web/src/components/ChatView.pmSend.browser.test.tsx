import { rememberCheckoutIsRepo } from "./ChatView.logic";
import { createMemoryHistory } from "@tanstack/react-router";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import {
  BearerConnectionTarget,
  BearerConnectionProfile,
  BearerConnectionCredential,
  BearerConnectionRegistration,
} from "@t3tools/client-runtime/connection";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { createModelSelection } from "@t3tools/shared/model";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ThreadLaunchInput,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestrationDispatchCommandError } from "@t3tools/contracts/orchestrationDispatch";
import { T3_PROJECT_FILE_NAME } from "@t3tools/contracts/t3ProjectFile";
import { type PmSaveWorkPlanInput, PmWorkPlanError, PmDispatchError } from "@t3tools/contracts/pm";
import * as Atom from "effect/reactivity/Atom";
import { pmBoardEnvironment } from "~/state/pmBoard";
import { openApp } from "../../test/openApp";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { environmentCatalog } from "~/connection/catalog";
import { draftFanoutSelectionsAtom } from "~/components/chat/chatViewSend";
import { getProjectFileQueryAtom } from "~/components/files/projectFilesQueryState";
import { partializeComposerDraftStoreState, useComposerDraftStore } from "~/composerDraftStore";
import { updateClientSettings, __setClientSettingsForTests } from "~/hooks/useSettings";
import stylesheet from "~/index.css?inline";
import { getRouter } from "~/router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  installFakeEnvironment,
  launchFakeThread,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { render } from "../../test/render";

const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  ),
  (char) => char.charCodeAt(0),
);

/** Accepts every attachment upload without sending its bytes, until disposed. */
function acceptAttachmentUploads(gate?: {
  readonly ready: Promise<void>;
  readonly onStart: () => void;
}): Disposable {
  const mint = answerRpc(WS_METHODS.attachmentsCreateUploadUrl, () =>
    Effect.succeed({ attachmentId: "upload-1", relativeUrl: "/upload", expiresAt: 0 }),
  );
  // Sending verifies each ready upload still exists on the server.
  const verify = answerRpc(WS_METHODS.assetsCreateUrl, () =>
    Effect.succeed({ relativeUrl: "/upload-1", expiresAt: 0 }),
  );
  const status = vi.spyOn(XMLHttpRequest.prototype, "status", "get").mockReturnValue(200);
  const send = vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(function (
    this: XMLHttpRequest,
  ) {
    if (gate) {
      gate.onStart();
      void gate.ready.then(() => this.dispatchEvent(new ProgressEvent("load")));
    } else queueMicrotask(() => this.dispatchEvent(new ProgressEvent("load")));
  });
  return {
    [Symbol.dispose]: () => {
      send.mockRestore();
      status.mockRestore();
      mint[Symbol.dispose]();
      verify[Symbol.dispose]();
    },
  };
}

// One input event, where typing a key at a time takes seconds on a loaded CI runner.
class LaunchRefused extends Schema.TaggedError<LaunchRefused>()("LaunchRefused", {}) {}

// The socket is the only fake layer; see test/appScenarios.renders.tsx.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

// Null runs the real compression; a test sets it to hold an image in preparation.
const compression = vi.hoisted(() => ({ gate: null as Promise<void> | null }));
vi.mock(import("~/lib/imageCompression"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    prepareImageForAttachment: async (...args) => {
      await compression.gate;
      return actual.prepareImageForAttachment(...args);
    },
  };
});

it.each([
  "pm",
  "standard",
  "standard-failed",
  "image-first",
  "role-first",
  "upload-remount",
  "upload-remount-failed",
  "restored-thread",
  "restored-standard",
  "restored-copy-failed",
  "manual-switch",
  "workspace-missing",
  "workspace-empty",
  "workspace-archived",
  "auto-balance",
  "multi-model",
  "partial-retry",
] as const)(
  "Start PM Session opens a named draft and sends as %s under the same thread",
  async (sendRole) => {
    const style = document.createElement("style");
    style.textContent = stylesheet;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    useComposerDraftStore.setState({
      draftsByThreadKey: {},
      draftThreadsByThreadKey: {},
      logicalProjectDraftThreadKeyByLogicalProjectKey: {},
      promotedDraftRedirects: {},
      backgroundSubmissionThreadKeys: {},
    });
    using _environment = installFakeEnvironment([], {
      requiredWorktreeBootstrap: true,
      repositoryIdentity: {
        canonicalKey: "github.com/fixture/render",
        locator: {
          source: "git-remote",
          remoteName: "origin",
          remoteUrl: "https://github.com/fixture/render.git",
        },
      },
    });
    await using remoteCleanup = new AsyncDisposableStack();
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    const policy = {
      maxConcurrentWorkers: 4,
      requireWorktreeIsolation: true,
      allowNestedDelegation: false,
      allowedTargets: [],
      maxDelegatedTurns: 32,
      directEditSuppressedProviders: [],
    };
    const remote = EnvironmentId.make(`pm-send-target-${sendRole}`);
    const crossEnvironment = [
      "manual-switch",
      "workspace-missing",
      "workspace-empty",
      "workspace-archived",
      "auto-balance",
    ].includes(sendRole);
    const multiModel = sendRole === "multi-model" || sendRole === "partial-retry";
    let workspaceReads = 0;
    const records = new Map<ThreadId, { role: string; metaProjectId: string | null }>();
    const remoteRecords = new Map<ThreadId, { role: string; metaProjectId: string | null }>();
    const launchEnvironments: EnvironmentId[] = [];
    const roleTargets: EnvironmentId[] = [];
    const roleChange = Promise.withResolvers<void>();
    const boardReads: ThreadId[] = [];
    using _board = answerRpc(
      WS_METHODS.pmGetBoard,
      (input: { readonly pmThreadId: ThreadId }, env) => {
        boardReads.push(input.pmThreadId);
        return Effect.succeed({
          pmThreadId: input.pmThreadId,
          ...((env === remote ? remoteRecords : records).get(input.pmThreadId) ?? {
            role: "standard",
            metaProjectId: null,
          }),
          policy,
          killSwitchActive: false,
          delegatedTurnCount: 0,
          workers: [],
          generatedAt: "2026-03-17T19:12:28.000Z",
          pendingQuestions: [],
        });
      },
    );
    const roleWrites: Array<{ readonly threadId: ThreadId; readonly role: string }> = [];
    using _setRole = answerRpc(
      WS_METHODS.pmSetRole,
      (
        input: {
          readonly threadId: ThreadId;
          readonly role: string;
          readonly metaProjectId?: string | null;
          readonly policy?: unknown;
        },
        env,
      ) => {
        roleTargets.push(env);
        if (roleWrites.length > 0 && input.role === "pm") expect(input.policy).toEqual(policy);
        roleWrites.push({ threadId: input.threadId, role: input.role });
        const ready =
          input.role === "standard" ? Effect.promise(() => roleChange.promise) : Effect.void;
        return ready.pipe(
          Effect.flatMap(() => {
            if (input.role === "standard" && sendRole === "standard-failed")
              return Effect.fail(new LaunchRefused());
            if (sendRole === "restored-copy-failed" && roleWrites.length > 1)
              return Effect.fail(new LaunchRefused());
            const record = {
              role: input.role,
              metaProjectId:
                input.metaProjectId ?? records.get(input.threadId)?.metaProjectId ?? null,
            };
            (env === remote ? remoteRecords : records).set(input.threadId, record);
            return Effect.succeed({
              threadId: input.threadId,
              ...record,
              delegationDepth: 0,
              policy,
              killSwitchActive: false,
              delegatedTurnCount: 0,
              createdAt: "2026-03-17T19:12:28.000Z",
              updatedAt: "2026-03-17T19:12:28.000Z",
            });
          }),
        );
      },
    );
    using _workspaces = answerRpc(
      WS_METHODS.metaProjectsList,
      (input: { readonly includeArchived?: boolean }, env) => {
        if (env === remote) workspaceReads += 1;
        return Effect.succeed({
          metaProjects:
            env === remote &&
            (sendRole === "workspace-missing" ||
              (sendRole === "workspace-archived" && !input.includeArchived))
              ? []
              : [
                  {
                    id: "meta-platform",
                    title: "Platform",
                    instructionsMd: "",
                    archivedAt:
                      env === remote && sendRole === "workspace-archived"
                        ? "2026-03-17T19:12:28.000Z"
                        : null,
                    members:
                      env === remote && sendRole === "workspace-empty"
                        ? []
                        : [
                            {
                              environmentId: ENVIRONMENT_ID,
                              projectId: PROJECT_ID,
                              role: "backend",
                            },
                          ],
                    threadLinks: [],
                    createdAt: "2026-03-17T19:12:28.000Z",
                    updatedAt: "2026-03-17T19:12:28.000Z",
                  },
                ],
        });
      },
    );
    using _resources = answerRpc(WS_METHODS.serverGetHostResources, (_input, env) =>
      Effect.succeed({
        sampledAt: 0,
        cpuCount: env === remote ? 16 : 1,
        cpuUtilization: 0.1,
        totalMemoryBytes: 1000,
        availableMemoryBytes: 900,
      }),
    );
    rememberCheckoutIsRepo(ENVIRONMENT_ID, "/workspace/render", true);
    using _layoutCommands = answerRpc(WS_METHODS.workspaceLayoutCommands, () =>
      Effect.succeed({ commands: [] }),
    );
    const projectFile = Promise.withResolvers<void>();
    using _releaseFile = { [Symbol.dispose]: () => projectFile.resolve() };
    if (sendRole !== "pm") projectFile.resolve();
    const contents = sendRole === "pm" ? JSON.stringify({ defaultThreadEnvMode: "worktree" }) : "";
    using _projectFile = answerRpc(
      WS_METHODS.projectsReadFile,
      (input: { readonly relativePath: string }) =>
        Effect.promise(async () => {
          await projectFile.promise;
          return {
            relativePath: input.relativePath,
            contents,
            byteLength: contents.length,
            truncated: false,
            exists: contents.length > 0,
          };
        }),
    );
    // Earlier tests leave that read unanswered in the shared registry; start it again.
    appAtomRegistry.refresh(
      getProjectFileQueryAtom(ENVIRONMENT_ID, "/workspace/render", T3_PROJECT_FILE_NAME),
    );
    const launches: Array<OrchestrationV2ThreadLaunchInput & { readonly threadId: ThreadId }> = [];
    const rolesAtLaunch: Array<string | undefined> = [];
    let failedModel = false;
    using _launch = answerRpc(
      ORCHESTRATION_V2_WS_METHODS.launchThread,
      (input: OrchestrationV2ThreadLaunchInput & { readonly threadId: ThreadId }, env) => {
        launchEnvironments.push(env);
        const launchRecords = env === remote ? remoteRecords : records;
        if (
          sendRole === "partial-retry" &&
          input.modelSelection.model === "gpt-5.5" &&
          !failedModel
        ) {
          failedModel = true;
          launches.push(input);
          rolesAtLaunch.push(launchRecords.get(input.threadId)?.role);
          return Effect.fail(
            new OrchestrationDispatchCommandError({
              message: "Launch refused",
              bootstrapThreadDisposition: "deleted",
            }),
          );
        }
        launches.push(input);
        rolesAtLaunch.push(launchRecords.get(input.threadId)?.role);
        if (sendRole === "upload-remount-failed") return Effect.fail(new LaunchRefused());
        if (sendRole.startsWith("restored") && launches.length === 1) {
          return Effect.fail(
            new OrchestrationDispatchCommandError({
              message: "The thread was deleted while it started.",
              bootstrapThreadDisposition: "deleted",
            }),
          );
        }
        return launchFakeThread(input);
      },
    );
    const router = getRouter(createMemoryHistory({ initialEntries: ["/workspace/meta-platform"] }));
    await router.load();
    await using _app = await render(<AppRoot router={router} />, {
      // AppRoot brings its own router.
      router: false,
    });
    using _releaseRoleChange = { [Symbol.dispose]: () => roleChange.resolve() };
    const imagePreparation = Promise.withResolvers<void>();
    using _compression = {
      [Symbol.dispose]: () => {
        imagePreparation.resolve();
        compression.gate = null;
      },
    };
    const upload = Promise.withResolvers<void>();
    const uploadStarted = Promise.withResolvers<void>();
    const remountDuringUpload =
      sendRole === "upload-remount" || sendRole === "upload-remount-failed";
    using _uploads = acceptAttachmentUploads(
      remountDuringUpload
        ? { ready: upload.promise, onStart: () => uploadStarted.resolve() }
        : undefined,
    );
    using _releaseUpload = { [Symbol.dispose]: () => upload.resolve() };
    const start = page.getByRole("button", { name: "Start PM session for Platform" });
    await expect.element(start).toBeEnabled();
    await userEvent.click(start);

    await expect.element(page.getByText("PM session for Platform")).toBeVisible();
    await expect.element(page.getByText("Starts in render on Render scenarios")).toBeVisible();
    const pmThreadId = roleWrites[0]?.threadId;
    expect(roleWrites).toEqual([{ threadId: pmThreadId, role: "pm" }]);

    if (crossEnvironment || multiModel) {
      const store = useComposerDraftStore.getState();
      const draftId = store.getDraftIdByRef(scopeThreadRef(ENVIRONMENT_ID, pmThreadId!))!;
      if (crossEnvironment) {
        const connectionId = "pm-target";
        const target = new BearerConnectionTarget({
          environmentId: remote,
          label: "PM target",
          connectionId,
        });
        const registration = await runAtomCommand(
          appAtomRegistry,
          environmentCatalog.register,
          new BearerConnectionRegistration({
            target,
            profile: new BearerConnectionProfile({
              connectionId,
              environmentId: remote,
              label: "PM target",
              httpBaseUrl: "http://pm-target.test",
              wsBaseUrl: "ws://pm-target.test",
            }),
            credential: new BearerConnectionCredential({ token: "fixture" }),
          }),
        );
        expect(registration._tag).toBe("Success");
        remoteCleanup.defer(async () => {
          await runAtomCommand(appAtomRegistry, environmentCatalog.remove, remote);
        });
        // These are the same draft transitions used by the machine picker and auto balance.
        store.setDraftThreadContext(draftId, {
          projectRef: scopeProjectRef(
            sendRole === "auto-balance" ? ENVIRONMENT_ID : remote,
            PROJECT_ID,
          ),
          environmentSelection: sendRole === "auto-balance" ? "auto" : "manual",
          loadBalancedEnvironmentId: sendRole === "auto-balance" ? ENVIRONMENT_ID : null,
        });
        if (sendRole === "auto-balance") {
          await updateClientSettings({ loadBalancingEnabled: true });
          remoteCleanup.defer(async () => {
            await updateClientSettings({ loadBalancingEnabled: false });
          });
          await expect
            .element(page.getByText("Starts in render on the machine auto balance picks"))
            .toBeVisible();
        }
        store.setPrompt(draftId, "plan the release");
        // Serialize and restore the draft after moving machines, as a page reload does.
        const { merge } = useComposerDraftStore.persist.getOptions();
        const restored = merge!(
          JSON.parse(
            JSON.stringify(partializeComposerDraftStoreState(useComposerDraftStore.getState())),
          ),
          useComposerDraftStore.getState(),
        );
        useComposerDraftStore.setState(restored);
        await expect.element(page.getByText("PM session for Platform")).toBeVisible();
      }
      if (multiModel) {
        store.setDraftThreadContext(draftId, { branch: "main" });
        appAtomRegistry.set(
          draftFanoutSelectionsAtom(scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, pmThreadId!))),
          [
            createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.4"),
            createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.5"),
          ],
        );
      }
      const editor = page.getByTestId("composer-editor");
      await userEvent.click(editor);
      await userEvent.keyboard(crossEnvironment ? "{Enter}" : "plan the release{Enter}");
      if (sendRole === "workspace-missing" || sendRole === "workspace-empty") {
        await expect
          .element(
            page.getByText(
              "The selected machine cannot resolve this PM workspace. Choose a machine where the workspace has projects. Your draft has been kept.",
            ),
          )
          .toBeVisible();
        await expect.element(editor).toHaveTextContent("plan the release");
        expect(launches).toHaveLength(0);
        expect(roleWrites).toHaveLength(1);
        expect(workspaceReads).toBeGreaterThan(0);
        return;
      }
      await vi.waitFor(() => expect(launches).toHaveLength(multiModel ? 2 : 1));
      if (sendRole === "partial-retry") {
        expect(failedModel).toBe(true);
        await expect.element(editor).toHaveTextContent("plan the release");
        await userEvent.click(editor);
        await userEvent.keyboard("{Enter}");
        await vi.waitFor(() => expect(launches).toHaveLength(3));
        expect(launches[2]).toMatchObject({ modelSelection: { model: "gpt-5.5" } });
        expect(launches.filter((launch) => launch.modelSelection.model === "gpt-5.4")).toHaveLength(
          1,
        );
      }
      for (const launch of launches)
        expect((crossEnvironment ? remoteRecords : records).get(launch.threadId)).toEqual({
          role: "pm",
          metaProjectId: "meta-platform",
        });
      expect(rolesAtLaunch).toEqual(launches.map(() => "pm"));
      if (crossEnvironment) {
        expect(launchEnvironments).toEqual([remote]);
        expect(roleTargets).toEqual([ENVIRONMENT_ID, remote]);
        expect(
          useComposerDraftStore.getState().getDraftSession(draftId)?.environmentId ?? remote,
        ).toBe(remote);
        expect(workspaceReads).toBeGreaterThan(0);
      }
      return;
    }

    if (
      sendRole === "restored-thread" ||
      sendRole === "restored-standard" ||
      sendRole === "restored-copy-failed"
    ) {
      const editor = page.getByTestId("composer-editor");
      await userEvent.click(editor);
      await userEvent.keyboard("plan the release{Enter}");
      // The failed send comes back under a fresh thread id, still announced as a PM session.
      await expect.element(editor).toHaveTextContent("plan the release");
      await expect.element(page.getByText("PM session for Platform")).toBeVisible();
      const expectedRole = sendRole === "restored-standard" ? "standard" : "pm";
      if (sendRole === "restored-standard") {
        await userEvent.click(
          page.getByRole("button", { name: "Start a standard thread instead" }),
        );
        roleChange.resolve();
        await expect.element(page.getByText("PM session for Platform")).not.toBeInTheDocument();
      }
      await userEvent.click(editor);
      await userEvent.keyboard("{Enter}");
      if (sendRole === "restored-copy-failed") {
        await vi.waitFor(() => expect(roleWrites).toHaveLength(2));
        // A thread that cannot take the PM record is not started, and the draft stays.
        await expect.element(editor).toHaveTextContent("plan the release");
        expect(roleWrites[1]).toMatchObject({ role: "pm" });
        expect(roleWrites[1]!.threadId).not.toBe(pmThreadId);
        expect(launches).toHaveLength(1);
        return;
      }
      await vi.waitFor(() => expect(launches).toHaveLength(2));
      const restoredThreadId = launches[1]!.threadId;
      expect(restoredThreadId).not.toBe(pmThreadId);
      // The record as it stands at send reaches the launching thread before it launches.
      expect(roleWrites.at(-1)).toEqual({ threadId: restoredThreadId, role: expectedRole });
      expect(roleWrites.filter((write) => write.threadId === restoredThreadId)).toHaveLength(1);
      expect(rolesAtLaunch).toEqual(["pm", expectedRole]);
      expect(records.get(restoredThreadId)).toEqual({
        role: expectedRole,
        metaProjectId: "meta-platform",
      });
      return;
    }

    if (remountDuringUpload) {
      const draftPath = router.history.location.pathname;
      const editor = page.getByTestId("composer-editor");
      await userEvent.click(editor);
      const clipboardData = new DataTransfer();
      clipboardData.items.add(new File([PNG], "upload-pm.png", { type: "image/png" }));
      editor
        .element()
        .dispatchEvent(
          new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
        );
      await expect.element(page.getByRole("img", { name: "upload-pm.png" })).toBeVisible();
      await userEvent.keyboard("plan the release{Enter}");
      await uploadStarted.promise;
      await router.navigate({
        to: "/workspace/$metaProjectId",
        params: { metaProjectId: "meta-platform" },
      });
      await expect.element(page.getByTestId("composer-editor")).not.toBeInTheDocument();
      await router.navigate({ href: draftPath });
      const standardButton = page.getByRole("button", { name: "Start a standard thread instead" });
      await expect.element(standardButton).toBeVisible();
      await expect.element(standardButton).toBeDisabled();
      expect(launches).toHaveLength(0);
      expect(roleWrites).toEqual([{ threadId: pmThreadId, role: "pm" }]);
      upload.resolve();
      if (sendRole === "upload-remount-failed") {
        await expect.element(standardButton).toBeEnabled();
        expect(launches).toHaveLength(1);
        expect(records.get(pmThreadId!)).toEqual({ role: "pm", metaProjectId: "meta-platform" });
        return;
      }
    } else if (sendRole === "image-first" || sendRole === "role-first") {
      compression.gate = imagePreparation.promise;
      const editor = page.getByTestId("composer-editor");
      await userEvent.click(editor);
      const clipboardData = new DataTransfer();
      clipboardData.items.add(new File([PNG], "pm-shot.png", { type: "image/png" }));
      editor
        .element()
        .dispatchEvent(
          new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
        );
      await userEvent.keyboard("plan the release{Enter}");
      await expect.element(page.getByText("Sending once image is ready")).toBeVisible();
      await userEvent.click(page.getByRole("button", { name: "Start a standard thread instead" }));
      expect(roleWrites[1]).toEqual({ threadId: pmThreadId, role: "standard" });
      if (sendRole === "role-first") {
        roleChange.resolve();
        await expect.element(page.getByText("PM session for Platform")).not.toBeInTheDocument();
      }
      imagePreparation.resolve();
      await expect.element(page.getByText("Sending once image is ready")).not.toBeInTheDocument();
      if (sendRole === "image-first") {
        await expect.element(page.getByRole("img", { name: "pm-shot.png" })).toBeVisible();
        await expect.element(editor).toHaveTextContent("plan the release");
        expect(launches).toHaveLength(0);
        roleChange.resolve();
        await expect.element(page.getByText("PM session for Platform")).not.toBeInTheDocument();
        await userEvent.click(editor);
        await userEvent.keyboard("{Enter}");
      }
    } else if (sendRole !== "pm") {
      await userEvent.click(page.getByRole("button", { name: "Start a standard thread instead" }));
      expect(roleWrites[1]).toEqual({ threadId: pmThreadId, role: "standard" });
      await userEvent.click(page.getByTestId("composer-editor"));
      await userEvent.keyboard("plan the release{Enter}");
      expect(launches).toHaveLength(0);
      await expect
        .element(page.getByTestId("composer-editor"))
        .toHaveTextContent("plan the release");
      roleChange.resolve();
      if (sendRole === "standard") {
        await expect.element(page.getByText("PM session for Platform")).not.toBeInTheDocument();
      } else {
        await expect.element(page.getByText("Could not change thread role")).toBeVisible();
        await expect.element(page.getByText("PM session for Platform")).toBeVisible();
      }
      await userEvent.keyboard("{Enter}");
    } else {
      await userEvent.click(page.getByTestId("composer-editor"));
      await userEvent.keyboard("plan the release{Enter}");
      if (sendRole === "pm") {
        expect(launches).toHaveLength(0);
        await expect
          .element(page.getByTestId("composer-editor"))
          .toHaveTextContent("plan the release");
        projectFile.resolve();
        await expect
          .element(page.getByText("Select a base branch before sending in New worktree mode."))
          .toBeVisible();
        expect(launches).toHaveLength(0);
        const store = useComposerDraftStore.getState();
        const draftId = store.getDraftIdByRef(scopeThreadRef(ENVIRONMENT_ID, pmThreadId!))!;
        store.setDraftThreadContext(draftId, { branch: "main" });
        await userEvent.keyboard("{Enter}");
      }
    }
    await vi.waitFor(() => expect(launches).toHaveLength(1));
    // The role, the notice and the send must name one thread, or the notice describes another.
    expect(launches[0]).toMatchObject({ threadId: pmThreadId, projectId: PROJECT_ID });
    // A send that starts the record's own thread copies nothing.
    if (sendRole === "pm") expect(roleWrites).toEqual([{ threadId: pmThreadId, role: "pm" }]);
    await router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: pmThreadId! },
    });
    // The persisted view reads the PM record after launch, while the draft banner has gone.
    const expectedRole =
      sendRole === "pm" || sendRole === "standard-failed" || remountDuringUpload
        ? "pm"
        : "standard";
    if (expectedRole === "standard") {
      await userEvent.click(page.getByRole("button", { name: "Thread options" }));
    }
    await expect
      .element(page.getByRole("switch", { name: "Toggle PM role for this thread" }))
      .toHaveAttribute("aria-checked", String(expectedRole === "pm"));
    expect(records.get(pmThreadId!)).toEqual({
      role: expectedRole,
      metaProjectId: "meta-platform",
    });
    expect(new Set(boardReads)).toEqual(new Set([pmThreadId]));
  },
);

it("keeps the draft and retry ID across board errors and changes in write access", async () => {
  const thread = threadWithHistory("pm-plans", 1);
  const workerUrl = "https://github.com/worker/app/pull/7";
  const worker = {
    ...threadWithHistory("pm-worker", 1),
    pullRequests: [
      {
        host: "github.com",
        repository: "worker/app",
        number: 7,
        source: "created",
        url: workerUrl,
        linkedAt: "2026-03-17T19:12:28.000Z",
        snapshot: null,
        stack: null,
      },
    ],
  } as const;
  using _environment = installFakeEnvironment([thread, worker], { pmWorkPlans: true });
  let offline = false;
  using _board = answerRpc(WS_METHODS.pmGetBoard, () =>
    offline
      ? Effect.fail(new PmDispatchError({ cause: "offline" }))
      : Effect.succeed({
          pmThreadId: thread.id,
          role: "pm",
          metaProjectId: null,
          policy: {
            maxConcurrentWorkers: 4,
            requireWorktreeIsolation: true,
            allowNestedDelegation: false,
            allowedTargets: [],
            maxDelegatedTurns: 32,
            directEditSuppressedProviders: [],
          },
          killSwitchActive: false,
          delegatedTurnCount: 0,
          workers: [
            {
              environmentId: ENVIRONMENT_ID,
              threadId: worker.id,
              projectId: PROJECT_ID,
              title: worker.title,
              status: "completed",
              targetRepoRole: null,
              providerInstanceId: null,
              turnCount: 1,
              lastMessagePreview: null,
              startedAt: null,
              updatedAt: "2026-03-17T19:12:28.000Z",
            },
          ],
          generatedAt: "2026-03-17T19:12:28.000Z",
          pendingQuestions: [],
        }),
  );
  const issueUrl = `https://github.com/${"owner".repeat(7)}/${"repository".repeat(9)}/issues/7`;
  const prUrl = `https://gitlab.com/${"group/".repeat(18)}project/-/merge_requests/7`;
  const latest = {
    pmThreadId: thread.id,
    planId: "release",
    revision: 2,
    updatedAt: "2026-03-17T19:12:28.000Z",
    title: "Release",
    total: 1,
    counts: [{ stage: "preparing", count: 1 }],
    packages: [
      {
        wpId: "wp",
        key: "W1",
        title: "Keyboard navigation",
        path: [],
        requirement: "Access",
        specification: "Keyboard",
        dependencies: [],
        issues: ["#7", issueUrl, prUrl],
        stage: "preparing",
        waiting: null,
        withdrawn: false,
      },
    ],
  };
  using _list = answerRpc(WS_METHODS.pmListWorkPlans, () => Effect.succeed([latest]));
  using _get = answerRpc(WS_METHODS.pmGetWorkPlan, ({ revision }: { revision: number }) =>
    revision === 1
      ? Effect.fail(new PmWorkPlanError({ reason: "storage" }))
      : Effect.succeed(latest),
  );
  const saves: PmSaveWorkPlanInput[] = [];
  using _save = answerRpc(WS_METHODS.pmSaveWorkPlan, (input: PmSaveWorkPlanInput) => {
    saves.push(input);
    return Effect.fail(new PmWorkPlanError({ reason: "storage" }));
  });
  const writable = Atom.make(true);
  using _permission = vi
    .spyOn(pmBoardEnvironment.saveWorkPlan, "permissionAtom")
    .mockReturnValue(writable);
  await page.viewport(1440, 960);
  await using _app = await openApp("/" + ENVIRONMENT_ID + "/" + thread.id);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const title = page.getByLabelText("Plan name");
  await button("PM Board").click();
  const workerLink = page.getByRole("link", { name: workerUrl, exact: true });
  await expect.element(workerLink).toHaveAttribute("href", workerUrl);
  const issue = page.getByRole("link", { name: issueUrl });
  await expect.element(issue).toHaveAttribute("href", issueUrl);
  await expect.element(page.getByRole("link", { name: prUrl })).toHaveAttribute("href", prUrl);
  await expect.element(page.getByRole("link", { name: "#7", exact: true })).not.toBeInTheDocument();
  await button("Edit plan").click();
  await title.fill("Edited release");
  await button("Save").click();
  await expect
    .element(page.getByText("Could not save the plan. Retry or check your access."))
    .toBeVisible();
  offline = true;
  await button("Refresh PM board").click();
  await expect.element(page.getByText("Could not load PM board")).toBeVisible();
  await expect.element(title).not.toBeVisible();
  await expect.element(workerLink).not.toBeInTheDocument();
  offline = false;
  await button("Refresh PM board").click();
  await expect.element(workerLink).toHaveAttribute("href", workerUrl);
  await expect.element(title).toHaveValue("Edited release");
  appAtomRegistry.set(writable, false);
  await expect.element(button("Save")).toBeDisabled();
  await expect.element(title).toBeDisabled();
  await expect.element(title).toHaveValue("Edited release");
  appAtomRegistry.set(writable, true);
  await button("Save").click();
  await vi.waitFor(() => expect(saves).toHaveLength(2));
  expect(saves[1]).toEqual(saves[0]);
  expect(saves[0]?.packages[0]?.issues).toEqual(["#7", issueUrl, prUrl]);
  await button("Cancel").click();
  await button("Previous").click();
  await expect.element(button("Retry")).toBeVisible();
  await expect
    .element(page.getByText("Keyboard navigation", { exact: false }))
    .not.toBeInTheDocument();
  await expect.element(issue).not.toBeInTheDocument();
  await button("Latest").click();
  await expect.element(issue).toHaveAttribute("href", issueUrl);
  await expect.element(button("Edit plan")).toBeVisible();
  await expect.element(page.getByText("Keyboard navigation", { exact: false })).toBeVisible();
});
