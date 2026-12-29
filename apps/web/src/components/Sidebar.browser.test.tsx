import appCss from "../index.css?inline";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import * as shelfHooks from "../state/olderSettledShelf";
import { createWorkspaceFocusController, workspaceAreaProps } from "../lib/workspaceFocus";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { OlderSettledShelfEnvironment } from "@t3tools/client-runtime/state/threads";
import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  type LocalApi,
  MetaProjectId,
  ProjectId,
  ThreadId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../test/render";
import { openCommandPalette } from "../commandPaletteBus";
import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { makeThreadFixture, NEW_THREAD_DESTINATION_SCENARIOS } from "../test-fixtures";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { useNowMinute } from "../hooks/useNowMinute";
import { __setClientSettingsForTests, getClientSettings } from "../hooks/useSettings";
import { useThreadActions } from "../hooks/useThreadActions";
import { useThreadRouteTarget } from "../hooks/useThreadRouteTarget";
import { useProjects, useServerConfigs, useQuietThreadShells } from "../state/entities";
import { useConnectedEnvironmentIds, usePrimaryEnvironmentId } from "../state/environments";
import { metaProjectEnvironment, useMetaProjectTree } from "../state/metaProjects";
import { useLinkedEnvironments } from "../state/peerLinks";
import { readEnvironmentScope, useEnvironmentScope } from "../state/session";
import { olderSettledThreads } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { useTerminalUiStateStore } from "../terminalUiStateStore";
import { parsePersistedState, PERSISTED_STATE_KEY, useUiStateStore } from "../uiStateStore";
import { buildSidebarProjectSnapshots } from "../sidebarProjectGrouping";
import { readLocalApi } from "../localApi";
import type { Project } from "../types";
import Sidebar from "./Sidebar";
import { sidebarFolderExpansionKeys, THREAD_JUMP_HINT_SHOW_DELAY_MS } from "./Sidebar.logic";
import { SortableThreadRow } from "./sidebar/SidebarThreadRow";
import { SidebarProvider } from "./ui/sidebar";

vi.mock(import("../state/olderSettledShelf"), async (original) => {
  const actual = await original();
  return { ...actual, useOlderSettledShelf: vi.fn(actual.useOlderSettledShelf) };
});
vi.mock("../state/entities", { spy: true });
vi.mock("../state/environments", { spy: true });
vi.mock("../state/metaProjects", { spy: true });
vi.mock("../state/peerLinks", { spy: true });
vi.mock("../hooks/useHandleNewThread", { spy: true });
vi.mock("../hooks/useNowMinute", { spy: true });
vi.mock("../hooks/useThreadActions", { spy: true });
vi.mock("../hooks/useThreadRouteTarget", { spy: true });
vi.mock("./sidebar/SidebarThreadRow", { spy: true });
vi.mock("../state/session", { spy: true });
vi.mock("../state/use-orchestration-command", { spy: true });
vi.mock("../localApi", { spy: true });
vi.mock(import("../state/server"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  // The desktop defaults: holding Mod alone already matches a thread jump.
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "mod+1", command: "thread.jump.1" },
    { key: "mod+2", command: "thread.jump.2" },
    { key: "mod+shift+[", command: "thread.previous" },
  ]);
  return { ...(await original()), primaryServerKeybindingsAtom: Atom.make(keybindings) };
});
vi.mock("../commandPaletteBus", () => ({
  openCommandPalette: vi.fn(),
  isCommandPaletteOpen: () => false,
}));
vi.mock("./sidebar/SidebarChrome", () => ({
  SidebarChromeHeader: () => null,
  SidebarChromeFooter: () => null,
}));

