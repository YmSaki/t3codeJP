import "~/index.css";
import { type DesktopWindowCaptureBridge } from "@t3tools/contracts/desktopWindowCapture";
import { isCommandPaletteOpen } from "../commandPaletteBus";
import { WindowSharingStatusHost } from "./desktop/WindowSharingStatus";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { __setClientSettingsForTests, getClientSettings } from "../hooks/useSettings";
import { canOpenLinksInApp } from "../browser/browserLinkTarget";
import { openUrlInPreview } from "../browser/openFileInPreview";
import { useOpenInSystemBrowser } from "../browser/useOpenInSystemBrowser";
import { RegistryContext } from "@effect/atom-react";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { metaProjectEnvironment } from "../state/metaProjects";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { issueEnvironment } from "../state/issues";
import { environmentPresentations } from "../state/presentation";
import { selectActiveRightPanelSurface, useRightPanelStore } from "../rightPanelStore";
import type { ServerConfig } from "@t3tools/contracts/server";
import { IssueTrackerKind } from "@t3tools/contracts/issue";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../test/render";
import { ThreadSearchLinks } from "./ThreadSearchLinks";
import { openCommandPalette } from "../commandPaletteBus";
import { useCommandPaletteStore } from "../commandPaletteStore";
import { LAST_USED_PROJECT_STORAGE_KEY } from "../hooks/useHandleNewThread";
import { removeLocalStorageItem } from "../hooks/useLocalStorage";
import { buildThreadRouteParams } from "../threadRoutes";
import { makeThreadFixture } from "../test-fixtures";
import type { Project, Thread } from "../types";
import { CommandPalette } from "./CommandPaletteHost";
import { filterCommandPaletteGroups } from "./CommandPalette.logic";

const entities = vi.hoisted(() => ({
  projects: [] as ReadonlyArray<Project>,
  threads: [] as ReadonlyArray<Thread>,
  activeThread: null as Thread | null,
  handleNewThread: vi.fn(async () => undefined),
  preloadThreadPullRequestsPanel: vi.fn(),
}));
vi.mock("./CommandPalette.logic", { spy: true });
vi.mock("../browser/browserLinkTarget", { spy: true });
vi.mock("../browser/openFileInPreview", { spy: true });
vi.mock("../browser/useOpenInSystemBrowser", { spy: true });
vi.mock("./chat/rightPanelSurfacePreload", async (original) => ({
  ...(await original<typeof import("./chat/rightPanelSurfacePreload")>()),
  preloadThreadPullRequestsPanel: entities.preloadThreadPullRequestsPanel,
}));
vi.mock("../state/server", async (original) => {
  const actual = await original<typeof import("../state/server")>();
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  const { THREAD_JUMP_KEYBINDING_COMMANDS } = await import("@t3tools/contracts/keybindings");
  // The default jump bindings are desktop-only; these hold in the browser too.
  const jumpBindings = compileResolvedKeybindingsConfig(
    THREAD_JUMP_KEYBINDING_COMMANDS.map((command, index) => ({
      key: `mod+${index + 1}`,
      command,
    })),
  );
  return { ...actual, primaryServerKeybindingsAtom: Atom.make(jumpBindings) };
});
vi.mock("../hooks/useHandleNewThread", async (original) => {
  const actual = await original<typeof import("../hooks/useHandleNewThread")>();
  return {
    ...actual,
    useHandleNewThread: () => ({
      ...actual.useHandleNewThread(),
      activeThread: entities.activeThread,
      handleNewThread: entities.handleNewThread,
    }),
  };
});
vi.mock("../state/entities", async (original) => ({
  ...(await original<typeof import("../state/entities")>()),
  useProjects: () => entities.projects,
  usePaletteThreadShells: () => entities.threads,
  readVisibleThreadShells: () => entities.threads,
  useServerConfigs: () =>
    new Map([[EnvironmentId.make("local"), { environment: { capabilities: {} } }]]),
}));

