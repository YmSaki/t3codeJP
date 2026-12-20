import { describe, expect, it, vi } from "vite-plus/test";

import type { Preferences } from "../../persistence/imperative";

const mocks = vi.hoisted(() => ({
  extra: {} as Record<string, unknown>,
  configure: vi.fn<(config: { readonly dispatchingEnabled?: boolean }) => void>(),
  dispatchEvents: vi.fn(async () => {}),
  loadPreferences: vi.fn<() => Promise<Preferences>>(),
}));

vi.mock("expo-constants", () => ({
  default: {
    get expoConfig() {
      return { extra: mocks.extra };
    },
  },
}));
vi.mock("expo-observe", () => ({
  Observe: {
    configure: mocks.configure,
    dispatchEvents: mocks.dispatchEvents,
    reportError: vi.fn(),
  },
}));
vi.mock("../../persistence/imperative", () => ({ loadPreferences: mocks.loadPreferences }));

function deferredPreferences() {
  let resolve!: (preferences: Preferences) => void;
  const promise = new Promise<Preferences>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function launch(options: {
  readonly relayUrl?: string;
  readonly saved: Promise<Preferences>;
}) {
  vi.resetModules();
  vi.stubGlobal("__DEV__", true);
  mocks.configure.mockClear();
  mocks.dispatchEvents.mockClear();
  mocks.loadPreferences.mockReset().mockReturnValue(options.saved);
  mocks.extra = options.relayUrl ? { relay: { url: options.relayUrl } } : {};
  return import("./observe");
}

const dispatchingStates = () =>
  mocks.configure.mock.calls.map(([config]) => config.dispatchingEnabled);

describe("crash report dispatching", () => {
  it.each<[string, Preferences]>([
    ["no saved choice", {}],
    ["a saved opt-out", { crashReportsEnabled: false }],
  ])("stays off from launch through loading with %s", async (_name, preferences) => {
    const saved = deferredPreferences();
    const observe = await launch({ relayUrl: "https://relay.test", saved: saved.promise });

    expect(dispatchingStates()).toEqual([false]);

    saved.resolve(preferences);
    await observe.savedCrashReportSettingApplied;

    expect(dispatchingStates()).not.toContain(true);
    expect(mocks.dispatchEvents).not.toHaveBeenCalled();
  });

  it("hands saved opt-in to the native discard barrier before dispatch", async () => {
    const observe = await launch({
      relayUrl: "https://relay.test",
      saved: Promise.resolve({ crashReportsEnabled: true }),
    });
    await observe.savedCrashReportSettingApplied;

    expect(dispatchingStates()).toEqual([false, true]);
    expect(mocks.configure.mock.calls.at(-1)?.[0]).toMatchObject({ restoreConsent: true });
    const enabledAt = mocks.configure.mock.invocationCallOrder[1]!;
    expect(mocks.dispatchEvents.mock.invocationCallOrder[0]).toBeGreaterThan(enabledAt);
  });

  it("keeps an opt-out made while the saved opt-in loads", async () => {
    const saved = deferredPreferences();
    const observe = await launch({ relayUrl: "https://relay.test", saved: saved.promise });

    await observe.setCrashReportsEnabled(false);
    saved.resolve({ crashReportsEnabled: true });
    await observe.savedCrashReportSettingApplied;

    expect(dispatchingStates()).not.toContain(true);
    expect(mocks.dispatchEvents).not.toHaveBeenCalled();
  });

  it("hands a new opt-in to the native discard barrier before dispatch", async () => {
    const observe = await launch({ relayUrl: "https://relay.test", saved: Promise.resolve({}) });
    await observe.savedCrashReportSettingApplied;

    const changes: boolean[] = [];
    const unsubscribe = observe.subscribeCrashReports(() =>
      changes.push(observe.getCrashReportsEnabled()),
    );
    await observe.setCrashReportsEnabled(true);

    expect(dispatchingStates().at(-1)).toBe(true);
    expect(mocks.configure.mock.calls.at(-1)?.[0]).not.toHaveProperty("restoreConsent");
    const enabledAt = mocks.configure.mock.invocationCallOrder.at(-1)!;
    await observe.setCrashReportsEnabled(false);
    unsubscribe();
    expect(changes).toEqual([true, false]);
    expect(mocks.dispatchEvents.mock.invocationCallOrder[0]).toBeGreaterThan(enabledAt);
  });

  it("never sends from a build without a relay", async () => {
    const observe = await launch({ saved: Promise.resolve({ crashReportsEnabled: true }) });
    await observe.savedCrashReportSettingApplied;
    await observe.setCrashReportsEnabled(true);

    expect(mocks.loadPreferences).not.toHaveBeenCalled();
    expect(dispatchingStates()).not.toContain(true);
    expect(mocks.dispatchEvents).not.toHaveBeenCalled();
  });
});
