import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import * as Duration from "effect/Duration";
import { describe, expect, it } from "vite-plus/test";
import {
  hasChangedBackgroundActivitySettings,
  backgroundActivitySharedPolicySettings,
  getChangedBrowserSettingLabels,
  autoSettleDaysField,
  type AutoSettleDaysField,
  commitAutoSettleDaysField,
  editAutoSettleDaysField,
  syncAutoSettleDaysField,
  type TelemetryTarget,
  telemetryOverrideNotes,
  telemetryRecipientNotes,
} from "./SettingsPanels.logic";

const target = (
  savedEnabled: boolean,
  telemetry: NonNullable<TelemetryTarget["config"]>["telemetry"],
  label = "Laptop",
): TelemetryTarget => ({
  environmentId: label,
  label,
  savedEnabled,
  config: {
    ...(telemetry === undefined ? {} : { telemetry }),
    managedPolicy: {
      organization: "Example Corp",
      lockedSettings: [],
      limits: { telemetry: false },
    },
  },
});

describe("telemetryRecipientNotes", () => {
  const recipientDetails = { operator: "Example Corp", retention: "30 days", transfers: "None" };
  it.each([
    {
      name: "known host with administrator disclosures",
      targets: [
        target(false, { source: "settings", recipientHost: "eu.i.posthog.com", recipientDetails }),
      ],
      notes: [
        {
          text: "Usage data destination: eu.i.posthog.com. Operator: Example Corp. Retention: 30 days. Third-party transfers: None.",
          blocked: false,
        },
      ],
    },
    {
      name: "no host configured",
      targets: [target(false, { source: "unconfigured", recipientHost: null })],
      notes: [
        { text: "Usage data can't be turned on until T3CODE_POSTHOG_HOST is set.", blocked: true },
      ],
    },
    {
      name: "server too old to report the recipient",
      targets: [target(false, { source: "settings" })],
      notes: [
        {
          text: "This server doesn't report where usage data goes. Update it to turn it on.",
          blocked: true,
        },
      ],
    },
    {
      name: "server too old to report telemetry at all",
      targets: [target(false, undefined)],
      notes: [
        {
          text: "This server doesn't report where usage data goes. Update it to turn it on.",
          blocked: true,
        },
      ],
    },
    {
      name: "one host-only server blocks group opt-in",
      targets: [
        target(false, { source: "settings", recipientHost: "eu.i.posthog.com", recipientDetails }),
        target(false, { source: "settings", recipientHost: "stats.example.org" }, "VPS"),
      ],
      notes: [
        {
          text: "Laptop: Usage data destination: eu.i.posthog.com. Operator: Example Corp. Retention: 30 days. Third-party transfers: None.",
          blocked: false,
        },
        {
          text: "VPS: Usage data destination: stats.example.org. To enable sharing here, ask the administrator to specify the operator, retention policy and third-party transfers.",
          blocked: true,
        },
      ],
    },
  ])("$name", ({ targets, notes }) => {
    expect(
      telemetryRecipientNotes(targets).map(({ text, blocked }) => ({ text, blocked })),
    ).toEqual(notes);
  });
});

describe("telemetryOverrideNotes", () => {
  it.each([
    { name: "no override", targets: [target(true, { source: "settings" })], notes: [] },
    { name: "older server", targets: [target(true, undefined)], notes: [] },
    {
      name: "forced on",
      targets: [target(false, { source: "environment", enabled: true })],
      notes: [
        "T3CODE_TELEMETRY_ENABLED where the server starts turns usage data on. Change it there and restart the server.",
      ],
    },
    {
      name: "forced off",
      targets: [target(true, { source: "environment", enabled: false })],
      notes: [
        "T3CODE_TELEMETRY_ENABLED where the server starts turns usage data off. Change it there and restart the server.",
      ],
    },
    {
      name: "forced off matching the saved preference",
      targets: [target(false, { source: "environment", enabled: false })],
      notes: [],
    },
    {
      name: "policy",
      targets: [target(true, { source: "policy" })],
      notes: [
        "Example Corp turned off usage telemetry. Contact your organization administrator to change this policy.",
      ],
    },
    {
      name: "unconfigured",
      targets: [target(true, { source: "unconfigured" })],
      notes: [
        "Usage data stays off until T3CODE_POSTHOG_KEY and T3CODE_POSTHOG_HOST are set where the server starts.",
      ],
    },
    {
      name: "waiting for the desktop shell",
      targets: [target(true, { source: "pending" })],
      notes: ["Usage data stays off until the desktop app reads your shell environment."],
    },
    {
      name: "one of several environments",
      targets: [target(true, { source: "settings" }), target(true, { source: "policy" }, "VPS")],
      notes: [
        "VPS: Example Corp turned off usage telemetry. Contact your organization administrator to change this policy.",
      ],
    },
  ])("$name", ({ targets, notes }) => {
    expect(telemetryOverrideNotes(targets).map((note) => note.text)).toEqual(notes);
  });
});

