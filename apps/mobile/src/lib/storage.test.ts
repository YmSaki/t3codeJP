import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { beforeEach, describe, expect, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => {
  const values = new Map<string, string>();
  let preferencesJson: string | null = null;
  let preferencesUpdatedAt = 0;
  let loadPreferencesFails = false;
  let savePreferencesFails = false;
  return {
    configure: vi.fn<(config: { dispatchingEnabled: boolean }) => void>(),
    dispatchEvents: vi.fn(async () => {}),
    clear: () => {
      values.clear();
      preferencesJson = null;
      preferencesUpdatedAt = 0;
      loadPreferencesFails = false;
      savePreferencesFails = false;
    },
    getStoredValue: (key: string) => values.get(key) ?? null,
    getPreferencesJson: () => preferencesJson,
    setPreferencesJson: (value: string, updatedAt: number) => {
      preferencesJson = value;
      preferencesUpdatedAt = updatedAt;
    },
    setDatabaseFailures: (load: boolean, save: boolean) => {
      loadPreferencesFails = load;
      savePreferencesFails = save;
    },
    getItemAsync: vi.fn((key: string) => Promise.resolve(values.get(key) ?? null)),
    setItemAsync: vi.fn((key: string, value: string) => {
      values.set(key, value);
      return Promise.resolve();
    }),
    deleteItemAsync: vi.fn((key: string) => {
      values.delete(key);
      return Promise.resolve();
    }),
    database: {
      closeAsync: vi.fn(() => Promise.resolve()),
      execAsync: vi.fn(() => Promise.resolve()),
      withExclusiveTransactionAsync: vi.fn(
        (run: (transaction: { execAsync: () => Promise<void> }) => Promise<void>) =>
          run({ execAsync: () => Promise.resolve() }),
      ),
      getFirstAsync: vi.fn((sql: string) => {
        if (sql.includes("PRAGMA user_version")) {
          return Promise.resolve({ user_version: 1 });
        }
        if (loadPreferencesFails) {
          return Promise.reject(new Error("database unavailable"));
        }
        return Promise.resolve(
          preferencesJson === null
            ? null
            : { payload: preferencesJson, updatedAt: preferencesUpdatedAt },
        );
      }),
      runAsync: vi.fn((_sql: string, payload?: unknown, updatedAt?: unknown) => {
        if (savePreferencesFails) {
          return Promise.reject(new Error("database unavailable"));
        }
        if (typeof payload === "string") {
          preferencesJson = payload;
        }
        if (typeof updatedAt === "number") {
          preferencesUpdatedAt = updatedAt;
        }
        return Promise.resolve();
      }),
    },
  };
});

vi.mock("expo", () => ({
  requireOptionalNativeModule: () => null,
}));

vi.mock("expo-secure-store", () => ({
  deleteItemAsync: mocks.deleteItemAsync,
  getItemAsync: mocks.getItemAsync,
  setItemAsync: mocks.setItemAsync,
}));

vi.mock("expo-sqlite", () => ({
  openDatabaseAsync: vi.fn(() => Promise.resolve(mocks.database)),
}));

vi.mock("expo-crypto", () => ({
  getRandomBytes: vi.fn(() => new Uint8Array(16)),
}));

vi.mock("expo-constants", () => ({
  default: { expoConfig: { extra: { relay: { url: "https://relay.test" } } } },
}));

vi.mock("expo-observe", () => ({
  Observe: { configure: mocks.configure, dispatchEvents: mocks.dispatchEvents },
}));

vi.mock("react-native", () => ({
  AppState: { currentState: "active" },
  Platform: {
    OS: "ios",
  },
}));

import { mobilePreferencesAtom, saveMobilePreferences } from "../state/preferences";
import { loadPreferences, savePreferencesPatch } from "../persistence/imperative";

