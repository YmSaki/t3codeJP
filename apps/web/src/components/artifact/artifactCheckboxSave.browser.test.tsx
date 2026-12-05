import {
  ArtifactId,
  ArtifactStateConflictError,
  EnvironmentId,
  ProjectId,
  ThreadId,
  type ArtifactResult,
  type ArtifactReviseInput,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { useSyncExternalStore } from "react";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import "../../index.css";
import { ArtifactCard } from "./ArtifactCard";
import { ArtifactPanel } from "./ArtifactPanel";

const mocks = vi.hoisted(() => ({ query: vi.fn(), revise: vi.fn(), toast: vi.fn() }));

vi.mock(import("../../state/artifacts"), () => ({
  useArtifact: mocks.query,
  useArtifactVersions: () => ({ data: { versions: [] }, refresh: () => {} }) as never,
  useArtifactCommands: () => ({ revise: mocks.revise }) as never,
  useThreadArtifacts: vi.fn(),
}));

vi.mock(import("../../hooks/useHtmlRenderTheme"), () => ({
  useHtmlRenderTheme: () => ({ appearance: "light" }) as never,
}));

vi.mock(import("../ui/toast"), async (original) => {
  const actual = await original();
  return { ...actual, toastManager: { ...actual.toastManager, add: mocks.toast } };
});

function setup() {
  mocks.query.mockReset();
  mocks.revise.mockReset();
  mocks.toast.mockReset();
  const artifactId = ArtifactId.make("artifact-plan");
  const environmentId = EnvironmentId.make("env");
  const threadId = ThreadId.make("thread");
  const createdAt = "2026-11-01T00:00:00.000Z";
  const content = "- [ ] First task\n";
  const initial: ArtifactResult = {
    artifact: {
      id: artifactId,
      environmentId,
      projectId: ProjectId.make("project"),
      threadId,
      kind: "markdown",
      title: "Plan",
      currentVersion: 1,
      stateVersion: 0,
      state: {},
      createdAt,
      updatedAt: createdAt,
      archivedAt: null,
    },
    version: { artifactId, version: 1, author: "agent", content, createdAt },
  };
  let latest = initial;
  let displayed = initial;
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  const refresh = () => {
    displayed = latest;
    for (const listener of listeners) listener();
  };
  const save = (content: string, author: "agent" | "user") => {
    const version = latest.version.version + 1;
    latest = {
      artifact: { ...initial.artifact, currentVersion: version },
      version: { ...initial.version, version, content, author },
    };
  };
  mocks.query.mockImplementation(() => ({
    data: useSyncExternalStore(subscribe, () => displayed),
    refresh,
  }));
  mocks.revise.mockImplementation(async ({ input }: { input: ArtifactReviseInput }) => {
    const actualVersion = latest.version.version;
    if (input.expectedVersion !== undefined && input.expectedVersion !== actualVersion) {
      return {
        _tag: "Failure",
        cause: Cause.fail(
          new ArtifactStateConflictError({
            artifactId,
            expectedVersion: input.expectedVersion,
            actualVersion,
          }),
        ),
      };
    }
    save(input.content, "user");
    refresh();
    return { _tag: "Success", value: latest };
  });
  return { initial, latest: () => latest, save };
}

it.each(["panel", "card"] as const)(
  "preserves edits from another client when the artifact %s has a stale checkbox",
  async (surface) => {
    const { initial, latest, save } = setup();
    const { id: artifactId, environmentId, threadId } = initial.artifact;
    await using screen = await render(
      surface === "panel" ? (
        <ArtifactPanel artifactId={artifactId} environmentId={environmentId} threadId={threadId} />
      ) : (
        <ArtifactCard
          artifact={initial.artifact}
          environmentId={environmentId}
          threadId={threadId}
        />
      ),
    );
    const checkbox = screen.getByRole("checkbox").first();
    await checkbox.click();
    await expect.element(checkbox).toBeChecked();
    expect(latest().version.content).toBe("- [x] First task\n");

    const elsewhere = "- [x] First task\n- [ ] Edited elsewhere\n";
    save(elsewhere, "agent");
    await checkbox.click();
    await vi.waitFor(() => {
      expect(latest().version.content).toBe(elsewhere);
      expect(mocks.toast).toHaveBeenCalledWith(expect.objectContaining({ type: "error" }));
    });
    await expect.element(screen.getByText("Edited elsewhere", { exact: true })).toBeVisible();
    await expect.element(checkbox).toBeChecked();
  },
);
