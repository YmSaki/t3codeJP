import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

const mocks = await vi.hoisted(async () => {
  const { Atom, AtomRegistry, AsyncResult } = await import("effect/reactivity");
  const Option = await import("effect/Option");
  return {
    query: vi.fn(),
    registry: AtomRegistry.make(),
    status: Atom.make("live"),
    state: Atom.make(
      AsyncResult.success({ snapshot: Option.some({ olderSettled: { before: "2026-01-01" } }) }),
    ),
  };
});
vi.mock("@t3tools/client-runtime/state/runtime", () => ({ executeAtomQuery: mocks.query }));
vi.mock("../rpc/atomRegistry", () => ({ appAtomRegistry: mocks.registry }));
vi.mock("./shell", () => ({
  environmentShell: { statusAtom: () => mocks.status, stateAtom: () => mocks.state },
}));
vi.mock("./entities", () => ({
  readThreadShells: () => [],
  readProjects: () => [{ environmentId: "env", id: "project", archivedAt: null }],
}));
vi.mock("./threads", () => ({ olderSettledThreads: { newestAtom: () => Atom.make(null) } }));

import { openRepository } from "./repositoryNavigation";

it.each(["resync", "resync-complete", "navigation-away-and-back", "snapshot", "unchanged"])(
  "revalidates a pending repository open after %s",
  async (change) => {
    const ref = { environmentId: "env" as EnvironmentId, projectId: "project" as ProjectId };
    mocks.query.mockReset();
    mocks.registry.set(mocks.status, "live");
    const pending = Promise.withResolvers<{ _tag: "Success"; value: ThreadId | null }>();
    mocks.query.mockReturnValueOnce(pending.promise);
    const newThread = vi.fn();
    const openThread = vi.fn();
    let navigate = () => {};
    const unsubscribe = vi.fn();
    let href = "/workspace";
    const actions = {
      newThread,
      openThread,
      currentHref: () => href,
      subscribeNavigation: (invalidate: () => void) => {
        navigate = invalidate;
        return unsubscribe;
      },
    };
    const opening = openRepository(ref, actions);
    expect(mocks.query).toHaveBeenCalledOnce();
    if (change === "resync" || change === "resync-complete") {
      mocks.registry.set(mocks.status, "synchronizing");
      if (change === "resync-complete") mocks.registry.set(mocks.status, "live");
    }
    if (change === "navigation-away-and-back") {
      href = "/elsewhere";
      navigate();
      href = "/workspace";
      navigate();
      expect(actions.currentHref()).toBe("/workspace");
    }
    if (change === "snapshot") {
      mocks.registry.set(
        mocks.state,
        AsyncResult.success({ snapshot: Option.some({ olderSettled: { before: "2026-02-01" } }) }),
      );
    }
    pending.resolve({ _tag: "Success", value: null });
    await opening;
    expect(newThread).toHaveBeenCalledTimes(change === "unchanged" ? 1 : 0);
    expect(openThread).not.toHaveBeenCalled();
    expect(unsubscribe).toHaveBeenCalledOnce();
  },
);