describe("mobile connection storage", () => {
  beforeEach(() => {
    mocks.clear();
    vi.clearAllMocks();
  });

  it("persists tab order locally and retains it when another preference changes", async () => {
    const navigationTabOrder = ["usage", "threads", "pullRequests"];
    const hiddenNavigationTabs = ["issues", "home"];
    await savePreferencesPatch({ navigationTabOrder, hiddenNavigationTabs });
    await savePreferencesPatch({ baseFontSize: 19 });
    await expect(loadPreferences()).resolves.toEqual({
      navigationTabOrder,
      hiddenNavigationTabs,
      baseFontSize: 19,
    });
  });

  it("ignores invalid tab-order entries without dropping other saved preferences", async () => {
    mocks.setPreferencesJson(
      JSON.stringify({
        navigationTabOrder: ["usage", null, 4, "threads"],
        hiddenNavigationTabs: ["home", null],
        baseFontSize: 18,
      }),
      1,
    );
    await expect(loadPreferences()).resolves.toEqual({
      navigationTabOrder: ["usage", "threads"],
      hiddenNavigationTabs: ["home"],
      baseFontSize: 18,
    });
  });

  it("waits for SQLite to recover before loading and migrating legacy preferences", async () => {
    const legacy = JSON.stringify({ baseFontSize: 17 });
    await mocks.setItemAsync("t3code.preferences", legacy);
    mocks.setDatabaseFailures(true, true);
    await expect(loadPreferences()).rejects.toMatchObject({ _tag: "MobilePreferencesLoadError" });
    expect(mocks.getStoredValue("t3code.preferences")).toBe(legacy);

    mocks.setDatabaseFailures(false, false);
    await expect(loadPreferences()).resolves.toEqual({ baseFontSize: 17 });
    expect(mocks.getPreferencesJson()).toBe(legacy);
    expect(mocks.getStoredValue("t3code.preferences")).toBeNull();
  });

  it("falls back to secure storage when SQLite cannot save preferences", async () => {
    mocks.setDatabaseFailures(false, true);
    await expect(savePreferencesPatch({ baseFontSize: 19 })).resolves.toEqual({ baseFontSize: 19 });
    const fallback = JSON.parse(mocks.getStoredValue("t3code.preferences.fallback") ?? "") as {
      readonly payload: string;
      readonly updatedAt: number;
    };
    expect(JSON.parse(fallback.payload)).toEqual({ baseFontSize: 19 });
    expect(fallback.updatedAt).toEqual(expect.any(Number));
  });

  it("discards malformed saved PR and issue views without discarding other preferences", async () => {
    const validView = {
      id: "reviewing",
      name: "Review queue",
      environmentId: null,
      query: "bug",
      controls: { state: "open", involvement: "reviewing", filters: {}, sort: "updated" },
    } as const;
    const validIssueView = {
      id: "assigned",
      name: "Assigned",
      query: "",
      state: "open",
      involvement: "assigned",
      sort: "updated",
      labels: ["bug"],
      assignee: { login: "octocat", name: null },
    } as const;
    mocks.setPreferencesJson(
      JSON.stringify({
        baseFontSize: 17,
        pullRequestSavedViews: [
          validView,
          {
            ...validView,
            id: "invalid",
            name: "Broken",
            controls: { ...validView.controls, sort: "unknown" },
          },
        ],
        issueSavedViews: [validIssueView, { ...validIssueView, id: "invalid", involvement: "x" }],
      }),
      10,
    );
    expect(await loadPreferences()).toEqual({
      baseFontSize: 17,
      pullRequestSavedViews: [validView],
      issueSavedViews: [validIssueView],
    });
  });

  it.effect.each([true, false])(
    "keeps confirmed consent across a failed save (initial read fails: %s)",
    (readFails) =>
      Effect.gen(function* () {
        const saved = { crashReportsEnabled: true, baseFontSize: 17 };
        yield* Effect.promise(() => savePreferencesPatch(saved));
        vi.stubGlobal("__DEV__", true);
        const registry = AtomRegistry.make();
        let unmount: (() => void) | undefined;
        try {
          const observe = yield* Effect.promise(() => import("../features/observability/observe"));
          yield* Effect.promise(() => observe.savedCrashReportSettingApplied);
          if (readFails)
            mocks.getItemAsync.mockRejectedValueOnce(new Error("SecureStore unavailable"));
          unmount = registry.mount(mobilePreferencesAtom);
          const shown = yield* AtomRegistry.getResult(registry, mobilePreferencesAtom, {
            suspendOnWaiting: true,
          });
          expect(shown).toEqual(readFails ? {} : saved);
          expect(observe.getCrashReportsEnabled()).toBe(true);
          expect(mocks.configure).toHaveBeenLastCalledWith(
            expect.objectContaining({ dispatchingEnabled: true }),
          );

          mocks.getItemAsync.mockRejectedValueOnce(new Error("SecureStore unavailable"));
          const result = yield* Effect.result(
            saveMobilePreferences.run(registry, { baseFontSize: 19 }),
          );
          expect(result._tag).toBe("Failure");
          expect(AsyncResult.getOrElse(registry.get(mobilePreferencesAtom), () => ({}))).toEqual(
            shown,
          );
          expect(observe.getCrashReportsEnabled()).toBe(true);
          expect(mocks.configure).toHaveBeenLastCalledWith(
            expect.objectContaining({ dispatchingEnabled: true }),
          );
        } finally {
          unmount?.();
          registry.dispose();
          vi.unstubAllGlobals();
          vi.resetModules();
        }

        expect(yield* Effect.promise(loadPreferences)).toEqual(saved);
        expect(yield* Effect.promise(() => savePreferencesPatch({ baseFontSize: 19 }))).toEqual({
          ...saved,
          baseFontSize: 19,
        });
      }),
  );

  it("keeps dispatch closed when a saved opt-out in SecureStore cannot be read", async () => {
    await savePreferencesPatch({ crashReportsEnabled: true, baseFontSize: 19 });
    mocks.setDatabaseFailures(false, true);
    const latest = { crashReportsEnabled: false, baseFontSize: 21, language: "ja" };
    await expect(savePreferencesPatch(latest)).resolves.toEqual(latest);
    const fallback = mocks.getStoredValue("t3code.preferences.fallback");
    mocks.setDatabaseFailures(false, false);
    vi.resetModules();
    mocks.getItemAsync.mockImplementation((key) =>
      key === "t3code.preferences.fallback"
        ? Promise.reject(new Error("SecureStore unavailable"))
        : Promise.resolve(mocks.getStoredValue(key)),
    );
    vi.stubGlobal("__DEV__", true);
    try {
      const observe = await import("../features/observability/observe");
      await observe.savedCrashReportSettingApplied;
      expect(observe.getCrashReportsEnabled()).toBe(false);
      await expect(loadPreferences()).rejects.toMatchObject({ _tag: "MobilePreferencesLoadError" });
      await expect(savePreferencesPatch({ baseFontSize: 20 })).rejects.toMatchObject({
        _tag: "MobilePreferencesSaveError",
      });
      expect(mocks.getStoredValue("t3code.preferences.fallback")).toBe(fallback);
      expect(mocks.configure.mock.calls.map(([config]) => config.dispatchingEnabled)).toEqual([
        false,
      ]);
      expect(mocks.dispatchEvents).not.toHaveBeenCalled();
    } finally {
      mocks.getItemAsync.mockReset();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
    await expect(loadPreferences()).resolves.toEqual(latest);
    expect(JSON.parse(mocks.getPreferencesJson() ?? "")).toEqual(latest);
    expect(mocks.getStoredValue("t3code.preferences.fallback")).toBeNull();
  });

  it("does not restore an older fallback opt-in while SQLite is unavailable", async () => {
    mocks.setDatabaseFailures(false, true);
    await savePreferencesPatch({ crashReportsEnabled: true, baseFontSize: 17 });
    mocks.setDatabaseFailures(false, false);
    mocks.deleteItemAsync.mockRejectedValue(new Error("cannot remove fallback"));
    try {
      await savePreferencesPatch({ crashReportsEnabled: false, baseFontSize: 21 });
      mocks.setDatabaseFailures(true, true);
      await expect(savePreferencesPatch({ baseFontSize: 20 })).rejects.toThrow();
      await expect(loadPreferences()).rejects.toMatchObject({ _tag: "MobilePreferencesLoadError" });
    } finally {
      mocks.deleteItemAsync.mockReset();
    }
    mocks.setDatabaseFailures(false, false);
    await expect(loadPreferences()).resolves.toEqual({
      baseFontSize: 21,
      crashReportsEnabled: false,
    });
  });

  it.each(["sqlite", "fallback"])(
    "preserves both payloads when %s cannot be decoded",
    async (store) => {
      const payload = JSON.stringify({ baseFontSize: 18 });
      const sqlite = store === "sqlite" ? "{" : payload;
      const fallback = store === "fallback" ? "{}" : JSON.stringify({ payload, updatedAt: 20 });
      mocks.setPreferencesJson(sqlite, 10);
      await mocks.setItemAsync("t3code.preferences.fallback", fallback);

      await expect(loadPreferences()).rejects.toMatchObject({ _tag: "MobilePreferencesLoadError" });
      await expect(savePreferencesPatch({ language: "ja" })).rejects.toMatchObject({
        _tag: "MobilePreferencesSaveError",
      });
      expect(mocks.getPreferencesJson()).toBe(sqlite);
      expect(mocks.getStoredValue("t3code.preferences.fallback")).toBe(fallback);
    },
  );

  it("reconciles fallback preferences after SQLite recovers", async () => {
    mocks.setPreferencesJson(JSON.stringify({ baseFontSize: 15 }), 10);
    await mocks.setItemAsync(
      "t3code.preferences.fallback",
      JSON.stringify({
        payload: JSON.stringify({ baseFontSize: 19 }),
        updatedAt: 20,
      }),
    );

    await expect(loadPreferences()).resolves.toEqual({ baseFontSize: 19 });
    expect(JSON.parse(mocks.getPreferencesJson() ?? "")).toEqual({ baseFontSize: 19 });
    expect(mocks.getStoredValue("t3code.preferences.fallback")).toBeNull();
  });

  it("ignores a stale fallback when its previous deletion failed", async () => {
    mocks.setPreferencesJson(JSON.stringify({ baseFontSize: 21 }), 30);
    await mocks.setItemAsync(
      "t3code.preferences.fallback",
      JSON.stringify({
        payload: JSON.stringify({ baseFontSize: 19 }),
        updatedAt: 20,
      }),
    );

    await expect(loadPreferences()).resolves.toEqual({ baseFontSize: 21 });
    expect(JSON.parse(mocks.getPreferencesJson() ?? "")).toEqual({ baseFontSize: 21 });
    expect(mocks.getStoredValue("t3code.preferences.fallback")).toBeNull();
  });

  it("keeps SQLite authoritative when stale legacy preferences remain", async () => {
    mocks.setPreferencesJson(JSON.stringify({ baseFontSize: 21 }), 30);
    await mocks.setItemAsync("t3code.preferences", JSON.stringify({ baseFontSize: 19 }));

    await expect(loadPreferences()).resolves.toEqual({ baseFontSize: 21 });
    expect(JSON.parse(mocks.getPreferencesJson() ?? "")).toEqual({ baseFontSize: 21 });
  });
});