function project(id: string): Project {
  return {
    id: ProjectId.make(id),
    environmentId: EnvironmentId.make("local"),
    title: id,
    workspaceRoot: `/projects/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  };
}

it("keeps the sidebar project filter when adding a project and searches only project names", async () => {
  using stack = new DisposableStack();
  const initialUiState = useUiStateStore.getState();
  stack.defer(() => useUiStateStore.setState(initialUiState, true));
  const projects = [project("alpha"), project("address")];
  const scopeKey = buildSidebarProjectSnapshots({
    projects,
    settings: DEFAULT_CLIENT_SETTINGS,
    primaryEnvironmentId: null,
    resolveEnvironmentLabel: () => null,
  }).find((group) => group.id === projects[0]!.id)!.projectKey;
  useUiStateStore.setState({ sidebarProjectScopeKeys: [scopeKey] });
  vi.mocked(useProjects).mockReturnValue(projects);
  stack.defer(() => vi.mocked(useProjects).mockReset());
  vi.mocked(openCommandPalette).mockClear();
  await using screen = await render(
    <SidebarProvider>
      <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
    </SidebarProvider>,
  );

  await screen.getByRole("combobox", { name: /alpha/ }).click();
  const search = page.getByPlaceholder("Search projects...");
  const add = page.getByRole("option", { name: "Add project" });
  await expect.element(add).toBeVisible();
  await userEvent.type(search, "add");
  await expect.element(page.getByRole("option", { name: /address/ })).toBeVisible();
  await expect.element(add).not.toBeInTheDocument();
  await userEvent.clear(search);
  await add.click();
  await expect.element(search).not.toBeInTheDocument();
  expect(openCommandPalette).toHaveBeenCalledExactlyOnceWith({ open: "add-project" });
  expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual([scopeKey]);
});

describe("sidebar header new thread", () => {
  it.each([
    { mode: "list", count: 2, shift: false, scoped: false, picker: true },
    { mode: "projects", count: 2, shift: false, scoped: false, picker: true },
    { mode: "projects", count: 2, shift: true, scoped: false, picker: false },
    { mode: "projects", count: 1, shift: false, scoped: false, picker: false },
    // A filter to one of several projects starts there, whatever the layout.
    { mode: "list", count: 2, shift: false, scoped: true, picker: false },
    { mode: "projects", count: 2, shift: false, scoped: true, picker: false },
  ] as const)(
    "$mode sidebar, $count projects, shift=$shift, filtered=$scoped: picker=$picker",
    async (scenario) => {
      using stack = new DisposableStack();
      const initialUiState = useUiStateStore.getState();
      stack.defer(() => useUiStateStore.setState(initialUiState, true));
      const previousSettings = getClientSettings();
      stack.defer(() => __setClientSettingsForTests(previousSettings));
      __setClientSettingsForTests({
        ...DEFAULT_CLIENT_SETTINGS,
        sidebarLayout: scenario.mode,
      });
      const projects = [project("active"), project("idle")].slice(0, scenario.count);
      const currentProjectRef = {
        environmentId: projects[0]!.environmentId,
        projectId: projects[0]!.id,
      };
      const scopedProject = projects[1];
      if (scenario.scoped && scopedProject) {
        const scopeKey = buildSidebarProjectSnapshots({
          projects,
          settings: DEFAULT_CLIENT_SETTINGS,
          primaryEnvironmentId: null,
          resolveEnvironmentLabel: () => null,
        }).find((group) => group.id === scopedProject.id)!.projectKey;
        useUiStateStore.setState({ sidebarProjectScopeKeys: [scopeKey] });
      }
      const startThread = vi.fn().mockResolvedValue(null);
      vi.mocked(useProjects).mockReturnValue(projects);
      vi.mocked(useHandleNewThread).mockReturnValue({
        activeDraftThread: null,
        activeThread: null,
        defaultProjectRef: currentProjectRef,
        defaultProjectFallbackReady: true,
        handleNewThread: startThread,
        routeDraftId: null,
        routeThreadRef: null,
      });
      vi.mocked(openCommandPalette).mockClear();
      await using screen = await render(
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>,
      );

      await userEvent.click(screen.getByRole("button", { name: "New thread", exact: true }), {
        modifiers: scenario.shift ? ["Shift"] : [],
      });

      if (scenario.picker) {
        expect(openCommandPalette).toHaveBeenCalledExactlyOnceWith({ open: "new-thread-in" });
        expect(startThread).not.toHaveBeenCalled();
      } else {
        expect(openCommandPalette).not.toHaveBeenCalled();
        expect(startThread).toHaveBeenCalledExactlyOnceWith(
          scenario.scoped && scopedProject
            ? { environmentId: scopedProject.environmentId, projectId: scopedProject.id }
            : currentProjectRef,
        );
      }
    },
  );

  it.each(NEW_THREAD_DESTINATION_SCENARIOS)("button: $name", async (scenario) => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      ...(scenario.manualProjectOrder ? { sidebarProjectSortOrder: "manual" as const } : {}),
    });
    const previousUiState = useUiStateStore.getState();
    stack.defer(() => useUiStateStore.setState(previousUiState, true));
    useUiStateStore.setState({
      sidebarProjectScopeKeys: [...scenario.scopeKeys],
      projectOrder: [...(scenario.manualProjectOrder ?? [])],
    });
    const startThread = vi.fn().mockResolvedValue(null);
    vi.mocked(useProjects).mockReturnValue(scenario.projects);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: scenario.viewed
        ? ({ ...scenario.viewed, id: ThreadId.make("viewed") } as unknown as EnvironmentThreadShell)
        : null,
      defaultProjectRef: null,
      defaultProjectFallbackReady: true,
      handleNewThread: startThread,
      routeDraftId: null,
      routeThreadRef: null,
    });
    vi.mocked(openCommandPalette).mockClear();
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "New thread", exact: true }));

    if (scenario.lands === "picker") {
      expect(openCommandPalette).toHaveBeenCalledExactlyOnceWith({ open: "new-thread-in" });
      expect(startThread).not.toHaveBeenCalled();
    } else {
      expect(openCommandPalette).not.toHaveBeenCalled();
      expect(startThread).toHaveBeenCalledExactlyOnceWith(scenario.lands);
    }
  });
});

it("preserves a manual folder move when a grouped checkout reconnects", async () => {
  using stack = new DisposableStack();
  const initialUiState = useUiStateStore.getState();
  stack.defer(() => useUiStateStore.setState(initialUiState, true));
  useUiStateStore.setState({
    projectOrder: [
      "local:/projects/alpha",
      "remote:/projects/alpha",
      "local:/projects/beta",
      "local:/projects/charlie",
    ],
    sidebarProjectScopeKeys: [],
  });
  const previousSettings = getClientSettings();
  stack.defer(() => __setClientSettingsForTests(previousSettings));
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    sidebarLayout: "projects",
    sidebarProjectGroupingMode: "repository",
  });
  const alphaProject = {
    ...project("alpha"),
    repositoryIdentity: {
      canonicalKey: "github.com/example/alpha",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "https://github.com/example/alpha.git",
      },
    },
  };
  const remoteAlpha = {
    ...alphaProject,
    id: ProjectId.make("remote-alpha"),
    environmentId: EnvironmentId.make("remote"),
  };
  const projects = [
    alphaProject,
    project("beta"),
    project("charlie"),
    { ...project("pinned"), pinnedAt: "2026-01-01T00:00:00.000Z" },
  ];
  vi.mocked(useProjects).mockReturnValue(projects);
  stack.defer(() => vi.mocked(useProjects).mockReset());

  const tree = () => (
    <SidebarProvider>
      <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
    </SidebarProvider>
  );
  await using screen = await render(tree());
  const alpha = screen.getByRole("button", { name: "alpha", exact: true });
  const beta = screen.getByRole("button", { name: "beta", exact: true });
  await expect.element(alpha).toBeVisible();
  await expect.element(beta).toBeVisible();
  const dragAlphaOnto = (destination: typeof beta) =>
    act(() => {
      const source = alpha.element();
      const target = destination.element();
      const dataTransfer = new DataTransfer();
      const dragEvent = (type: string) =>
        new DragEvent(type, { dataTransfer, bubbles: true, cancelable: true });
      source.dispatchEvent(dragEvent("dragstart"));
      const accepted = !target.dispatchEvent(dragEvent("dragover"));
      if (accepted) target.dispatchEvent(dragEvent("drop"));
      source.dispatchEvent(dragEvent("dragend"));
      return accepted;
    });

  expect(await dragAlphaOnto(beta)).toBe(false);
  __setClientSettingsForTests({ ...getClientSettings(), sidebarProjectSortOrder: "manual" });
  await screen.rerender(tree());
  const pinned = screen.getByRole("button", { name: "pinned", exact: true });
  expect(await dragAlphaOnto(pinned)).toBe(false);
  const charlie = screen.getByRole("button", { name: "charlie", exact: true });
  expect(await dragAlphaOnto(charlie)).toBe(true);
  const folders = screen.getByTestId("sidebar-project-folder");
  await expect
    .element(folders.nth(3).getByRole("button", { name: "alpha", exact: true }))
    .toBeVisible();
  window.dispatchEvent(new Event("beforeunload"));
  const saved = parsePersistedState(JSON.parse(localStorage.getItem(PERSISTED_STATE_KEY)!));
  expect(saved.projectOrder).toContain("remote:/projects/alpha");
  await act(() => useUiStateStore.setState(saved));

  vi.mocked(useProjects).mockReturnValue([...projects, remoteAlpha]);
  await screen.rerender(tree());
  await expect
    .element(folders.nth(3).getByRole("button", { name: "alpha", exact: true }))
    .toBeVisible();
});

// regression: #38623 unsent drafts are listed above threads but mod+1..9 skipped them
describe("sidebar numbered jumps", () => {
  it("numbers the unsent draft at the top before the threads below it", async () => {
    const initial = useComposerDraftStore.getState();
    using stack = new DisposableStack();
    stack.defer(() => useComposerDraftStore.setState(initial, true));
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const web = project("web");
    vi.mocked(useProjects).mockReturnValue([web]);
    const thread = threadShell(web.id, 0);
    vi.mocked(useQuietThreadShells).mockReturnValue([thread]);
    const threadRef = scopeThreadRef(thread.environmentId, thread.id);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: null,
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn(),
      routeDraftId: null,
      routeThreadRef: threadRef,
    });
    const draftId = DraftId.make("unsent-draft");
    initial.setProjectDraftThreadId(scopeProjectRef(web.environmentId, web.id), draftId, {
      threadId: ThreadId.make("unsent-draft-thread"),
      createdAt: "2026-01-02T00:00:00.000Z",
    });
    initial.setPrompt(draftId, "Unsent prompt");

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const draftRow = screen.getByTestId("sidebar-draft-row");
    await expect.element(draftRow).toBeInTheDocument();
    await expect.element(screen.getByText("Thread 0").first()).toBeInTheDocument();
    await userEvent.keyboard("{Control>}");
    await expect.element(screen.getByText("Ctrl+1")).toBeVisible();
    await expect.element(draftRow.getByText("Ctrl+1")).toBeVisible();
    await expect.element(screen.getByText("Ctrl+2")).toBeVisible();
    await userEvent.keyboard("{/Control}");

    // Previous thread from the open thread steps up to the draft above it.
    await userEvent.keyboard("{Control>}{Shift>}{BracketLeft}{/Shift}{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).toBe(`/draft/${draftId}`),
    );
    await userEvent.keyboard("{Control>}2{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).not.toBe(`/draft/${draftId}`),
    );
    await userEvent.keyboard("{Control>}1{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).toBe(`/draft/${draftId}`),
    );
  });
});

function threadShell(projectId: ProjectId, index: number): EnvironmentThreadShell {
  return makeThreadFixture({
    environmentId: EnvironmentId.make("local"),
    id: ThreadId.make(`thread-${index}`),
    projectId,
    title: `Thread ${index}`,
  });
}

describe("sidebar render isolation", () => {
  // regression: #33100 Cmd+J re-rendered every sidebar row, which took hundreds of ms with many threads
  it("does not re-render thread rows when a quick Mod shortcut opens and focuses the terminal", async () => {
    using stack = new DisposableStack();
    const activeProject = project("active");
    const threads = Array.from({ length: 5 }, (_, index) => threadShell(activeProject.id, index));
    const routeThreadRef: ScopedThreadRef = {
      environmentId: activeProject.environmentId,
      threadId: threads[0]!.id,
    };
    threads.unshift(threadShell(activeProject.id, 100));
    // A real wall-clock minute tick mid-test re-renders every row and reads as a leak.
    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T00:00");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: routeThreadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef,
    });
    const terminal = document.createElement("div");
    terminal.dataset.terminalOwner = "drawer";
    const terminalInput = document.createElement("textarea");
    terminal.append(terminalInput);
    document.body.append(terminal);
    stack.defer(() => terminal.remove());
    stack.defer(() => useTerminalUiStateStore.getState().setTerminalOpen(routeThreadRef, false));
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    await expect.element(screen.getByText("Thread 4").first()).toBeInTheDocument();
    const rowRenders = () => vi.mocked(SortableThreadRow).mock.calls.length;

    using _timers = fakeTimers();
    const modifier = isMacPlatform(navigator.platform) ? "Meta" : "Control";
    const beforeShortcut = rowRenders();
    await userEvent.keyboard(`{${modifier}>}`);
    await act(() => useTerminalUiStateStore.getState().setTerminalOpen(routeThreadRef, true));
    await act(() => terminalInput.focus());
    await userEvent.keyboard(`{/${modifier}}`);
    await act(() => terminalInput.blur());
    expect(
      rowRenders() - beforeShortcut,
      "thread rows re-rendered while opening the terminal with a quick Mod shortcut",
    ).toBe(0);

    const jumpLabelsSince = (start: number) =>
      vi
        .mocked(SortableThreadRow)
        .mock.calls.slice(start)
        .map(([props]) => props.jumpLabel)
        .filter((label) => label !== null);
    const beforeHold = rowRenders();
    await userEvent.keyboard(`{${modifier}>}`);
    await act(() => vi.advanceTimersByTime(THREAD_JUMP_HINT_SHOW_DELAY_MS));
    expect(jumpLabelsSince(beforeHold), "holding Mod showed no jump hints").toHaveLength(2);
    const beforeRelease = rowRenders();
    await userEvent.keyboard(`{/${modifier}}`);
    expect(rowRenders()).toBeGreaterThan(beforeRelease);
    expect(jumpLabelsSince(beforeRelease)).toEqual([]);
  });
});

describe("sidebar thread rename", () => {
  // regression: #35151 an untouched rename wrote back the title it opened with over a newer one
  it.each(["{Enter}", "{Tab}"])(
    "ending an untouched rename with %s keeps a title that arrived while it was open",
    async (finish) => {
      const activeProject = project("active");
      const routeThreadRef: ScopedThreadRef = {
        environmentId: activeProject.environmentId,
        threadId: ThreadId.make("thread-0"),
      };
      const shellTitled = (title: string) => ({ ...threadShell(activeProject.id, 0), title });
      const updateMetadata = vi.fn().mockResolvedValue({ _tag: "Success" });
      vi.mocked(useOrchestrationCommand).mockReturnValue(updateMetadata);
      vi.mocked(readEnvironmentScope).mockReturnValue(true);
      vi.mocked(useEnvironmentScope).mockReturnValue(true);
      vi.mocked(useProjects).mockReturnValue([activeProject]);
      vi.mocked(useQuietThreadShells).mockReturnValue([shellTitled("Fix the login redirect")]);
      vi.mocked(useThreadRouteTarget).mockReturnValue({
        kind: "server",
        threadRef: routeThreadRef,
      });
      vi.mocked(useHandleNewThread).mockReturnValue({
        activeDraftThread: null,
        activeThread: null,
        defaultProjectRef: {
          environmentId: activeProject.environmentId,
          projectId: activeProject.id,
        },
        defaultProjectFallbackReady: true,
        handleNewThread: vi.fn().mockResolvedValue(null),
        routeDraftId: null,
        routeThreadRef,
      });
      const tree = () => (
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>
      );
      await using screen = await render(tree());
      await userEvent.dblClick(screen.getByText("Fix the login redirect").first());
      const input = screen.getByRole("textbox", { name: "Thread title" });
      await expect.element(input).toHaveValue("Fix the login redirect");

      vi.mocked(useQuietThreadShells).mockReturnValue([shellTitled("Generated title")]);
      await screen.rerender(tree());
      await userEvent.keyboard(finish);

      await expect.element(input).not.toBeInTheDocument();
      expect(updateMetadata).not.toHaveBeenCalled();
    },
  );
});

describe("sidebar thread menu", () => {
  it("tells the menu whether the keyboard opened it", async () => {
    const activeProject = project("active");
    const thread = threadShell(activeProject.id, 0);
    const threadRef = { environmentId: activeProject.environmentId, threadId: thread.id };
    const show = vi.fn().mockResolvedValue(null);
    vi.mocked(readLocalApi).mockReturnValue({ contextMenu: { show } } as unknown as LocalApi);
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([thread]);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: threadRef,
    });
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const row = screen.getByText("Thread 0").first();
    await expect.element(row).toBeInTheDocument();
    row.element().closest<HTMLElement>("[data-sidebar-row]")!.focus();
    await userEvent.keyboard("{Shift>}{F10}{/Shift}");
    await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(1));
    expect(show.mock.lastCall?.[2]).toBe("keyboard");
    await userEvent.click(row, { button: "right" });
    await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(2));
    expect(show.mock.lastCall?.[2]).toBe("mouse");
  });
});

describe("sidebar thread row shortcuts", () => {
  it("pins and archives from the row without opening the thread", async () => {
    const activeProject = project("active");
    const thread = threadShell(activeProject.id, 0);
    const threadRef = scopeThreadRef(thread.environmentId, thread.id);
    const previousSettings = getClientSettings();
    using stack = new DisposableStack();
    // The shortcuts show and hide through the app's classes.
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, confirmThreadArchive: true });
    const confirm = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    vi.mocked(readLocalApi).mockReturnValue({ dialogs: { confirm } } as unknown as LocalApi);
    const pinThread = vi.fn().mockResolvedValue({ _tag: "Success" });
    const archiveThread = vi.fn().mockResolvedValue({ _tag: "Success" });
    vi.mocked(useThreadActions).mockReturnValue({
      pinThread,
      archiveThread,
    } as unknown as ReturnType<typeof useThreadActions>);
    vi.mocked(readEnvironmentScope).mockReturnValue(true);
    vi.mocked(useEnvironmentScope).mockReturnValue(true);
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([thread]);
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([[activeProject.environmentId, {} as unknown as EnvironmentServerConfig]]),
    );
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: null,
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: null,
    });
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const row = screen.getByRole("button", { name: /Thread 0/ }).first();
    const pin = screen.getByRole("button", { name: "Pin thread" });
    // The shortcuts fade with their container, which a visibility check does not see.
    const shortcutOpacity = () => getComputedStyle(pin.element().parentElement!).opacity;
    expect(shortcutOpacity()).toBe("0");

    // Keyboard only: focusing the row shows its shortcuts, and they stay while Tab moves on.
    await userEvent.keyboard("{Shift}");
    row.element().closest<HTMLElement>("[data-sidebar-row]")!.focus();
    await vi.waitFor(() => expect(shortcutOpacity()).toBe("1"));
    await userEvent.tab();
    await expect.element(pin).toHaveFocus();
    expect(shortcutOpacity()).toBe("1");
    await userEvent.keyboard("{Enter}");
    expect(pinThread).toHaveBeenCalledExactlyOnceWith(threadRef);
    expect(screen.router?.state.location.pathname).toBe("/");

    // A declined confirmation keeps the thread; the next confirmed click archives it.
    await userEvent.hover(row);
    const archive = screen.getByRole("button", { name: "Archive thread" });
    await userEvent.click(archive);
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(archiveThread).not.toHaveBeenCalled();
    await userEvent.click(archive);
    await vi.waitFor(() => expect(archiveThread).toHaveBeenCalledOnce());
    expect(archiveThread.mock.lastCall?.[0]).toEqual(threadRef);
    expect(screen.router?.state.location.pathname).toBe("/");
  });
});

describe("sidebar project folder drops", () => {
  it.each([
    { name: "a lone checkout", mac: "absent" },
    { name: "the chosen checkout of a grouped folder", mac: "linked" },
    { name: "the only checkout left to add", mac: "in workspace" },
    { name: "the local checkout when the other machine is not linked", mac: "unlinked" },
    { name: "the active checkout when the other is archived", mac: "archived" },
  ])("adds $name to a workspace", async ({ mac }) => {
    const repositoryIdentity = {
      canonicalKey: "github.com/example/atlas",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "https://github.com/example/atlas.git",
      },
    };
    const local = { ...project("Atlas"), repositoryIdentity };
    const remote = {
      ...local,
      id: ProjectId.make("Atlas-mac"),
      environmentId: EnvironmentId.make("mac"),
      workspaceRoot: "/Users/dev/Atlas",
      archivedAt: mac === "archived" ? local.updatedAt : null,
    };
    const workspace = {
      metaProjectId: MetaProjectId.make("release"),
      title: "Release workspace",
      description: null,
      pinned: false,
      archived: false,
      pmThreads: [],
      crossCuttingThreads: [],
      repositories:
        mac === "in workspace"
          ? [
              {
                environmentId: remote.environmentId,
                projectId: remote.id,
                title: remote.title,
                workspaceRoot: remote.workspaceRoot,
                role: "other",
                environmentBadge: {
                  environmentId: remote.environmentId,
                  label: "mac",
                  isLocal: false,
                  online: true,
                },
                threads: [],
                missing: false,
              },
            ]
          : [],
    };
    using settings = new DisposableStack();
    const previousSettings = getClientSettings();
    settings.defer(() => __setClientSettingsForTests(previousSettings));
    settings.defer(() => vi.mocked(usePrimaryEnvironmentId).mockReset());
    settings.defer(() => vi.mocked(useMetaProjectTree).mockReset());
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      sidebarLayout: "projects",
      sidebarProjectGroupingMode: "repository",
    });
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(local.environmentId);
    settings.defer(() => vi.mocked(useLinkedEnvironments).mockReset());
    vi.mocked(useLinkedEnvironments).mockImplementation((owner) =>
      owner === local.environmentId && mac !== "unlinked"
        ? new Map([[remote.environmentId, "Mac"]])
        : new Map(),
    );
    vi.mocked(useProjects).mockReturnValue(mac === "absent" ? [local] : [local, remote]);
    vi.mocked(useQuietThreadShells).mockReturnValue([]);
    vi.mocked(useMetaProjectTree).mockReturnValue({
      data: { metaProjects: [workspace], uncategorizedRepositories: [] },
      dataUpdatedAt: 0,
      error: null,
      failure: null,
      isPending: false,
      isSuccess: true,
      refresh: () => {},
    });
    using _permission = vi
      .spyOn(metaProjectEnvironment.addMember, "permissionAtom")
      .mockReturnValue(Atom.make(true));
    using addMember = vi.spyOn(metaProjectEnvironment.addMember, "run").mockReturnValue(
      Effect.succeed({
        metaProject: {
          id: workspace.metaProjectId,
          title: workspace.title,
          description: null,
          instructionsMd: "",
          members: [],
          threadLinks: [],
          pinnedAt: null,
          archivedAt: null,
          deletedAt: null,
          createdAt: local.createdAt,
          updatedAt: local.updatedAt,
        },
      }),
    );
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const folder = screen.getByRole("button", { name: "Atlas", exact: true });
    const target = screen.getByRole("button", { name: /^Release workspace/ });
    await userEvent.dragAndDrop(folder, target);
    const chooses = mac === "linked" || mac === "unlinked";
    if (chooses) {
      const dialog = page.getByRole("dialog");
      await expect.element(dialog.getByText(remote.workspaceRoot)).toBeVisible();
      expect(addMember).not.toHaveBeenCalled();
      const macButton = dialog.getByRole("button", { name: /mac/i });
      if (mac === "unlinked") {
        await expect.element(macButton).toBeDisabled();
        await userEvent.click(dialog.getByRole("button", { name: /local/i }));
      } else {
        await userEvent.click(macButton);
      }
    }
    const added = mac === "linked" ? remote : local;
    await vi.waitFor(() =>
      expect(addMember).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
        environmentId: local.environmentId,
        input: {
          metaProjectId: workspace.metaProjectId,
          member: { environmentId: added.environmentId, projectId: added.id, role: "other" },
        },
      }),
    );
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    await expect.element(folder).toHaveAttribute("aria-expanded", "true");
  });
});

it("opens grouped and uncategorized workspace repositories at their scoped route", async () => {
  const local = EnvironmentId.make("local");
  const mac = EnvironmentId.make("mac");
  const badge = (environmentId: EnvironmentId) => ({
    environmentId,
    label: environmentId,
    isLocal: environmentId === local,
    online: true,
  });
  using stack = new DisposableStack();
  const previousSettings = getClientSettings();
  stack.defer(() => __setClientSettingsForTests(previousSettings));
  stack.defer(() => vi.mocked(usePrimaryEnvironmentId).mockReset());
  stack.defer(() => vi.mocked(useMetaProjectTree).mockReset());
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarLayout: "list" });
  vi.mocked(usePrimaryEnvironmentId).mockReturnValue(local);
  vi.mocked(useProjects).mockReturnValue([]);
  vi.mocked(useQuietThreadShells).mockReturnValue([]);
  vi.mocked(useMetaProjectTree).mockReturnValue({
    data: {
      metaProjects: [
        {
          metaProjectId: MetaProjectId.make("release"),
          title: "Release workspace",
          description: null,
          pinned: false,
          archived: false,
          pmThreads: [],
          crossCuttingThreads: [],
          repositories: [
            {
              environmentId: mac,
              projectId: ProjectId.make("atlas"),
              title: "Atlas",
              workspaceRoot: "/Users/dev/atlas",
              role: "other",
              environmentBadge: badge(mac),
              threads: [],
              missing: false,
            },
          ],
        },
      ],
      uncategorizedRepositories: [
        {
          environmentId: local,
          projectId: ProjectId.make("beacon"),
          title: "Beacon",
          workspaceRoot: "/projects/beacon",
          environmentBadge: badge(local),
          threads: [],
        },
      ],
    },
    dataUpdatedAt: 0,
    error: null,
    failure: null,
    isPending: false,
    isSuccess: true,
    refresh: () => {},
  });
  await using screen = await render(
    <SidebarProvider>
      <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
    </SidebarProvider>,
  );

  await userEvent.click(screen.getByRole("button", { name: "Expand workspace" }));
  await userEvent.click(screen.getByRole("button", { name: "Atlas", exact: true }));
  await vi.waitFor(() =>
    expect(screen.router!.state.location.pathname).toBe("/workspaces/mac/atlas"),
  );

  await userEvent.click(screen.getByRole("button", { name: "Beacon", exact: true }));
  await vi.waitFor(() =>
    expect(screen.router!.state.location.pathname).toBe("/workspaces/local/beacon"),
  );
});

it("opens a workspace's conversations and starts a thread on its only checkout", async () => {
  using stack = new DisposableStack();
  const initialUiState = useUiStateStore.getState();
  stack.defer(() => useUiStateStore.setState(initialUiState, true));
  const previousSettings = getClientSettings();
  stack.defer(() => __setClientSettingsForTests(previousSettings));
  const settings = {
    ...DEFAULT_CLIENT_SETTINGS,
    sidebarLayout: "projects" as const,
    sidebarProjectGroupingMode: "repository" as const,
  };
  __setClientSettingsForTests(settings);
  stack.defer(() => vi.mocked(usePrimaryEnvironmentId).mockReset());
  stack.defer(() => vi.mocked(useConnectedEnvironmentIds).mockReset());
  stack.defer(() => vi.mocked(useMetaProjectTree).mockReset());
  const repositoryIdentity = {
    canonicalKey: "github.com/example/atlas",
    locator: {
      source: "git-remote" as const,
      remoteName: "origin",
      remoteUrl: "https://github.com/example/atlas.git",
    },
  };
  const atlas = { ...project("Atlas"), repositoryIdentity };
  // The same repository on another machine shares Atlas's folder but is not a member.
  const atlasMac = {
    ...atlas,
    id: ProjectId.make("Atlas-mac"),
    title: "Atlas mac",
    environmentId: EnvironmentId.make("mac"),
    workspaceRoot: "/Users/dev/Atlas",
  };
  const beacon = project("Beacon");
  const atlasFolder = buildSidebarProjectSnapshots({
    projects: [atlas, atlasMac, beacon],
    settings,
    primaryEnvironmentId: null,
    resolveEnvironmentLabel: () => null,
  }).find((group) => group.id === atlas.id)!;
  expect(atlasFolder.memberProjectRefs).toHaveLength(2);
  // A collapsed member folder must still show its conversations once the workspace opens.
  useUiStateStore.setState({ sidebarProjectScopeKeys: [], projectExpandedById: {} });
  useUiStateStore.getState().setProjectExpanded(sidebarFolderExpansionKeys(atlasFolder), false);
  vi.mocked(usePrimaryEnvironmentId).mockReturnValue(atlas.environmentId);
  vi.mocked(useConnectedEnvironmentIds).mockReturnValue([atlas.environmentId]);
  vi.mocked(useProjects).mockReturnValue([atlas, atlasMac, beacon]);
  vi.mocked(useQuietThreadShells).mockReturnValue(
    [atlas, atlasMac, beacon].map((owner) =>
      makeThreadFixture({
        environmentId: owner.environmentId,
        projectId: owner.id,
        id: ThreadId.make(owner.title),
        title: `${owner.title} plan`,
      }),
    ),
  );
  vi.mocked(useThreadRouteTarget).mockReturnValue(null);
  vi.mocked(useMetaProjectTree).mockReturnValue({
    data: {
      metaProjects: [
        {
          metaProjectId: MetaProjectId.make("release"),
          title: "Release workspace",
          description: null,
          pinned: false,
          archived: false,
          pmThreads: [],
          crossCuttingThreads: [],
          repositories: [
            {
              environmentId: atlas.environmentId,
              projectId: atlas.id,
              title: atlas.title,
              workspaceRoot: atlas.workspaceRoot,
              role: "other",
              environmentBadge: {
                environmentId: atlas.environmentId,
                label: "Local",
                isLocal: true,
                online: true,
              },
              threads: [],
              missing: false,
            },
          ],
        },
      ],
      uncategorizedRepositories: [],
    },
    dataUpdatedAt: 0,
    error: null,
    failure: null,
    isPending: false,
    isSuccess: true,
    refresh: () => {},
  });
  const startThread = vi.fn().mockResolvedValue(null);
  vi.mocked(useHandleNewThread).mockReturnValue({
    activeDraftThread: null,
    activeThread: null,
    defaultProjectRef: null,
    defaultProjectFallbackReady: true,
    handleNewThread: startThread,
    routeDraftId: null,
    routeThreadRef: null,
  });
  await using screen = await render(
    <SidebarProvider>
      <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
    </SidebarProvider>,
  );

  await expect.element(screen.getByText("Beacon plan", { exact: true })).toBeVisible();
  await userEvent.click(screen.getByText("Release workspace", { exact: true }));
  await expect.element(screen.getByText("Atlas plan", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Beacon plan", { exact: true })).not.toBeInTheDocument();
  await expect.element(screen.getByText("Atlas mac plan", { exact: true })).not.toBeInTheDocument();

  await userEvent.click(screen.getByRole("button", { name: "New thread in Release workspace" }));
  expect(startThread).toHaveBeenCalledExactlyOnceWith(
    scopeProjectRef(atlas.environmentId, atlas.id),
    { environmentSelection: "manual" },
  );
});

it("shows conversations five at a time and restores the initial project folder view", async () => {
  using stack = new DisposableStack();
  const initialUiState = useUiStateStore.getState();
  stack.defer(() => useUiStateStore.setState(initialUiState, true));
  useUiStateStore.setState({ sidebarProjectScopeKeys: [], projectExpandedById: {} });
  const previousSettings = getClientSettings();
  stack.defer(() => __setClientSettingsForTests(previousSettings));
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarLayout: "projects" });
  const atlas = project("Atlas");
  const beacon = project("Beacon");
  const threads = [
    ...Array.from({ length: 10 }, (_, index) =>
      makeThreadFixture({
        environmentId: atlas.environmentId,
        projectId: atlas.id,
        id: ThreadId.make(`atlas-release-${index}`),
        title: `Atlas release ${index}`,
        settledOverride: "settled",
        settledAt: `2026-01-${String(index + 1).padStart(2, "0")}T00:00:00.000Z`,
      }),
    ),
    makeThreadFixture({
      environmentId: beacon.environmentId,
      projectId: beacon.id,
      id: ThreadId.make("beacon-release"),
      title: "Beacon release",
      settledOverride: "settled",
      settledAt: "2026-01-11T00:00:00.000Z",
    }),
  ];
  const cut = "2026-01-03T00:00:00.000Z";
  const older = { before: cut, beforeMs: Date.parse(cut), counts: new Map([[atlas.id, 0]]) };
  const shelfAtom = (pages: OlderSettledShelfEnvironment["pages"]) =>
    Atom.make<ReadonlyMap<EnvironmentId, OlderSettledShelfEnvironment>>(
      new Map([[atlas.environmentId, { older, pages }]]),
    );
  const firstPage = shelfAtom({ reads: [], frontier: { settledAt: cut }, status: "ready" });
  const lastPage = shelfAtom({ reads: [], frontier: null, status: "ready" });
  using _shelf = vi
    .spyOn(olderSettledThreads, "shelfAtom")
    .mockImplementation((scopes) => (scopes.some(({ pages }) => pages > 0) ? lastPage : firstPage));
  const show = vi.fn().mockResolvedValue(null);
  vi.mocked(readLocalApi).mockReturnValue({ contextMenu: { show } } as unknown as LocalApi);
  vi.mocked(readEnvironmentScope).mockReturnValue(true);
  vi.mocked(useEnvironmentScope).mockReturnValue(true);
  vi.mocked(useProjects).mockReturnValue([atlas, beacon]);
  vi.mocked(useQuietThreadShells).mockReturnValue(threads.slice(2));
  vi.mocked(useServerConfigs).mockReturnValue(
    new Map([
      [
        atlas.environmentId,
        {
          scratchWorkspaceRoot: null,
          environment: { capabilities: {} },
        } as unknown as EnvironmentServerConfig,
      ],
    ]),
  );
  vi.mocked(useThreadRouteTarget).mockReturnValue(null);
  await using screen = await render(
    <SidebarProvider>
      <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
    </SidebarProvider>,
  );

  const more = screen.getByRole("button", { name: "Show more" });
  const less = screen.getByRole("button", { name: "Show less" });
  const atlasRows = screen.getByRole("button", { name: /^Atlas release [0-9],/ });
  const olderRow = screen.getByRole("button", { name: /^Atlas release 2,/ });
  await expect.element(screen.getByRole("button", { name: /^Atlas release 9,/ })).toBeVisible();
  expect(atlasRows.all()).toHaveLength(3);

  await userEvent.click(more);
  await expect.element(olderRow).toBeVisible();
  expect(atlasRows.all()).toHaveLength(8);
  // The count still reports zero older rows, but the scoped page has a next cursor.
  await expect.element(more).toBeVisible();
  await expect.element(less).not.toBeInTheDocument();
  const newestRow = screen.getByRole("button", { name: /^Atlas release 9,/ });
  expect(
    olderRow.element().closest("[data-sidebar-parent]")?.getAttribute("data-sidebar-parent"),
  ).toBe(newestRow.element().closest("[data-sidebar-parent]")?.getAttribute("data-sidebar-parent"));
  await expect.element(screen.getByText("Beacon release", { exact: true })).toBeVisible();
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();

  await userEvent.click(olderRow, { button: "right" });
  await vi.waitFor(() =>
    expect(show.mock.lastCall?.[0]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "archive" }),
        expect.objectContaining({ id: "delete" }),
      ]),
    ),
  );

  vi.mocked(useQuietThreadShells).mockReturnValue(threads);
  await userEvent.click(more);
  await expect.element(screen.getByRole("button", { name: /^Atlas release 0,/ })).toBeVisible();
  expect(atlasRows.all()).toHaveLength(10);
  await expect.element(more).not.toBeInTheDocument();

  await userEvent.click(less);
  await expect.element(more).toBeVisible();
  await expect.element(less).not.toBeInTheDocument();
  expect(atlasRows.all()).toHaveLength(3);

  await expect
    .element(screen.getByRole("button", { name: "Atlas", exact: true }))
    .toHaveAttribute("aria-expanded", "true");

  vi.mocked(useThreadRouteTarget).mockReturnValue({
    kind: "server",
    threadRef: scopeThreadRef(atlas.environmentId, threads[0]!.id),
  });
  await screen.rerender(
    <SidebarProvider>
      <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
    </SidebarProvider>,
  );
  await expect.element(screen.getByRole("button", { name: /^Atlas release 0,/ })).toBeVisible();
  expect(atlasRows.all()).toHaveLength(3);
});

describe("sidebar settled pagination", () => {
  it("keeps the viewport in place when showing more settled threads", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarLayout: "list" });
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    const focusController = createWorkspaceFocusController(document);
    stack.defer(() => focusController.dispose());
    let loading = false;
    const originalShelf = vi.mocked(shelfHooks.useOlderSettledShelf).getMockImplementation()!;
    using _shelf = vi.spyOn(shelfHooks, "useOlderSettledShelf").mockImplementation((input) => ({
      ...originalShelf(input),
      loading,
      retry: () => {
        loading = true;
      },
    }));
    const activeProject = project("active");
    const threads = Array.from({ length: 70 }, (_, index) =>
      makeThreadFixture({
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
        id: ThreadId.make(`settled-${index}`),
        title: `Settled thread ${index}`,
        settledOverride: "settled",
        settledAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    threads.unshift(threadShell(activeProject.id, 100));
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({
      kind: "server",
      threadRef: { environmentId: activeProject.environmentId, threadId: threads[0]!.id },
    });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: { environmentId: activeProject.environmentId, threadId: threads[0]!.id },
    });
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          activeProject.environmentId,
          {
            scratchWorkspaceRoot: null,
            shellThreadFamilies: false,
          } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );
    await using screen = await render(
      <SidebarProvider
        {...workspaceAreaProps("sidebar", 0, "Threads")}
        style={{ height: 400, minHeight: 400 }}
      >
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const shelf = screen.container.querySelector<HTMLElement>(
      '[data-sidebar-row="shelf:settled"]',
    )!;
    if (shelf.getAttribute("aria-expanded") === "false") await act(() => shelf.click());
    const more = screen.getByRole("button", { name: "Show 25 more", exact: true });
    await expect.element(more).toBeInTheDocument();
    const moreButton = more.element() as HTMLButtonElement;
    const viewport = moreButton.closest<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
    viewport.style.height = "300px";
    viewport.style.maxHeight = "300px";
    moreButton.scrollIntoView({ block: "nearest" });
    const before = viewport.scrollTop;
    expect(before).toBeGreaterThan(0);
    moreButton.focus({ preventScroll: true });
    await act(() => moreButton.click());
    await expect
      .element(screen.getByRole("button", { name: "Loading", exact: true }))
      .toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: "Loading", exact: true }))
      .toHaveFocus();
    expect(viewport.scrollTop).toBe(before);
    const loadedRows = screen.container.querySelectorAll("[data-thread-item]").length;
    await act(() => moreButton.click());
    expect(screen.container.querySelectorAll("[data-thread-item]")).toHaveLength(loadedRows);
  });
});

describe("sidebar ongoing threads", () => {
  it("opens a thread that needs the user from above closed project folders", async () => {
    using stack = new DisposableStack();
    const initialUiState = useUiStateStore.getState();
    stack.defer(() => useUiStateStore.setState(initialUiState, true));
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarLayout: "projects" });
    const projects = [project("active"), project("idle")];
    vi.mocked(useProjects).mockReturnValue(projects);
    useUiStateStore.setState({
      sidebarProjectScopeKeys: [],
      projectExpandedById: Object.fromEntries(
        buildSidebarProjectSnapshots({
          projects,
          settings: DEFAULT_CLIENT_SETTINGS,
          primaryEnvironmentId: null,
          resolveEnvironmentLabel: () => null,
        }).map((group) => [group.projectKey, false]),
      ),
    });
    const asks = threadShell(projects[0]!.id, 0);
    const waits = threadShell(projects[1]!.id, 1);
    const runtime = {
      status: "running" as const,
      activeRunId: null,
      providerInstanceId: asks.providerInstanceId,
      providerName: "Codex",
      lastError: null,
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    vi.mocked(useQuietThreadShells).mockReturnValue([
      { ...asks, runtime, hasPendingApprovals: true },
      {
        ...waits,
        runtime: { ...runtime, status: "idle" },
        pendingBackgroundTasks: [
          { taskId: "bg-1", description: "Watch build", kind: "monitor", awaited: true },
        ],
      },
      threadShell(projects[1]!.id, 2),
    ]);
    const openThreadRef = scopeThreadRef(waits.environmentId, waits.id);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: openThreadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: null,
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn(),
      routeDraftId: null,
      routeThreadRef: openThreadRef,
    });
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    await expect.element(screen.getByTestId("sidebar-ongoing-toggle")).toBeInTheDocument();
    expect(
      screen
        .getByTestId("sidebar-ongoing-row")
        .elements()
        .map((row) => row.getAttribute("aria-label")),
    ).toEqual(["Thread 0, Approval, active", "Thread 1, Waiting, idle"]);
    // Workspace focus goes to the first current row, which must stay the thread's own row.
    expect(
      screen.container
        .querySelector('[data-sidebar-row][aria-current="page"]')
        ?.getAttribute("data-sidebar-row"),
    ).toBe("local:thread-1");
    expect(screen.container.querySelector('[data-sidebar-row="local:thread-0"]')).toBeNull();
    await userEvent.click(
      screen.getByRole("button", { name: "Thread 0, Approval, active", exact: true }),
    );
    await vi.waitFor(() => expect(screen.router!.state.location.pathname).toBe("/local/thread-0"));
  });
});
