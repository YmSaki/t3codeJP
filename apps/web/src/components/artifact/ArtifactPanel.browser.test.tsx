import {
  ArtifactId,
  ArtifactStateConflictError,
  type Artifact,
  type ArtifactResult,
  type ArtifactReviseInput,
  type ArtifactUserActionInput,
} from "@t3tools/contracts/artifact";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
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
  toast: vi.fn(),
}));
vi.mock(import("../ui/toast"), async (original) => {
  const actual = await original();
  return { ...actual, toastManager: { ...actual.toastManager, add: mocks.toast } };
});
vi.mock(import("../../state/artifacts"), () => ({
  useArtifact: mocks.query,
  useArtifactVersions: () => ({ data: { versions: [] }, refresh: vi.fn() }) as never,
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

function setup(
  content = "# Plan\n- [ ] First task\nPrivate document body\n\nRepeated note\n\nRepeated note\n",
) {
  mocks.query.mockReset();
  mocks.commands.mockReset();
  mocks.markdownRender.mockClear();
  mocks.toast.mockReset();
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
  const saved = (version: number, text: string, author: "agent" | "user"): ArtifactResult => ({
    artifact: { ...artifact, currentVersion: version },
    version: {
      artifactId: artifact.id,
      version,
      author,
      content: text,
      createdAt: artifact.createdAt,
    },
  });
  let latest = saved(1, content, "agent");
  let data = latest;
  const listeners = new Set<() => void>();
  const showLatest = () => {
    data = latest;
    listeners.forEach((listener) => listener());
  };
  mocks.query.mockImplementation(() => {
    const snapshot = useSyncExternalStore(
      (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      () => data,
    );
    return { data: snapshot, isPending: false, error: null, refresh: showLatest };
  });
  const saveFromAnotherClient = (text: string) => {
    latest = saved(latest.artifact.currentVersion + 1, text, "agent");
  };
  // Mirrors ArtifactStore.revise: a stale expectedVersion is rejected, a missing one is not checked.
  const revise = vi.fn(async ({ input }: { input: ArtifactReviseInput }) => {
    const actualVersion = latest.artifact.currentVersion;
    if (input.expectedVersion !== undefined && input.expectedVersion !== actualVersion) {
      return {
        _tag: "Failure",
        cause: Cause.fail(
          new ArtifactStateConflictError({
            artifactId: artifact.id,
            expectedVersion: input.expectedVersion,
            actualVersion,
          }),
        ),
      };
    }
    latest = saved(actualVersion + 1, input.content, "user");
    showLatest();
    return { _tag: "Success", value: latest };
  });
  // Mirrors ArtifactService: a selection quoting another version than the active one is rejected.
  const dispatchAction = vi.fn(async ({ input }: { input: ArtifactUserActionInput }) => {
    const quoted = input.action.payload.version;
    const actualVersion = latest.artifact.currentVersion;
    return typeof quoted === "number" && quoted !== actualVersion
      ? {
          _tag: "Failure",
          cause: Cause.fail(
            new ArtifactStateConflictError({
              artifactId: artifact.id,
              expectedVersion: quoted,
              actualVersion,
            }),
          ),
        }
      : { _tag: "Success", value: { startedTurn: true, prompt: input.action.promptText } };
  });
  const commands = { revise, dispatchAction };
  mocks.commands.mockReturnValue(commands);
  return {
    artifact,
    content,
    revise,
    dispatchAction,
    onSendPrompt: vi.fn(),
    latest: () => latest,
    saveFromAnotherClient,
  };
}

it("saves a preview task click as a new version of the displayed one, never over a newer save", async () => {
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
        expectedVersion: 1,
      },
    }),
  );
  await expect.element(screen.getByRole("checkbox")).toBeChecked();
  await expect.element(screen.getByText("v2", { exact: true })).toBeVisible();

  const elsewhere = "# Plan\n- [x] First task\nEdited elsewhere\n";
  state.saveFromAnotherClient(elsewhere);
  await screen.getByRole("checkbox").click();
  await vi.waitFor(() =>
    expect(mocks.toast).toHaveBeenCalledWith(
      expect.objectContaining({ type: "error", title: "Could not update checkbox" }),
    ),
  );
  expect(state.revise).toHaveBeenLastCalledWith(
    expect.objectContaining({ input: expect.objectContaining({ expectedVersion: 2 }) }),
  );
  expect(state.latest().version.content).toBe(elsewhere);
  await expect.element(screen.getByText("v3", { exact: true })).toBeVisible();
  await expect.element(screen.getByRole("checkbox")).toBeChecked();
});