function setup(state: Partial<typeof entities> = {}) {
  // Earlier browser test files share this origin's localStorage; a remembered project
  // that is not listed here hides the default "New thread in <project>" row.
  removeLocalStorageItem(LAST_USED_PROJECT_STORAGE_KEY);
  useCommandPaletteStore.setState(useCommandPaletteStore.getInitialState(), true);
  entities.projects = state.projects ?? [];
  entities.threads = state.threads ?? [];
  entities.activeThread = state.activeThread ?? null;
  entities.handleNewThread.mockClear();
  entities.preloadThreadPullRequestsPanel.mockClear();
}

function setupThreadWithLinkedPullRequest() {
  const thread = makeThreadFixture({
    environmentId: EnvironmentId.make("local"),
    pullRequests: [
      {
        host: "github.com",
        repository: "acme/app",
        number: 1,
        url: "https://github.com/acme/app/pull/1",
        source: "manual",
        linkedAt: "2026-03-01T00:00:00.000Z",
        snapshot: null,
        stack: null,
      },
    ],
  });
  setup({ threads: [thread], activeThread: thread });
}

function makeProject(title: string): Project {
  return {
    id: ProjectId.make(title),
    environmentId: EnvironmentId.make("local"),
    title,
    workspaceRoot: `/work/${title}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-03-01T00:00:00.000Z",
    updatedAt: "2026-03-01T00:00:00.000Z",
    scripts: [],
  };
}

/** Newest first, so `alpha N` is the Nth search result. */
function makeSearchableThreads(count: number) {
  return Array.from({ length: count }, (_, index) =>
    makeThreadFixture({
      id: ThreadId.make(`alpha-${index}`),
      environmentId: EnvironmentId.make("local"),
      title: `alpha ${index}`,
      updatedAt: new Date(Date.UTC(2026, 2, 1, 0, count - index)).toISOString(),
    }),
  );
}

describe("CommandPalette open intents", () => {
  it("keeps an active window share reachable inside the modal palette", async () => {
    setup();
    using cleanup = new DisposableStack();
    const windowCapture = {
      list: async () => [
        {
          id: "palette-share",
          approvalCode: "123456",
          clientLabel: "External MCP client",
          windowTitle: "T3CodeJP",
          status: "active",
          input: "idle",
          expiresAt: Number.POSITIVE_INFINITY,
        },
      ],
      stop: vi.fn(async () => {}),
      onChanged: () => () => {},
    } satisfies Pick<DesktopWindowCaptureBridge, "list" | "stop" | "onChanged">;
    vi.stubGlobal("desktopBridge", {
      windowCapture,
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
    });
    cleanup.defer(() => vi.unstubAllGlobals());
    await using _screen = await render(
      <WindowSharingStatusHost>
        <CommandPalette>{null}</CommandPalette>
      </WindowSharingStatusHost>,
    );
    await expect.element(page.getByRole("button", { name: "Stop sharing" })).toBeVisible();

    expect(isCommandPaletteOpen()).toBe(false);
    openCommandPalette();
    const dialog = page.getByRole("dialog", { name: "Command palette" });
    const stop = dialog.getByRole("button", { name: "Stop sharing" });
    await expect.element(dialog.getByRole("combobox")).toHaveFocus();
    expect(isCommandPaletteOpen()).toBe(true);
    await expect.element(stop).toBeVisible();
    await userEvent.click(stop);
    expect(windowCapture.stop).toHaveBeenCalledWith("palette-share");
    await expect.element(dialog).toBeVisible();
    expect(document.querySelectorAll("[data-window-sharing]")).toHaveLength(1);

    await userEvent.keyboard("{Escape}");
    await expect.element(dialog).not.toBeInTheDocument();
    await expect.element(page.getByTestId("command-palette")).not.toBeInTheDocument();
    expect(isCommandPaletteOpen()).toBe(false);
    await expect.element(page.getByRole("button", { name: "Stop sharing" })).toBeVisible();
  });

  it("finds a scratch thread by direct project membership but not by its workspace placeholder", async () => {
    const project = { ...makeProject("No project"), isScratch: true as const };
    const environmentId = project.environmentId;
    const thread = makeThreadFixture({
      id: ThreadId.make("release-pm"),
      title: "Release planning",
      environmentId,
      projectId: project.id,
    });
    setup({ projects: [project], threads: [thread] });
    using _primary = vi.spyOn(primaryEnvironmentIdAtom, "read").mockReturnValue(environmentId);
    const tree = metaProjectEnvironment.tree({ environmentId, input: {} });
    const registry = AtomRegistry.make({
      initialValues: [
        [
          tree,
          AsyncResult.success({
            metaProjects: [
              {
                title: "Orchid",
                repositories: [],
                crossCuttingThreads: [],
                pmThreads: [{ environmentId, threadId: thread.id, missing: false }],
              },
            ],
          }),
          { skipInitialRun: true },
        ],
      ],
    });
    using cleanup = new DisposableStack();
    cleanup.defer(() => registry.dispose());
    cleanup.defer(registry.mount(tree.initialValueTarget ?? tree));
    await using screen = await render(
      <RegistryContext value={registry}>
        <CommandPalette>{null}</CommandPalette>
      </RegistryContext>,
    );
    openCommandPalette({ query: "Orchid" });
    const row = page.getByRole("option", { name: /Release planning/ });
    await expect.element(row).toBeVisible();
    const input = page.getByRole("combobox");
    await input.fill("No project");
    await expect.element(row).not.toBeInTheDocument();
    await input.fill("Orchid");
    await userEvent.click(row);
    await vi.waitFor(() =>
      expect(screen.router?.state.location.pathname).toBe("/local/release-pm"),
    );
  });

  it("keeps same-number links with their own project and thread in search", async () => {
    const projects = [makeProject("Atlas"), makeProject("Beacon")];
    const threads = projects.map((project, index) => {
      const repository = `acme/${project.title.toLowerCase()}`;
      const linkedAt = "2026-03-01T00:00:00.000Z";
      return makeThreadFixture({
        id: ThreadId.make(`task-${index}`),
        environmentId: project.environmentId,
        projectId: project.id,
        title: "Fix sign-in redirect",
        settledOverride: "settled",
        issues: [
          {
            tracker: IssueTrackerKind.make("github"),
            host: "github.com",
            scope: repository,
            key: "156",
            displayKey: "#156",
            projectId: project.id,
            url: `https://github.com/${repository}/issues/156`,
            title: "Sign-in redirect loop",
            linkedAt,
            source: "manual",
          },
        ],
        pullRequests: [
          {
            host: "github.com",
            repository,
            number: 163,
            url: `https://github.com/${repository}/pull/163`,
            source: "manual",
            linkedAt,
            snapshot: {
              state: index === 0 ? "merged" : "open",
              reviewDecision: index === 0 ? null : "review-required",
              title: "Restore the return URL",
              headBranch: "redirect",
              baseBranch: "main",
              isDraft: false,
              updatedAt: null,
              syncedAt: linkedAt,
            },
            stack: null,
          },
        ],
      });
    });
    setup({ projects, threads });
    const environmentId = EnvironmentId.make("local");
    const atlasLink = threads[0]!.issues![0]!;
    const beaconLink = threads[1]!.issues![0]!;
    const cached = issueEnvironment.linked(environmentId, atlasLink, "detail");
    const uncached = issueEnvironment.linked(environmentId, beaconLink, "detail");
    const registry = AtomRegistry.make({
      initialValues: [
        [
          cached,
          AsyncResult.success({ ...atlasLink, state: { category: "closed", name: "Closed" } }),
          { skipInitialRun: true },
        ],
      ],
    });
    using cleanup = new DisposableStack();
    cleanup.defer(() => registry.dispose());
    using _config = vi
      .spyOn(environmentPresentations.serverConfigsAtom, "read")
      .mockReturnValue(
        new Map([
          [
            environmentId,
            { environment: { capabilities: { issues: true } } } as unknown as ServerConfig,
          ],
        ]),
      );
    cleanup.defer(registry.mount(cached.initialValueTarget ?? cached));
    const previousPanel = useRightPanelStore.getState();
    cleanup.defer(() => useRightPanelStore.setState(previousPanel, true));
    await using screen = await render(
      <RegistryContext value={registry}>
        <CommandPalette>{null}</CommandPalette>
      </RegistryContext>,
    );
    openCommandPalette({ query: "#156" });
    await expect.element(page.getByRole("option", { name: /Atlas/ })).toBeVisible();
    await expect
      .element(page.getByRole("link", { name: /acme\/atlas.*#156.*Closed/ }))
      .toBeVisible();
    const atlas = page.getByRole("link", { name: /acme\/atlas.*#163.*Merged/ });
    const beacon = page.getByRole("link", { name: /acme\/beacon.*#163.*Awaiting review/ });
    await expect.element(atlas).toHaveAttribute("href", "https://github.com/acme/atlas/pull/163");
    await expect.element(beacon).toHaveAttribute("href", "https://github.com/acme/beacon/pull/163");
    await expect
      .element(page.getByRole("link", { name: /acme\/beacon.*#156.*Not checked/ }))
      .toHaveAttribute("href", "https://github.com/acme/beacon/issues/156");
    expect(registry.getNodes().has(uncached.initialValueTarget ?? uncached)).toBe(false);
    await userEvent.click(page.getByRole("link", { name: /acme\/beacon.*#156/ }));
    expect(
      selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, {
        environmentId,
        threadId: threads[1]!.id,
      }),
    ).toMatchObject({
      kind: "issue",
      projectId: beaconLink.projectId,
      scope: "acme/beacon",
      key: "156",
    });
    await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/local/task-1"));
  });

  it.each(["app", "system"] as const)(
    "follows the PR in the %s browser when the dedicated panel is off",
    async (browserLinkTarget) => {
      setupThreadWithLinkedPullRequest();
      entities.activeThread = null;
      const previous = getClientSettings();
      using cleanup = new DisposableStack();
      cleanup.defer(() => __setClientSettingsForTests(previous));
      __setClientSettingsForTests({
        ...DEFAULT_CLIENT_SETTINGS,
        pullRequestLinksOpenInApp: false,
        browserLinkTarget,
      });
      using _allowed = vi.mocked(canOpenLinksInApp).mockReturnValue(true);
      using preview = vi.mocked(openUrlInPreview).mockResolvedValue(AsyncResult.success(undefined));
      const external = vi.fn(async () => {});
      using _system = vi.mocked(useOpenInSystemBrowser).mockReturnValue(external);
      await using screen = await render(<CommandPalette>{null}</CommandPalette>);
      const original = screen.router?.state.location.pathname;
      const thread = entities.threads[0]!;
      const url = thread.pullRequests![0]!.url;
      openCommandPalette({ query: "#1" });
      const link = page.getByRole("link", { name: /acme\/app.*#1/ });
      await expect.element(link).toBeVisible();
      await userEvent.click(link);
      if (browserLinkTarget === "system") {
        await vi.waitFor(() => expect(external).toHaveBeenCalledWith(url));
        expect(screen.router?.state.location.pathname).toBe(original);
        return;
      }
      await vi.waitFor(() =>
        expect(preview).toHaveBeenCalledWith(
          expect.objectContaining({
            threadRef: { environmentId: thread.environmentId, threadId: thread.id },
            url,
          }),
        ),
      );
      await vi.waitFor(() =>
        expect(screen.router?.state.location.pathname).toBe("/local/" + thread.id),
      );
    },
  );

  it.each(["navigation", "another link"])(
    "ignores a late preview after %s while search results stay mounted",
    async (next) => {
      setupThreadWithLinkedPullRequest();
      const first = entities.threads[0]!;
      const second = {
        ...first,
        id: ThreadId.make("second"),
        pullRequests: [
          { ...first.pullRequests![0]!, number: 2, url: "https://github.com/acme/app/pull/2" },
        ],
      };
      const previous = getClientSettings();
      using cleanup = new DisposableStack();
      cleanup.defer(() => __setClientSettingsForTests(previous));
      __setClientSettingsForTests({
        ...DEFAULT_CLIENT_SETTINGS,
        pullRequestLinksOpenInApp: false,
        browserLinkTarget: "app",
      });
      using _allowed = vi.mocked(canOpenLinksInApp).mockReturnValue(true);
      const slow = Promise.withResolvers<AsyncResult.Success<void>>();
      using preview = vi
        .mocked(openUrlInPreview)
        .mockReturnValueOnce(slow.promise)
        .mockResolvedValue(AsyncResult.success(undefined));
      const select = vi.fn();
      await using screen = await render(
        <>
          <ThreadSearchLinks thread={first} query="app" onOpen={() => select(first.id)} />
          <ThreadSearchLinks thread={second} query="app" onOpen={() => select(second.id)} />
        </>,
      );
      const link = page.getByRole("link", { name: /acme\/app.*#1/ });
      await userEvent.click(link);
      await vi.waitFor(() => expect(preview).toHaveBeenCalledOnce());
      if (next === "navigation") {
        await screen.router!.navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams({
            environmentId: second.environmentId,
            threadId: second.id,
          }),
        });
        expect(screen.router!.state.location.pathname).toBe("/local/second");
      } else {
        await userEvent.click(page.getByRole("link", { name: /acme\/app.*#2/ }));
        await vi.waitFor(() => expect(select).toHaveBeenCalledWith(second.id));
      }
      await expect.element(link).toBeVisible();
      await act(async () => {
        slow.resolve(AsyncResult.success(undefined));
        await slow.promise;
      });
      expect(select).not.toHaveBeenCalledWith(first.id);
    },
  );

  it("updates a retained thread's PR number as the query changes and opens the selected environment", async () => {
    setup({
      threads: [
        makeThreadFixture({
          environmentId: EnvironmentId.make("remote"),
          id: ThreadId.make("retained"),
          title: "Palette retention 42",
          linkedPullRequest: {
            projectId: ProjectId.make("project"),
            repository: "example/repo",
            number: 42,
            url: "https://github.com/example/repo/pull/42",
          },
        }),
      ],
    });
    await using screen = await render(<CommandPalette>{null}</CommandPalette>);
    openCommandPalette({ query: "Palette" });
    const input = page.getByRole("combobox");
    const row = page.getByRole("option", { name: /Palette retention 42/ });
    await expect.element(row).toBeVisible();
    const number = row.getByText("#42", { exact: true });
    await expect.element(number).not.toBeInTheDocument();
    await input.fill("42");
    await expect.element(number).toBeVisible();
    await input.fill("Palette");
    await expect.element(number).not.toBeInTheDocument();
    await expect.element(input).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/remote/retained"));
  });

  it.each([
    ["ja", "パネルのアニメーション"],
    ["pl", "Animacje paneli"],
  ] as const)(
    "finds a setting in English and %s after clearing the query",
    async (locale, title) => {
      setup();
      await using screen = await render(<CommandPalette>{null}</CommandPalette>, { locale });
      openCommandPalette();
      const input = page.getByRole("combobox");
      await expect.element(input).toHaveFocus();
      await input.fill("Panel animations");
      const setting = page.getByRole("option").getByText(title, { exact: true });
      await expect.element(setting).toBeVisible();
      await input.fill("");
      await expect.element(setting).not.toBeInTheDocument();
      await input.fill(title);
      await userEvent.click(setting);
      await vi.waitFor(() => {
        expect(screen.router?.state.location.pathname).toBe("/settings/appearance");
        expect(screen.router?.state.location.hash).toBe("panel-animations");
      });
    },
  );

  it("opens a searched project's latest listed thread, not a newer subagent, delegated task, or parked thread", async () => {
    const environmentId = EnvironmentId.make("local");
    const projectId = ProjectId.make("acme");
    const parentId = ThreadId.make("parent");
    const delegatedId = ThreadId.make("delegated");
    setup({
      projects: [
        {
          id: projectId,
          environmentId,
          title: "Acme",
          workspaceRoot: "/work/acme",
          repositoryIdentity: null,
          defaultModelSelection: null,
          createdAt: "2026-03-01T00:00:00.000Z",
          updatedAt: "2026-03-01T00:00:00.000Z",
          scripts: [],
        },
      ],
      threads: [
        makeThreadFixture({
          id: parentId,
          environmentId,
          projectId,
          latestUserMessageAt: "2026-03-02T00:00:00.000Z",
        }),
        makeThreadFixture({
          id: ThreadId.make("subagent"),
          environmentId,
          projectId,
          updatedAt: "2026-03-03T00:00:00.000Z",
          lineage: {
            rootThreadId: parentId,
            parentThreadId: parentId,
            relationshipToParent: "subagent",
          },
        }),
        makeThreadFixture({
          id: delegatedId,
          environmentId,
          projectId,
          latestUserMessageAt: "2026-03-04T00:00:00.000Z",
          delegatedFrom: {
            environmentId,
            threadId: parentId,
            title: "Parent",
          },
        }),
        makeThreadFixture({
          id: ThreadId.make("settled"),
          environmentId,
          projectId,
          latestUserMessageAt: "2026-03-05T00:00:00.000Z",
          settledOverride: "settled",
        }),
        makeThreadFixture({
          id: ThreadId.make("snoozed"),
          environmentId,
          projectId,
          latestUserMessageAt: "2026-03-06T00:00:00.000Z",
          snoozedUntil: "2999-01-01T00:00:00.000Z",
        }),
      ],
    });
    await using screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ query: "Acme" });
    await page.getByRole("option", { name: /Acme/ }).first().click();

    await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/local/parent"));
  });

  it("numbers filtered New thread in... rows from 1 and jumps to them", async () => {
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    setup({ projects: [makeProject("server"), makeProject("lima")] });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ open: "new-thread-in" });
    await userEvent.fill(page.getByPlaceholder("Search..."), "li");
    await expect.element(page.getByRole("option", { name: /server/ })).not.toBeInTheDocument();
    await expect.element(page.getByRole("option", { name: /lima/ })).toMatchTextContent("Ctrl1");
    await userEvent.keyboard("{Control>}1{/Control}");

    await vi.waitFor(() =>
      expect(entities.handleNewThread).toHaveBeenCalledWith({
        environmentId: EnvironmentId.make("local"),
        projectId: ProjectId.make("lima"),
      }),
    );
  });

  it("lets Shift+Home and Shift+End select text in the search input", async () => {
    setup({ projects: [makeProject("server"), makeProject("lima")] });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ query: "lima" });
    const input = page.getByRole("combobox");
    await expect.element(input).toHaveValue("lima");
    await expect.element(page.getByRole("option", { name: /lima/ }).first()).toBeVisible();
    const element = input.element() as HTMLInputElement;
    element.setSelectionRange(4, 4);

    await userEvent.keyboard("{Shift>}{Home}{/Shift}");
    expect([element.selectionStart, element.selectionEnd]).toEqual([0, 4]);

    element.setSelectionRange(0, 0);
    await userEvent.keyboard("{Shift>}{End}{/Shift}");
    expect([element.selectionStart, element.selectionEnd]).toEqual([0, 4]);
  });

  it("shows the environment label on scratch threads without a project", async () => {
    const environmentId = EnvironmentId.make("remote");
    setup({
      projects: [],
      threads: [
        makeThreadFixture({
          id: ThreadId.make("scratch-thread"),
          environmentId,
          projectId: ProjectId.make("missing-scratch-project"),
          title: "Scratchpad investigation",
          branch: null,
        }),
      ],
    });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ query: "Scratchpad" });

    const option = page.getByRole("option", { name: /Scratchpad investigation/ });
    await expect.element(option).toBeVisible();
    await expect.element(option.getByText("Remote")).toBeVisible();
  });

  it("preloads the linked items panel when hover after typing highlights its row", async () => {
    setupThreadWithLinkedPullRequest();
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({});
    await userEvent.fill(page.getByRole("combobox"), "linked");
    const option = page.getByRole("option", { name: /Show linked items/ });
    await option.hover();

    await expect.element(option).toHaveAttribute("data-highlighted");
    expect(entities.preloadThreadPullRequestsPanel).toHaveBeenCalled();
  });

  it("highlights the first row after typing, and one ArrowDown reaches and preloads the second", async () => {
    setupThreadWithLinkedPullRequest();
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({});
    await userEvent.fill(page.getByRole("combobox"), "stack");
    const rows = page.getByRole("option");
    await expect.element(rows.nth(1)).toMatchTextContent("Show linked items");
    await expect.element(rows.first()).toHaveAttribute("data-active");
    expect(entities.preloadThreadPullRequestsPanel).not.toHaveBeenCalled();
    await userEvent.keyboard("{ArrowDown}");

    await expect.element(rows.nth(1)).toHaveAttribute("data-active");
    await expect.element(rows.first()).not.toHaveAttribute("data-active");
    expect(entities.preloadThreadPullRequestsPanel).toHaveBeenCalled();
  });

  it("moves the highlight without filtering again, and Enter opens the row it reached", async () => {
    setup({ threads: makeSearchableThreads(20) });
    await using screen = await render(<CommandPalette>{null}</CommandPalette>);

    // Typing would leave a debounced message search to land among the moves.
    openCommandPalette({ query: "alpha" });
    const rows = page.getByRole("option", { name: /alpha/ });
    // The first move also records that the user reached the results.
    await rows.nth(1).hover();
    await expect.element(rows.nth(1)).toHaveAttribute("data-active");

    const filterPasses = vi.mocked(filterCommandPaletteGroups);
    filterPasses.mockClear();
    await rows.nth(2).hover();
    await expect.element(rows.nth(2)).toHaveAttribute("data-active");
    await userEvent.keyboard("{ArrowDown>15/}");

    const active = page.getByRole("option", { name: /alpha 17/ });
    await expect.element(active).toHaveAttribute("data-active");
    await expect.element(active).toBeInViewport();
    expect(document.querySelectorAll('[role="option"][data-active]')).toHaveLength(1);
    expect(filterPasses.mock.calls.length, "redundant palette filter passes").toBe(0);

    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/local/alpha-17"));
  });

  it.each([
    { name: "opens the typed thread", text: "alpha 7", opens: "/local/alpha-7" },
    {
      name: "keeps a mouse choice that still matches",
      settled: "alpha",
      text: "alpha 1",
      hover: /alpha 12/,
      opens: "/local/alpha-12",
    },
  ])("Enter before the rows follow the text $name", async (row) => {
    const { settled = "", text, hover, opens } = row;
    setup({ projects: [makeProject("server")], threads: makeSearchableThreads(20) });
    await using screen = await render(<CommandPalette>{null}</CommandPalette>);
    openCommandPalette({ query: settled });
    const oldRow = page.getByRole("option", { name: hover ?? /New thread in server/ });
    await expect.element(oldRow).toBeVisible();
    const oldRowElement = oldRow.element();

    // One task: the browser gets no chance to render the deferred rows between the events.
    const input = page.getByRole("combobox").element() as HTMLInputElement;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setValue.call(input, text);
    input.dispatchEvent(new InputEvent("input", { bubbles: true }));
    if (hover) oldRowElement.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );

    await expect.element(oldRow).not.toBeInTheDocument();
    expect(entities.handleNewThread).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe(opens));
  });
});
