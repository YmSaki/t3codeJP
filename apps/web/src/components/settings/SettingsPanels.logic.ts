import type { ServerConfig } from "@t3tools/contracts/server";
import { isTelemetrySending } from "@t3tools/contracts/server";
import { telemetryRecipientHost } from "@t3tools/contracts/server";

import { managedTelemetryOffMessage } from "../../state/managedPolicy";
import type { PreviewViewportSetting } from "@t3tools/contracts/preview";
import {
  type BackgroundActivityProfile,
  type BackgroundActivitySettings,
  type ServerSettings,
  type SidebarProjectGroupingMode,
  type UnifiedSettings,
  DEFAULT_UNIFIED_SETTINGS,
  MAX_SIDEBAR_AUTO_SETTLE_AFTER_DAYS,
  MIN_SIDEBAR_AUTO_SETTLE_AFTER_DAYS,
} from "@t3tools/contracts/settings";
import {
  normalizeBackgroundActivitySettings,
  normalizeServerBackgroundActivitySettings,
  resolveServerBackgroundActivitySettings,
} from "@t3tools/shared/backgroundActivitySettings";
import * as Duration from "effect/Duration";
import * as Equal from "effect/Equal";
import { mSource, msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";

export function isProjectGroupingEnabled(mode: SidebarProjectGroupingMode): boolean {
  return mode !== "separate";
}

export function projectGroupingModeFromToggle(
  enabled: boolean,
  lastEnabledMode: SidebarProjectGroupingMode = "repository",
): SidebarProjectGroupingMode {
  if (!enabled) return "separate";
  return lastEnabledMode === "repository_path" ? "repository_path" : "repository";
}

export function hasChangedBackgroundActivitySettings(
  settings: Pick<
    UnifiedSettings,
    | "backgroundActivity"
    | "backgroundActivityProfile"
    | "automaticGitFetchInterval"
    | "providerHealthRefreshInterval"
  >,
): boolean {
  return (
    !Equal.equals(settings.backgroundActivity, DEFAULT_UNIFIED_SETTINGS.backgroundActivity) ||
    settings.backgroundActivityProfile !== DEFAULT_UNIFIED_SETTINGS.backgroundActivityProfile ||
    !Equal.equals(
      settings.automaticGitFetchInterval,
      DEFAULT_UNIFIED_SETTINGS.automaticGitFetchInterval,
    ) ||
    !Equal.equals(
      settings.providerHealthRefreshInterval,
      DEFAULT_UNIFIED_SETTINGS.providerHealthRefreshInterval,
    )
  );
}

type TypographySettings = Pick<
  UnifiedSettings,
  | "fontFamilySans"
  | "fontFamilyComposer"
  | "fontFamilyCode"
  | "fontFamilyTerminal"
  | "fontSizeInterface"
  | "fontSizePrompt"
  | "fontSizeCode"
  | "fontSizeTerminal"
  | "fontSmoothing"
>;

export function getChangedTypographySettingLabels(
  settings: TypographySettings,
  resolve: MessageResolver = mSource,
): string[] {
  return [
    ...(settings.fontFamilySans !== DEFAULT_UNIFIED_SETTINGS.fontFamilySans ||
    settings.fontSizeInterface !== DEFAULT_UNIFIED_SETTINGS.fontSizeInterface
      ? [resolve(msg("Interface font"))]
      : []),
    ...(settings.fontFamilyComposer !== DEFAULT_UNIFIED_SETTINGS.fontFamilyComposer ||
    settings.fontSizePrompt !== DEFAULT_UNIFIED_SETTINGS.fontSizePrompt
      ? [resolve(msg("Prompt font"))]
      : []),
    ...(settings.fontFamilyCode !== DEFAULT_UNIFIED_SETTINGS.fontFamilyCode ||
    settings.fontSizeCode !== DEFAULT_UNIFIED_SETTINGS.fontSizeCode
      ? [resolve(msg("Code font"))]
      : []),
    ...(settings.fontFamilyTerminal !== DEFAULT_UNIFIED_SETTINGS.fontFamilyTerminal ||
    settings.fontSizeTerminal !== DEFAULT_UNIFIED_SETTINGS.fontSizeTerminal
      ? [resolve(msg("Terminal font"))]
      : []),
    ...(settings.fontSmoothing !== DEFAULT_UNIFIED_SETTINGS.fontSmoothing
      ? [resolve(msg("Font smoothing"))]
      : []),
  ];
}

export interface TelemetryTarget {
  readonly environmentId: string;
  readonly label: string;
  readonly savedEnabled: boolean;
  readonly config: Pick<ServerConfig, "telemetry" | "managedPolicy"> | undefined;
}

/** What decides a server's sending instead of the saved preference, if anything does. */
export function telemetryStatusReason(
  config: TelemetryTarget["config"],
  resolve: MessageResolver = mSource,
): string | undefined {
  const status = config?.telemetry;
  if (status === undefined) return undefined;
  switch (status.source) {
    case "settings":
      return undefined;
    case "environment":
      return status.enabled
        ? resolve(
            msg(
              "T3CODE_TELEMETRY_ENABLED where the server starts turns usage data on. Change it there and restart the server.",
            ),
          )
        : resolve(
            msg(
              "T3CODE_TELEMETRY_ENABLED where the server starts turns usage data off. Change it there and restart the server.",
            ),
          );
    case "policy":
      return managedTelemetryOffMessage(config?.managedPolicy, resolve);
    case "unconfigured":
      return resolve(
        msg(
          "Usage data stays off until T3CODE_POSTHOG_KEY and T3CODE_POSTHOG_HOST are set where the server starts.",
        ),
      );
    case "pending":
      return resolve(
        msg("Usage data stays off until the desktop app reads your shell environment."),
      );
  }
}

/** Why sending differs from the saved preference, for each target where it does. */
export function telemetryOverrideNotes(
  targets: ReadonlyArray<TelemetryTarget>,
  resolve: MessageResolver = mSource,
): Array<{ readonly environmentId: string; readonly text: string }> {
  return targets.flatMap(({ environmentId, label, savedEnabled, config }) => {
    const status = config?.telemetry;
    if (status === undefined || isTelemetrySending(status, savedEnabled) === savedEnabled) {
      return [];
    }
    const reason = telemetryStatusReason(config, resolve);
    if (reason === undefined) return [];
    return [
      {
        environmentId,
        text: targets.length > 1 ? resolve(msg`${{ environment: label }}: ${{ reason }}`) : reason,
      },
    ];
  });
}

/**
 * Where each target sends usage data. Every target needs a complete disclosure
 * before opt-in, since the switch writes every target at once.
 */
export function telemetryRecipientNotes(
  targets: ReadonlyArray<TelemetryTarget>,
  resolve: MessageResolver = mSource,
): Array<{ readonly environmentId: string; readonly text: string; readonly blocked: boolean }> {
  return targets.map(({ environmentId, label, config }) => {
    const host = telemetryRecipientHost(config?.telemetry);
    const details = config?.telemetry?.recipientDetails;
    let text: string;
    if (!host) {
      text =
        config?.telemetry?.recipientHost === null
          ? resolve(msg("Usage data can't be turned on until T3CODE_POSTHOG_HOST is set."))
          : resolve(
              msg("This server doesn't report where usage data goes. Update it to turn it on."),
            );
    } else if (!details) {
      text = resolve(
        msg`Usage data destination: ${{ host }}. To enable sharing here, ask the administrator to specify the operator, retention policy and third-party transfers.`,
      );
    } else {
      text = resolve(
        msg`Usage data destination: ${{ host }}. Operator: ${{ operator: details.operator }}. Retention: ${{ retention: details.retention }}. Third-party transfers: ${{ transfers: details.transfers }}.`,
      );
    }
    return {
      environmentId,
      text:
        targets.length > 1 ? resolve(msg`${{ environment: label }}: ${{ reason: text }}`) : text,
      blocked: !host || !details,
    };
  });
}

export type BrowserDefaultSettings = Pick<
  UnifiedSettings,
  | "browserDefaultViewport"
  | "browserDefaultZoomFactor"
  | "browserDefaultAppearance"
  | "browserRecordingFrameRate"
  | "browserRecordingShowKeyPresses"
  | "browserRecordingShowMousePresses"
  | "browserLinkTarget"
  | "browserSearchEngine"
  | "browserCustomSearchUrl"
  | "browserAutoShowFloatingPreview"
  | "pullRequestLinksOpenInApp"
>;

function isSamePreviewViewport(
  left: PreviewViewportSetting,
  right: PreviewViewportSetting,
): boolean {
  if (left._tag !== right._tag) return false;
  if (left._tag === "fill" || right._tag === "fill") return true;
  if (left.width !== right.width || left.height !== right.height) return false;
  return left._tag === "preset" && right._tag === "preset"
    ? left.presetId === right.presetId
    : true;
}

export function getChangedBrowserSettingLabels(
  settings: BrowserDefaultSettings,
  resolve: MessageResolver = mSource,
): string[] {
  return [
    ...(isSamePreviewViewport(
      settings.browserDefaultViewport,
      DEFAULT_UNIFIED_SETTINGS.browserDefaultViewport,
    )
      ? []
      : [resolve(msg("Browser viewport"))]),
    ...(settings.browserDefaultZoomFactor !== DEFAULT_UNIFIED_SETTINGS.browserDefaultZoomFactor
      ? [resolve(msg("Browser zoom"))]
      : []),
    ...(settings.browserDefaultAppearance !== DEFAULT_UNIFIED_SETTINGS.browserDefaultAppearance
      ? [resolve(msg("Browser appearance"))]
      : []),
    ...(settings.browserRecordingFrameRate !== DEFAULT_UNIFIED_SETTINGS.browserRecordingFrameRate
      ? [resolve(msg("Recording frame rate"))]
      : []),
    ...(settings.browserRecordingShowKeyPresses ? [resolve(msg("Recording key presses"))] : []),
    ...(settings.browserRecordingShowMousePresses ? [resolve(msg("Recording mouse presses"))] : []),
    ...(settings.browserLinkTarget !== DEFAULT_UNIFIED_SETTINGS.browserLinkTarget
      ? [resolve(msg("Open links in"))]
      : []),
    ...(settings.browserSearchEngine !== DEFAULT_UNIFIED_SETTINGS.browserSearchEngine ||
    settings.browserCustomSearchUrl !== DEFAULT_UNIFIED_SETTINGS.browserCustomSearchUrl
      ? [resolve(msg("Search engine"))]
      : []),
    ...(settings.browserAutoShowFloatingPreview !==
    DEFAULT_UNIFIED_SETTINGS.browserAutoShowFloatingPreview
      ? [resolve(msg("Floating preview"))]
      : []),
    ...(settings.pullRequestLinksOpenInApp !== DEFAULT_UNIFIED_SETTINGS.pullRequestLinksOpenInApp
      ? [resolve(msg("Open pull requests in T3 Code"))]
      : []),
  ];
}

export function resolveBackgroundActivityProfileOption(
  settings: ServerSettings,
): BackgroundActivityProfile | "advanced" {
  const resolved = resolveServerBackgroundActivitySettings(settings);
  const normalized = normalizeBackgroundActivitySettings({
    schemaVersion: 1,
    profile: "custom",
    baseProfile: resolved.profile,
    overrides: {
      automaticGitFetchInterval: resolved.automaticGitFetchInterval,
      providerHealthRefreshInterval: resolved.providerHealthRefreshInterval,
      hostPowerMonitorActiveInterval: resolved.hostPowerMonitorActiveInterval,
      hostPowerMonitorIdleInterval: resolved.hostPowerMonitorIdleInterval,
      pauseWhenHostLocked: resolved.pauseWhenHostLocked,
      pauseWhenHostLowPower: resolved.pauseWhenHostLowPower,
      pauseWhenClientLowPower: resolved.pauseWhenClientLowPower,
      pauseWhenOnBattery: resolved.pauseWhenOnBattery,
    },
  });
  return normalized.profile === "custom" ? "advanced" : normalized.profile;
}

export function backgroundActivitySharedPolicySettings(
  settings: ServerSettings,
  profile: BackgroundActivityProfile,
): BackgroundActivitySettings {
  const normalized = normalizeServerBackgroundActivitySettings(settings);
  return {
    schemaVersion: 1,
    profile: "custom",
    baseProfile: profile,
    overrides: normalized.profile === "custom" ? normalized.overrides : {},
  };
}

export const PROVIDER_HEALTH_INTERVAL_STEP_SECONDS = 30;

export function durationToSeconds(duration: Duration.Duration): number {
  return Math.round(Duration.toMillis(duration) / 1_000);
}

export function normalizeIntervalSeconds(value: number | null, minimum = 0): number {
  if (value === null || !Number.isFinite(value)) {
    return minimum;
  }
  return Math.max(minimum, Math.round(value));
}

/**
 * Saving a shorter age settles threads at once, so typing stays in `draft` until the edit is
 * finished. `pending` is the submission in flight; `saved` is the only value a draft falls back to.
 */
export interface AutoSettleDaysField {
  readonly saved: number;
  readonly draft: string;
  readonly dirty: boolean;
  readonly pending: number | null;
  readonly revision: number;
}

export function autoSettleDaysField(saved: number): AutoSettleDaysField {
  return { saved, draft: String(saved), dirty: false, pending: null, revision: 0 };
}

export function syncAutoSettleDaysField(
  field: AutoSettleDaysField,
  saved: number,
): AutoSettleDaysField {
  // An earlier save can be confirmed while a later one is still in flight.
  const pending = field.pending === saved ? null : field.pending;
  if (field.saved === saved && pending === field.pending) return field;
  return {
    ...field,
    saved,
    pending,
    draft: field.dirty ? field.draft : String(pending ?? saved),
  };
}

export function editAutoSettleDaysField(
  field: AutoSettleDaysField,
  draft: string,
): AutoSettleDaysField {
  return { ...field, draft, dirty: true };
}

export function cancelAutoSettleDaysField(field: AutoSettleDaysField): AutoSettleDaysField {
  return { ...field, draft: String(field.pending ?? field.saved), dirty: false };
}

export function commitAutoSettleDaysField(field: AutoSettleDaysField): {
  readonly field: AutoSettleDaysField;
  readonly submit: number | null;
} {
  const current = field.pending ?? field.saved;
  const days = field.draft.trim() === "" ? Number.NaN : Number(field.draft);
  if (
    !Number.isInteger(days) ||
    days < MIN_SIDEBAR_AUTO_SETTLE_AFTER_DAYS ||
    days > MAX_SIDEBAR_AUTO_SETTLE_AFTER_DAYS
  ) {
    return { field: { ...field, draft: String(current), dirty: false }, submit: null };
  }
  const settled = { ...field, draft: String(days), dirty: false };
  // An edit ending on the saved value is sent again: a save can land on the shown environment
  // and fail on another, and retyping the number is how it is retried.
  if (!field.dirty || days === field.pending) return { field: settled, submit: null };
  return { field: { ...settled, pending: days, revision: field.revision + 1 }, submit: days };
}

export function failAutoSettleDaysField(
  field: AutoSettleDaysField,
  revision: number,
): AutoSettleDaysField {
  if (field.revision !== revision) return field;
  return { ...field, pending: null, draft: field.dirty ? field.draft : String(field.saved) };
}
