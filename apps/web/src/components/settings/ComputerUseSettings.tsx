import type { ComputerUseForegroundMode } from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react";

import { isElectron } from "../../env";
import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { isMacPlatform, isWindowsPlatform } from "../../lib/utils";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import {
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
  SettingsUnavailableGroup,
} from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const FOREGROUND_LABELS: Record<ComputerUseForegroundMode, string> = {
  never: msg("Background only"),
  "when-needed": msg("Front when needed"),
};

export function ComputerUseSettings() {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const settings = useClientSettings((current) => ({
    enabled: current.computerUseEnabled,
    foreground: current.computerUseForeground,
  }));
  const platform = typeof navigator === "undefined" ? "" : navigator.platform;
  const supported = isElectron && (isWindowsPlatform(platform) || isMacPlatform(platform));
  const unavailableMessage = supported
    ? undefined
    : gt("Computer Use runs in the Windows and macOS desktop apps.");

  return (
    <SettingsPageContainer>
      <SettingsSection id="computer-use" title={gt("Computer Use")}>
        <SettingsUnavailableGroup message={unavailableMessage}>
          <SettingsRow
            {...setting("computer-use-enabled")}
            description={gt(
              "Let agents running in this app read and operate other apps on this computer. Actions run in the background, so the app you are using keeps focus.",
            )}
            status={
              supported && settings.enabled && isMacPlatform(platform)
                ? gt(
                    "macOS asks you to allow Accessibility and Screen Recording for T3CodeJP the first time an agent needs them.",
                  )
                : undefined
            }
            control={
              <Switch
                checked={supported && settings.enabled}
                disabled={!supported}
                aria-label={gt("Enable Computer Use")}
                onCheckedChange={(checked) =>
                  void updateClientSettings({ computerUseEnabled: checked })
                }
              />
            }
          />
          {supported && settings.enabled ? (
            <SettingsRow
              {...setting("computer-use-foreground")}
              description={gt(
                "Some apps only take input in front. With Front when needed, T3CodeJP outlines the window and waits until you stop typing for 5 seconds before bringing it forward for one action. You can stop it at any time.",
              )}
              control={
                <Select
                  value={settings.foreground}
                  onValueChange={(value) => {
                    if (value === "never" || value === "when-needed") {
                      void updateClientSettings({ computerUseForeground: value });
                    }
                  }}
                >
                  <SelectTrigger
                    size="sm"
                    className="w-full sm:w-44"
                    aria-label={gt("When an action needs the front")}
                  >
                    <SelectValue>{m(FOREGROUND_LABELS[settings.foreground])}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup align="end" alignItemWithTrigger={false}>
                    <SelectItem hideIndicator value="never">
                      {m(FOREGROUND_LABELS.never)}
                    </SelectItem>
                    <SelectItem hideIndicator value="when-needed">
                      {m(FOREGROUND_LABELS["when-needed"])}
                    </SelectItem>
                  </SelectPopup>
                </Select>
              }
            />
          ) : null}
        </SettingsUnavailableGroup>
      </SettingsSection>
    </SettingsPageContainer>
  );
}
