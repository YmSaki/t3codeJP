import {
  ArtifactId,
  EnvironmentId,
  ProjectId,
  ThreadId,
  type Artifact,
  type ArtifactResult,
  type ArtifactUserActionInput,
} from "@t3tools/contracts";
import { useSyncExternalStore } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import "../../index.css";
import { ArtifactPanel } from "./ArtifactPanel";
import { ArtifactCard } from "./ArtifactCard";

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  commands: vi.fn(),
  markdownRender: vi.fn(),
}));
vi.mock(import("../../state/artifacts"), () => ({
  useArtifact: mocks.query,
  useArtifactVersions: () => ({ data: { versions: [] } }) as never,
  useArtifactCommands: mocks.commands,
  useThreadArtifacts: vi.fn(),
}));
vi.mock(import("../../hooks/useHtmlRenderTheme"), () => ({
  useHtmlRenderTheme: () => ({ appearance: "light" }) as never,
}));
vi.mock(import("../ChatMarkdown"), async (original) => {
  const { default: ChatMarkdown } = await original();
  return {
    default: ((props: React.ComponentProps<typeof ChatMarkdown>) => {
      mocks.markdownRender();
      return <ChatMarkdown {...props} />;
    }) as typeof ChatMarkdown,
  };
});

function setup() {
  mocks.query.mockReset();
  mocks.commands.mockReset();
  mocks.markdownRender.mockClear();
  const artifact: Artifact = {
    id: ArtifactId.make("artifact-plan"),
    environmentId: EnvironmentId.make("env"),
    projectId: ProjectId.make("project"),
    threadId: ThreadId.make("thread"),
    kind: "markdown",
    title: "Plan",
    currentVersion: 1,
    stateVersion: 0,
    state: {},
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
    archivedAt: null,
  };
  const content = "# Plan\n- [ ] First task\nPrivate document body\n";
  let data: ArtifactResult = {
    artifact,
    version: {
      artifactId: artifact.id,
      version: 1,
      author: "agent",
      content,
      createdAt: artifact.createdAt,
    },
  };
  const listeners = new Set<() => void>();
  mocks.query.mockImplementation(() => {
    const snapshot = useSyncExternalStore(
      (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      () => data,
    );
    return { data: snapshot, isPending: false, error: null };
  });
  const revise = vi.fn(async ({ input }: { input: { content: string } }) => {
    data = {
      artifact: { ...artifact, currentVersion: 2 },
      version: { ...data.version, version: 2, content: input.content },
    };
    listeners.forEach((listener) => listener());
    return { _tag: "Success", value: data };
  });
  const dispatchAction = vi.fn(async ({ input }: { input: ArtifactUserActionInput }) => ({
    _tag: "Success",
    value: { startedTurn: true, prompt: input.action.promptText },
  }));
  const commands = { revise, dispatchAction };
  mocks.commands.mockReturnValue(commands);
  return { artifact, content, revise, dispatchAction, onSendPrompt: vi.fn() };
}

it("saves a preview task click as a new artifact version", async () => {
  const state = setup();
  await using screen = await render(
    <ArtifactPanel
      environmentId={state.artifact.environmentId}
      threadId={state.artifact.threadId}
      artifactId={state.artifact.id}
    />,
  );
  await screen.getByRole("checkbox").click();
  await vi.waitFor(() =>
    expect(state.revise).toHaveBeenCalledWith({
      environmentId: state.artifact.environmentId,
      input: {
        artifactId: state.artifact.id,
        content: state.content.replace("[ ]", "[x]"),
        author: "user",
        summary: 'Checked "First task"',
      },
    }),
  );
  await expect.element(screen.getByRole("checkbox")).toBeChecked();
  await expect.element(screen.getByText("v2", { exact: true })).toBeVisible();
});

it("sends whole-document and optional line requests without rerendering the preview on typing", async () => {
  const state = setup();
  await using screen = await render(
    <ArtifactPanel
      environmentId={state.artifact.environmentId}
      threadId={state.artifact.threadId}
      artifactId={state.artifact.id}
      onSendPrompt={state.onSendPrompt}
    />,
  );
  const renders = mocks.markdownRender.mock.calls.length;
  await userEvent.type(screen.getByRole("textbox", { name: "Request AI revision" }), "Shorten it");
  expect(mocks.markdownRender).toHaveBeenCalledTimes(renders);
  await screen.getByRole("button", { name: "Source", exact: true }).click();
  await expect.element(screen.getByText("3", { exact: true })).toBeVisible();
  expect(screen.getByText("4", { exact: true }).query()).toBeNull();
  await screen.getByRole("button", { name: "Preview", exact: true }).click();
  await expect
    .element(screen.getByRole("textbox", { name: "Request AI revision" }))
    .toHaveValue("Shorten it");
  await screen.getByRole("button", { name: "Send revision request" }).click();
  await vi.waitFor(() => expect(state.onSendPrompt).toHaveBeenCalledTimes(1));
  const prompt = state.onSendPrompt.mock.calls[0]![0] as string;
  expect(prompt).toContain(`(id: ${state.artifact.id})`);
  expect(prompt).toContain("Request: Shorten it");
  expect(prompt).not.toContain(state.content);
  expect(prompt).not.toContain("Private document body");
  await screen.getByRole("button", { name: "Specific line range" }).click();
  await screen.getByRole("spinbutton", { name: "Start line" }).fill("2");
  await screen.getByRole("spinbutton", { name: "End line" }).fill("2");
  await userEvent.type(screen.getByRole("textbox", { name: "Request AI revision" }), "Expand task");
  await screen.getByRole("button", { name: "Send revision request" }).click();
  await vi.waitFor(() => expect(state.onSendPrompt).toHaveBeenCalledTimes(2));
  expect(state.onSendPrompt.mock.calls[1]![0]).toContain(
    "1. line 2\n```markdown\n- [ ] First task\n```",
  );
  expect(state.onSendPrompt.mock.calls[1]![0]).toContain("Request: Expand task");
  expect(state.onSendPrompt.mock.calls[1]![0]).not.toContain("Private document body");
  const heading = screen.getByRole("heading", { name: "Plan", exact: true, level: 1 });
  await userEvent.dragAndDrop(heading, heading, {
    sourcePosition: { x: 1, y: 8 },
    targetPosition: { x: 35, y: 8 },
  });
  const selected = window.getSelection()?.toString().trim();
  expect(selected).toBeTruthy();
  await expect.element(screen.getByRole("button", { name: "Clear selection" })).toBeVisible();
  await userEvent.type(
    screen.getByRole("textbox", { name: "Request AI revision" }),
    "Rephrase this",
  );
  await screen.getByRole("button", { name: "Send revision request" }).click();
  await vi.waitFor(() => expect(state.onSendPrompt).toHaveBeenCalledTimes(3));
  expect(state.dispatchAction.mock.calls[2]![0].input.action).toMatchObject({
    actionName: "revise_markdown_selection",
    payload: { selectedText: selected, version: 1 },
  });
  expect(state.onSendPrompt.mock.calls[2]![0]).toContain(JSON.stringify(selected));
  expect(state.onSendPrompt.mock.calls[2]![0]).toContain("Rephrase this");
  expect(state.onSendPrompt.mock.calls[2]![0]).not.toContain("First task");
  expect(screen.getByRole("button", { name: "Clear selection" }).query()).toBeNull();
  await userEvent.dragAndDrop(heading, heading, {
    sourcePosition: { x: 1, y: 8 },
    targetPosition: { x: 35, y: 8 },
  });
  await expect.element(screen.getByRole("button", { name: "Clear selection" })).toBeVisible();
  await screen.rerender(
    <ArtifactPanel
      environmentId={EnvironmentId.make("another-environment")}
      threadId={state.artifact.threadId}
      artifactId={state.artifact.id}
    />,
  );
  expect(screen.getByRole("button", { name: "Clear selection" }).query()).toBeNull();
});

it("sends a card revision referencing the artifact without the document body", async () => {
  const state = setup();
  await using screen = await render(
    <ArtifactCard
      environmentId={state.artifact.environmentId}
      threadId={state.artifact.threadId}
      artifact={state.artifact}
      onSendPrompt={state.onSendPrompt}
    />,
  );
  await userEvent.type(screen.getByRole("textbox"), "Shorten it");
  await screen.getByRole("button", { name: "Send", exact: true }).click();
  await vi.waitFor(() => expect(state.onSendPrompt).toHaveBeenCalledTimes(1));
  expect(state.onSendPrompt.mock.calls[0]![0]).toContain(`(id: ${state.artifact.id})`);
  expect(state.onSendPrompt.mock.calls[0]![0]).toContain("Request: Shorten it");
  expect(state.onSendPrompt.mock.calls[0]![0]).not.toContain("Private document body");
});
