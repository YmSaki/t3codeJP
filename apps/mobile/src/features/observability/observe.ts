import Constants from "expo-constants";
import { Observe } from "expo-observe";

// Importing expo-observe installs its global JS error handler; reports leave only through the relay.
const relayUrl: unknown = Constants.expoConfig?.extra?.relay?.url;
const appVariant: unknown = Constants.expoConfig?.extra?.appVariant;

export const crashReportingAvailable = typeof relayUrl === "string" && relayUrl.trim() !== "";

interface PromiseRejectionTracker {
  readonly enablePromiseRejectionTracker?: (options: {
    readonly allRejections: boolean;
    readonly onUnhandled: (id: number, rejection: unknown) => void;
  }) => void;
}

// React Native tracks unhandled rejections only in development, for LogBox; Observe has no hook.
if (!__DEV__) {
  const hermes: PromiseRejectionTracker | undefined = Reflect.get(globalThis, "HermesInternal");
  hermes?.enablePromiseRejectionTracker?.({
    allRejections: true,
    onUnhandled: (_id, rejection) => Observe.reportError(rejection),
  });
}

// A separate preferences read can fail after startup has already enabled reporting.
let reportingEnabled = false;
const listeners = new Set<() => void>();

export const getCrashReportsEnabled = () => reportingEnabled;

export function subscribeCrashReports(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

let latestConfiguration = 0;

function configureDispatching(enabled: boolean, restoreConsent = false) {
  const dispatchingEnabled = crashReportingAvailable && enabled;
  Observe.configure({
    ...(restoreConsent ? { restoreConsent: true } : {}),
    dispatchingEnabled,
    ...(typeof appVariant === "string" ? { environment: appVariant } : {}),
  });
  if (reportingEnabled !== dispatchingEnabled) {
    reportingEnabled = dispatchingEnabled;
    for (const listener of listeners) listener();
  }
}

// The native per-launch gate discards the backlog before dispatch can open, independently of retries.
export async function setCrashReportsEnabled(enabled: boolean) {
  ++latestConfiguration;
  configureDispatching(enabled);
  if (crashReportingAvailable && enabled) await Observe.dispatchEvents();
}

// Keep the JS handoff closed while settings load; the native gate also starts closed.
configureDispatching(false);

// Imported lazily so the persistence graph never runs ahead of the imports `index.ts` orders first.
export const savedCrashReportSettingApplied: Promise<void> = crashReportingAvailable
  ? import("../../persistence/imperative")
      .then(({ loadPreferences }) => loadPreferences())
      .then(
        async (preferences) => {
          if (latestConfiguration !== 0 || preferences.crashReportsEnabled !== true) return;
          configureDispatching(true, true);
          await Observe.dispatchEvents();
        },
        (error: unknown) =>
          console.warn("[observe] could not read the crash report setting", error),
      )
      .catch((error: unknown) => {
        console.warn("[observe] could not apply the crash report setting", error);
      })
  : Promise.resolve();
