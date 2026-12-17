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

// Nothing is sent until the user turns crash reports on.
export const crashReportsOptedIn = (preferences: { readonly crashReportsEnabled?: boolean }) =>
  preferences.crashReportsEnabled === true;

let latestConfiguration = 0;

function configureDispatching(enabled: boolean, restoreConsent = false) {
  Observe.configure({
    ...(restoreConsent ? { restoreConsent: true } : {}),
    dispatchingEnabled: crashReportingAvailable && enabled,
    ...(typeof appVariant === "string" ? { environment: appVariant } : {}),
  });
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
          if (latestConfiguration !== 0 || !crashReportsOptedIn(preferences)) return;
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
