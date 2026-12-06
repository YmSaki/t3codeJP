import * as NodeModule from "node:module";
import { expect, it, vi } from "vite-plus/test";

const { readNativeConstants } = vi.hoisted(() => ({ readNativeConstants: vi.fn() }));

vi.mock("expo", () => ({
  requireOptionalNativeModule: readNativeConstants,
}));

vi.mock("expo-constants", () => ({
  default: {
    expoConfig: {
      extra: {
        relay: { url: "https://relay.example.test" },
        eas: { projectId: "11223344-aabb-4cdd-8eff-123456789abc" },
      },
    },
  },
}));

vi.mock("expo-observe", () => {
  throw new Error("Project ID is required to send observability metrics.");
});

vi.mock("../../persistence/imperative", () => ({
  loadPreferences: async () => ({ crashReportsEnabled: false }),
}));

it("ignores Metro's project ID when the binary has none", async () => {
  vi.resetModules();
  readNativeConstants.mockReturnValue({ manifest: JSON.stringify({ extra: { eas: {} } }) });
  const observe = await import("./observe");

  expect(observe.crashReportingAvailable).toBe(false);
  observe.reportCrash(new Error("render failed"));
  await observe.setCrashReportsEnabled(true);
});

it.each(["android", "ios"])(
  "reports render errors with an embedded project ID on %s",
  async (os) => {
    vi.resetModules();
    const config = { extra: { eas: { projectId: "11223344-aabb-4cdd-8eff-123456789abc" } } };
    const manifest = os === "android" ? JSON.stringify(config) : config;
    readNativeConstants.mockReturnValue({ manifest });
    const reportError = vi.fn();
    const requireModule = NodeModule.Module.prototype.require;
    using _require = vi.spyOn(NodeModule.Module.prototype, "require").mockImplementation(function (
      this: NodeJS.Module,
      id,
    ) {
      return id === "expo-observe"
        ? { Observe: { reportError, configure: vi.fn() } }
        : requireModule.call(this, id);
    });
    vi.stubGlobal("__DEV__", true);
    try {
      const { crashReportingAvailable, reportCrash } = await import("./observe");
      const error = new Error("render failed");

      expect(crashReportingAvailable).toBe(true);
      reportCrash(error);
      expect(reportError).toHaveBeenCalledWith(error);
    } finally {
      vi.unstubAllGlobals();
    }
  },
);