describe("background activity settings restore", () => {
  it("detects legacy interval values even when the structured setting is at its default", () => {
    expect(
      hasChangedBackgroundActivitySettings({
        backgroundActivity: DEFAULT_UNIFIED_SETTINGS.backgroundActivity,
        backgroundActivityProfile: DEFAULT_UNIFIED_SETTINGS.backgroundActivityProfile,
        automaticGitFetchInterval: Duration.seconds(45),
        providerHealthRefreshInterval: DEFAULT_UNIFIED_SETTINGS.providerHealthRefreshInterval,
      }),
    ).toBe(true);
    expect(
      hasChangedBackgroundActivitySettings({
        backgroundActivity: DEFAULT_UNIFIED_SETTINGS.backgroundActivity,
        backgroundActivityProfile: DEFAULT_UNIFIED_SETTINGS.backgroundActivityProfile,
        automaticGitFetchInterval: DEFAULT_UNIFIED_SETTINGS.automaticGitFetchInterval,
        providerHealthRefreshInterval: Duration.minutes(7),
      }),
    ).toBe(true);
    expect(hasChangedBackgroundActivitySettings(DEFAULT_UNIFIED_SETTINGS)).toBe(false);
  });

  it("preserves advanced overrides when the shared policy changes", () => {
    const automaticGitFetchInterval = Duration.seconds(42);
    expect(
      backgroundActivitySharedPolicySettings(
        {
          ...DEFAULT_UNIFIED_SETTINGS,
          backgroundActivity: {
            schemaVersion: 1,
            profile: "custom",
            baseProfile: "balanced",
            overrides: {
              automaticGitFetchInterval,
              pauseWhenOnBattery: true,
            },
          },
        },
        "performance",
      ),
    ).toEqual({
      schemaVersion: 1,
      profile: "custom",
      baseProfile: "performance",
      overrides: {
        automaticGitFetchInterval,
        pauseWhenOnBattery: true,
      },
    });
  });

  it("materializes legacy advanced overrides before changing the shared policy", () => {
    const automaticGitFetchInterval = Duration.seconds(42);
    expect(
      backgroundActivitySharedPolicySettings(
        {
          ...DEFAULT_UNIFIED_SETTINGS,
          automaticGitFetchInterval,
        },
        "battery-saver",
      ),
    ).toEqual({
      schemaVersion: 1,
      profile: "custom",
      baseProfile: "battery-saver",
      overrides: {
        automaticGitFetchInterval,
      },
    });
  });
});

describe("getChangedBrowserSettingLabels", () => {
  it("counts a retained custom search URL so restore clears it", () => {
    expect(
      getChangedBrowserSettingLabels({
        ...DEFAULT_UNIFIED_SETTINGS,
        browserCustomSearchUrl: "https://search.example/?q=%s",
      }),
    ).toEqual(["Search engine"]);
  });
});

describe("auto-settle days field", () => {
  const type = (field: AutoSettleDaysField, ...drafts: string[]) =>
    drafts.reduce(editAutoSettleDaysField, field);

  it("saves only the finished edit, never a value typed on the way", () => {
    const typed = type(autoSettleDaysField(14), "1", "", "3", "30");
    expect(typed.pending).toBeNull();

    const committed = commitAutoSettleDaysField(typed);
    expect(committed.submit).toBe(30);
    expect(commitAutoSettleDaysField(committed.field).submit).toBeNull();

    const confirmed = syncAutoSettleDaysField(committed.field, 30);
    expect(confirmed).toMatchObject({ saved: 30, draft: "30", pending: null });
  });

  it.each(["0", "91"])("restores the saved value for %j", (draft) => {
    const committed = commitAutoSettleDaysField(type(autoSettleDaysField(14), draft));
    expect(committed.submit).toBeNull();
    expect(committed.field.draft).toBe("14");
  });
});