it("sends whole-document and optional line requests without rerendering the preview on typing", async () => {
  for (const { content, selectedText, wrongQuote, occurrence = 1 } of [
    { content: "1**2**\n\n12\n\n12. item", selectedText: "12", wrongQuote: "12. item" },
    {
      content: "- [x] a\n\nx\n\n    code",
      selectedText: "x",
      wrongQuote: "- [x] a",
      occurrence: 0,
    },
    {
      content: "/tmp/%61.ts\n\na.ts\n\n/tmp/a.ts/other.md",
      selectedText: "a.ts",
      occurrence: 0,
      wrongQuote: "/tmp/a.ts/other.md",
    },
    {
      content: "**/tmp/%61.ts**\n\na.ts\n\n**/tmp/a.ts/other.md**",
      selectedText: "a.ts",
      occurrence: 0,
      wrongQuote: "/tmp/a.ts/other.md",
    },
    {
      content:
        '::artifact-template{artifact_kind="document" display_name="A" skill_directory="/s" skill_name="artifact-template-a"}\n\nDocument template\n\n::artifact-template{artifact_kind="image" display_name="B" skill_directory="/Document template" skill_name="artifact-template-b"}',
      selectedText: "Document template",
      wrongQuote: 'artifact_kind="image"',
    },
  ]) {
    const ambiguous = setup(content);
    await using preview = await render(
      <ArtifactPanel
        environmentId={ambiguous.artifact.environmentId}
        threadId={ambiguous.artifact.threadId}
        artifactId={ambiguous.artifact.id}
        onSendPrompt={ambiguous.onSendPrompt}
      />,
    );
    const paragraph = preview.getByText(selectedText, { exact: true }).nth(occurrence).element();
    const range = document.createRange();
    range.selectNodeContents(paragraph);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    paragraph.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
    await expect.element(preview.getByRole("button", { name: "Clear selection" })).toBeVisible();
    await userEvent.type(
      preview.getByRole("textbox", { name: "Request AI revision" }),
      "Revise the selected paragraph",
    );
    await preview.getByRole("button", { name: "Send revision request" }).click();
    await vi.waitFor(() =>
      expect(
        ambiguous.dispatchAction.mock.calls.length + mocks.toast.mock.calls.length,
      ).toBeGreaterThan(0),
    );
    for (const [request] of ambiguous.dispatchAction.mock.calls) {
      expect(request.input.action.payload).toMatchObject({ startLine: 3, endLine: 3, version: 1 });
      expect(request.input.action.promptText).not.toContain(wrongQuote);
    }
  }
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
  await expect.element(screen.getByText("7", { exact: true })).toBeVisible();
  expect(screen.getByText("8", { exact: true }).query()).toBeNull();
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
  const secondRepeat = screen.getByText("Repeated note", { exact: true }).nth(1);
  const dragAcrossSecondRepeat = () =>
    userEvent.dragAndDrop(secondRepeat, secondRepeat, {
      sourcePosition: { x: 1, y: 8 },
      targetPosition: { x: 60, y: 8 },
    });
  await dragAcrossSecondRepeat();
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
    payload: { startLine: 7, endLine: 7, version: 1 },
  });
  expect(state.onSendPrompt.mock.calls[2]![0]).toContain(
    "1. line 7\n```markdown\nRepeated note\n```",
  );
  expect(state.onSendPrompt.mock.calls[2]![0]).toContain(JSON.stringify(selected));
  expect(state.onSendPrompt.mock.calls[2]![0]).toContain("Rephrase this");
  expect(state.onSendPrompt.mock.calls[2]![0]).not.toContain("First task");
  expect(screen.getByRole("button", { name: "Clear selection" }).query()).toBeNull();

  await dragAcrossSecondRepeat();
  await expect.element(screen.getByRole("button", { name: "Clear selection" })).toBeVisible();
  state.saveFromAnotherClient(`${state.content}\nAdded elsewhere\n`);
  await userEvent.type(screen.getByRole("textbox", { name: "Request AI revision" }), "Shorten");
  const staleGuidance = expect.objectContaining({
    title: "Could not send revision request",
    description:
      "This document has a newer version. Open the latest version and select the passage again.",
  });
  await screen.getByRole("button", { name: "Send revision request" }).click();
  await vi.waitFor(() => expect(mocks.toast).toHaveBeenCalledWith(staleGuidance));
  expect(state.dispatchAction).toHaveBeenCalledTimes(4);
  expect(state.onSendPrompt).toHaveBeenCalledTimes(3);
  await expect.element(screen.getByText("v2", { exact: true })).toBeVisible();
  mocks.toast.mockClear();
  await screen.getByRole("button", { name: "Send revision request" }).click();
  await vi.waitFor(() => expect(mocks.toast).toHaveBeenCalledWith(staleGuidance));
  expect(state.dispatchAction).toHaveBeenCalledTimes(4);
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
