import { requireOptionalNativeModule } from "expo";
import Constants from "expo-constants";

interface EmbeddedExpoConfig {
  readonly extra?: { readonly eas?: { readonly projectId?: unknown } };
}

function readEmbeddedProjectId(): unknown {
  // Observe reads the binary's Expo manifest, which Metro or an OTA update can override in expoConfig.
  const manifest = requireOptionalNativeModule<{ manifest?: string | EmbeddedExpoConfig }>(
    "ExponentConstants",
  )?.manifest;
  try {
    const config: EmbeddedExpoConfig | undefined =
      typeof manifest === "string" ? JSON.parse(manifest) : manifest;
    return config?.extra?.eas?.projectId;
  } catch {
    return undefined;
  }
}

const projectId = readEmbeddedProjectId();
// Load synchronously to install Observe's global error handler before the rest of the app.
const observe =
  typeof projectId === "string" && projectId.length > 0
    ? (require("expo-observe") as typeof import("expo-observe")).Observe
    : undefined;
const extra = Constants.expoConfig?.extra;
const relayUrl: unknown = extra?.relay?.url;
const appVariant: unknown = extra?.appVariant;

export const crashReportingAvailable =
  observe !== undefined && typeof relayUrl === "string" && relayUrl.trim() !== "";

interface PromiseRejectionTracker {
  readonly enablePromiseRejectionTracker?: (options: {
    readonly allRejections: boolean;
    readonly onUnhandled: (id: number, rejection: unknown) => void;
  }) => void;
}

// React Native tracks unhandled rejections only in development, for LogBox; Observe has no hook.
if (observe && !__DEV__) {
  const hermes: PromiseRejectionTracker | undefined = Reflect.get(globalThis, "HermesInternal");
  hermes?.enablePromiseRejectionTracker?.({
    allRejections: true,
    onUnhandled: (_id, rejection) => observe.reportError(rejection),
  });
}

let latestConfiguration = 0;

export function reportCrash(error: unknown) {
  observe?.reportError(error);
}

// While sending is off, a dispatch pass drops what it finds, so one runs before turning it back on.
// Best effort: Observe skips the pass while it is backing off from a failed send.
export async function setCrashReportsEnabled(enabled: boolean) {
  if (!observe) return;
  const configuration = ++latestConfiguration;
  const dispatchingEnabled = crashReportingAvailable && enabled;
  if (dispatchingEnabled) {
    await observe.dispatchEvents();
    if (configuration !== latestConfiguration) return;
  }
  observe.configure({
    dispatchingEnabled,
    ...(typeof appVariant === "string" ? { environment: appVariant } : {}),
  });
}

if (crashReportingAvailable) {
  // Observe keeps its last configuration across launches; configuring it off while the setting
  // loads would drop the last session's native crash. Imported lazily so the persistence graph
  // never runs ahead of the imports `index.ts` orders first.
  const changedSinceLoad = () => latestConfiguration !== 0;
  void import("../../persistence/imperative")
    .then(({ loadPreferences }) => loadPreferences())
    .then(
      (preferences) =>
        changedSinceLoad()
          ? undefined
          : setCrashReportsEnabled(preferences.crashReportsEnabled !== false),
      // Observe keeps the last choice it was given, which stands in for the unreadable one.
      (error: unknown) => console.warn("[observe] could not read the crash report setting", error),
    )
    .catch((error: unknown) => {
      console.warn("[observe] could not apply the crash report setting", error);
    });
} else if (observe) {
  void setCrashReportsEnabled(false);
}
