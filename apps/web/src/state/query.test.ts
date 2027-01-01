import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, vi } from "vite-plus/test";

import { environmentQueryDataAtom, peekEnvironmentQueryData } from "./query";

interface Metadata {
  readonly kind: "file" | "directory";
  readonly byteLength?: number;
}

describe("environmentQueryDataAtom", () => {
  it("lets search read the shared answer without starting a query or its mount refresh", () => {
    const registry = AtomRegistry.make();
    const load = vi.fn(() => AsyncResult.success("cached"));
    const cache = Atom.make(() => load());
    const refresh = vi.fn();
    const query = Atom.transform(
      cache,
      (get) => {
        refresh();
        return get(cache);
      },
      { initialValueTarget: cache },
    );
    expect(peekEnvironmentQueryData(registry, query)).toBeNull();
    expect(load).not.toHaveBeenCalled();
    registry.get(cache);
    expect(peekEnvironmentQueryData(registry, query)).toBe("cached");
    const summary = Atom.make<AsyncResult.AsyncResult<string | null, string>>(
      AsyncResult.initial(),
    );
    const denied = Atom.make(
      AsyncResult.fail("denied", {
        previousSuccess: Option.some(AsyncResult.success("restricted")),
      }),
    );
    registry.get(denied);
    expect(peekEnvironmentQueryData(registry, denied)).toBeNull();
    expect(peekEnvironmentQueryData(registry, summary, query)).toBe("cached");
    expect(registry.getNodes().has(summary)).toBe(false);
    registry.set(summary, AsyncResult.success(null));
    expect(peekEnvironmentQueryData(registry, summary, query)).toBeNull();
    registry.set(summary, registry.get(denied));
    expect(peekEnvironmentQueryData(registry, summary, query)).toBeNull();
    expect(refresh).not.toHaveBeenCalled();
    registry.dispose();
  });

  it("holds through a refetch that brings the same data back, and passes a change on", () => {
    const loaded = AsyncResult.success<Metadata>(
      { kind: "file", byteLength: 12 },
      { timestamp: 1 },
    );
    const query = Atom.make<AsyncResult.AsyncResult<Metadata, Error>>(loaded);
    const data = environmentQueryDataAtom(query);
    expect(environmentQueryDataAtom(query)).toBe(data);

    const registry = AtomRegistry.make();
    const heard = vi.fn<(value: Metadata | null) => void>();
    const unsubscribe = registry.subscribe(data, heard);
    const first = registry.get(data);
    expect(first).toEqual({ kind: "file", byteLength: 12 });

    registry.set(query, AsyncResult.waiting(loaded));
    registry.set(query, AsyncResult.success({ kind: "file", byteLength: 12 }, { timestamp: 2 }));
    expect(registry.get(data)).toBe(first);
    expect(heard).not.toHaveBeenCalled();

    registry.set(query, AsyncResult.success({ kind: "file", byteLength: 13 }, { timestamp: 3 }));
    expect(heard).toHaveBeenCalledExactlyOnceWith({ kind: "file", byteLength: 13 });

    unsubscribe();
    registry.dispose();
  });
});
