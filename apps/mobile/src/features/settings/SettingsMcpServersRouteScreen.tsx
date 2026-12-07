import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthProvidersManageScope,
  type ManagedMcpImportResult,
  type ManagedMcpServer,
  type ServerProvider,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ErrorBanner } from "../../components/ui/ErrorBanner";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { useSettingsEnvironmentFilter, type SettingsTarget } from "./settings-environment-filter";

/** Providers whose own MCP servers T3 Code can take over without editing their config files. */
const IMPORTABLE_DRIVERS: ReadonlySet<string> = new Set(["claudeAgent", "codex"]);

export function SettingsMcpServersRouteScreen() {
  const gt = useGT();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { selectedTargets } = useSettingsEnvironmentFilter();
  const permitted = useEnvironmentsWithScope(selectedTargets, AuthProvidersManageScope);
  const providersByEnvironment = useAtomValue(environmentPresentations.providersByEnvironmentAtom);
  const insets = useSafeAreaInsets();
  return (
    <SettingsScreen title={gt("MCP servers")} menus={[environmentMenu]}>
      <ScreenScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {selectedTargets.length === 0 ? (
          <Text className="text-foreground-muted">
            <T>Select a connected environment.</T>
          </Text>
        ) : (
          selectedTargets.map((environment) => (
            <EnvironmentMcpServers
              key={environment.environmentId}
              environment={environment}
              canManage={permitted.has(environment.environmentId)}
              providers={providersByEnvironment.get(environment.environmentId) ?? []}
            />
          ))
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

function EnvironmentMcpServers(props: {
  readonly environment: SettingsTarget;
  readonly canManage: boolean;
  readonly providers: ReadonlyArray<ServerProvider>;
}) {
  const gt = useGT();
  const { environmentId } = props.environment;
  const servers = props.environment.serverConfig.settings.managedMcpServers;
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "save MCP servers",
  });
  const importMcpServers = useAtomCommand(serverEnvironment.importMcpServers, {
    reportFailure: false,
  });
  const [importing, setImporting] = useState(false);
  const [summary, setSummary] = useState<string | null>(null);
  const [skipped, setSkipped] = useState<ManagedMcpImportResult["skipped"]>([]);
  const [error, setError] = useState<string | null>(null);
  const providerName = (instanceId: string) => {
    const provider = props.providers.find((candidate) => candidate.instanceId === instanceId);
    return provider?.displayName ?? instanceId;
  };
  const setServers = (next: ReadonlyArray<ManagedMcpServer>) =>
    void updateSettings({ environmentId, input: { patch: { managedMcpServers: next } } });
  const runImport = async (provider: ServerProvider) => {
    const name = providerName(provider.instanceId);
    setImporting(true);
    setError(null);
    const result = await importMcpServers({
      environmentId,
      input: { providerInstanceId: provider.instanceId },
    });
    setImporting(false);
    if (result._tag === "Success") {
      setSkipped(result.value.skipped);
      setSummary(
        result.value.imported.length === 0
          ? gt("Nothing new to import from {provider}.", { provider: name })
          : gt(
              "Imported {count, plural, one {# server} other {# servers}} from {provider}. {provider} no longer starts them in T3 Code.",
              { count: result.value.imported.length, provider: name },
            ),
      );
    } else if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error && failure.message.trim() !== ""
          ? failure.message
          : gt("The servers could not be imported."),
      );
    }
  };
  const importable = props.providers.filter((provider) => IMPORTABLE_DRIVERS.has(provider.driver));

  return (
    <SettingsSection
      title={props.environment.label}
      footer={gt("Add, edit or remove servers in Settings on web or desktop.")}
    >
      {!props.canManage ? (
        <Text className="px-4 py-3 text-sm text-foreground-muted">
          {gt("This session can view the MCP servers on {environment} but can't change them.", {
            environment: props.environment.label,
          })}
        </Text>
      ) : null}
      {error ? <ErrorBanner message={error} /> : null}
      {summary !== null ? (
        <View className="gap-1 px-4 py-3">
          <Text className="text-sm text-foreground">{summary}</Text>
          {skipped.map((item) => (
            <Text key={item.name} className="text-sm text-foreground-muted">
              {gt("{name} stays with the provider: {reason}", {
                name: item.name,
                reason: item.reason,
              })}
            </Text>
          ))}
        </View>
      ) : null}
      {servers.length === 0 ? (
        <Text className="px-4 py-3 text-sm text-foreground-muted">
          <T>No MCP servers yet.</T>
        </Text>
      ) : (
        servers.map((server) => (
          <ListToggleRow
            key={server.id}
            icon="cable.connector"
            label={server.id}
            description={
              server.source === undefined
                ? undefined
                : gt("Replaces {name} from {provider}", {
                    provider: providerName(server.source.providerInstanceId),
                    name: server.source.name,
                  })
            }
            disabled={!props.canManage}
            value={server.enabled}
            onValueChange={(enabled) =>
              setServers(servers.map((s) => (s.id === server.id ? { ...s, enabled } : s)))
            }
          />
        ))
      )}
      {props.canManage
        ? importable.map((provider) => (
            <View key={provider.instanceId} className="px-4 py-2">
              <Button
                label={gt("Import from {provider}", {
                  provider: providerName(provider.instanceId),
                })}
                tone="secondary"
                disabled={importing}
                onPress={() => void runImport(provider)}
              />
            </View>
          ))
        : null}
    </SettingsSection>
  );
}
