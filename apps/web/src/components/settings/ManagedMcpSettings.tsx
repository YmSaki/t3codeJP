import { useAtomValue } from "@effect/atom-react";
import {
  squashAtomCommandFailure,
  isAtomCommandInterrupted,
} from "@t3tools/client-runtime/state/runtime";
import type {
  ManagedMcpImportResult,
  ManagedMcpServer,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { ChevronDownIcon, PlusIcon } from "lucide-react";
import { useState } from "react";
import { T, useGT, Var } from "gt-react";

import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import {
  brandProviderInstanceEntries,
  deriveProviderInstanceEntries,
} from "../../providerInstances";
import type { EnvironmentPresentation } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentSessionState } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Switch } from "../ui/switch";
import { ManagedMcpServerDialog } from "./ManagedMcpServerDialog";
import { describeManagedMcpTransport } from "./ManagedMcpServerDialog.logic";
import {
  classifyProviderEnvironmentAccess,
  resolveRemoteOperateAccess,
} from "./ProviderSettingsPanel.logic";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";

/** Providers whose own MCP servers T3 Code can take over without editing their config files. */
const IMPORTABLE_DRIVERS: ReadonlySet<string> = new Set(["claudeAgent", "codex"]);

export function ManagedMcpSettingsPanel() {
  const setting = useSearchableSetting();
  const { scope, environment } = useSettingsScope();
  return (
    <SettingsPageContainer>
      {environment?.connection.phase === "connected" ? (
        <EnvironmentManagedMcpServers
          key={environment.environmentId}
          environment={environment}
          projectScoped={scope.kind === "project" || scope.kind === "checkout"}
        />
      ) : (
        <SettingsSection {...setting("mcp-servers")}>
          <p className="px-4 py-3 text-sm text-muted-foreground">
            <T>Connect an environment to manage the MCP servers its providers share.</T>
          </p>
        </SettingsSection>
      )}
    </SettingsPageContainer>
  );
}

function EnvironmentManagedMcpServers({
  environment,
  projectScoped,
}: {
  readonly environment: EnvironmentPresentation;
  readonly projectScoped: boolean;
}) {
  const setting = useSearchableSetting();
  const gt = useGT();
  const environmentId = environment.environmentId;
  const sessionState = useEnvironmentSessionState(environmentId);
  // The server requires the same grant for these as for provider settings.
  const access = classifyProviderEnvironmentAccess({
    connectionPhase: environment.connection.phase,
    hasServerConfig: environment.serverConfig !== null,
    operateAccess: resolveRemoteOperateAccess({
      session: sessionState.data,
      isPending: sessionState.isPending,
      hasError: sessionState.hasError,
    }),
  });
  const readOnly = access.kind !== "editable" || projectScoped;
  const servers = useEnvironmentSettings(environmentId, (settings) => settings.managedMcpServers);
  const providerInstances = useEnvironmentSettings(
    environmentId,
    (settings) => settings.providerInstances,
  );
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId));
  const providerEntries = brandProviderInstanceEntries(
    deriveProviderInstanceEntries(providers ?? []),
    { providerInstances },
  );
  const providerName = (instanceId: string) =>
    providerEntries.find((entry) => entry.instanceId === instanceId)?.displayName ?? instanceId;
  const importable = providerEntries.filter((entry) => IMPORTABLE_DRIVERS.has(entry.driverKind));
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const [dialog, setDialog] = useState<
    null | { readonly mode: "add" } | { readonly mode: "edit"; readonly id: string }
  >(null);
  const [lastImport, setLastImport] = useState<
    | null
    | { readonly provider: string; readonly result: ManagedMcpImportResult }
    | { readonly provider: string; readonly error: string }
  >(null);
  const [importing, setImporting] = useState<ProviderInstanceId | null>(null);
  const importMcpServers = useAtomCommand(serverEnvironment.importMcpServers, {
    reportFailure: false,
  });
  const runImport = async (instanceId: ProviderInstanceId) => {
    const provider = providerName(instanceId);
    setImporting(instanceId);
    const result = await importMcpServers({
      environmentId,
      input: { providerInstanceId: instanceId },
    });
    setImporting(null);
    if (result._tag === "Success") {
      setLastImport({ provider, result: result.value });
    } else if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setLastImport({
        provider,
        error:
          failure instanceof Error && failure.message.trim()
            ? failure.message
            : gt("The servers could not be imported."),
      });
    }
  };
  const setServers = (next: ReadonlyArray<ManagedMcpServer>) =>
    updateSettings({ managedMcpServers: next });
  const editing = dialog?.mode === "edit" ? servers.find((s) => s.id === dialog.id) : undefined;

  return (
    <>
      <SettingsSection
        {...setting("mcp-servers")}
        headerAction={
          !readOnly ? (
            <div className="flex items-center gap-1">
              {importable.length > 0 ? (
                <Menu>
                  <MenuTrigger
                    render={<Button size="xs" variant="outline" disabled={importing !== null} />}
                  >
                    <T>Import from</T>
                    <ChevronDownIcon className="size-3" aria-hidden />
                  </MenuTrigger>
                  <MenuPopup align="end">
                    {importable.map((entry) => (
                      <MenuItem
                        key={entry.instanceId}
                        onClick={() => void runImport(entry.instanceId)}
                      >
                        {entry.displayName}
                      </MenuItem>
                    ))}
                  </MenuPopup>
                </Menu>
              ) : null}
              <Button size="xs" variant="outline" onClick={() => setDialog({ mode: "add" })}>
                <PlusIcon className="size-3" aria-hidden />
                <T>Add server</T>
              </Button>
            </div>
          ) : null
        }
      >
        {projectScoped ? (
          <p className="px-4 pt-3 text-xs text-muted-foreground">
            <T>Environment-wide setting. Select an environment to change it.</T>
          </p>
        ) : null}
        {lastImport !== null ? (
          <ImportSummary {...lastImport} onDismiss={() => setLastImport(null)} />
        ) : null}
        {servers.length === 0 ? (
          <SettingsRow
            title={gt("No MCP servers yet.")}
            description={gt(
              "Add a server, or import the ones Claude or Codex already use so every provider gets them.",
            )}
          />
        ) : (
          servers.map((server) => (
            <SettingsRow
              key={server.id}
              title={
                <span className="flex min-w-0 items-center gap-2">
                  <span className="min-w-0 wrap-anywhere">{server.id}</span>
                  {server.source !== undefined ? (
                    <Badge variant="secondary">
                      {gt("Replaces {name} from {provider}", {
                        provider: providerName(server.source.providerInstanceId),
                        name: server.source.name,
                      })}
                    </Badge>
                  ) : null}
                </span>
              }
              description={
                <span className="block truncate font-mono text-xs">
                  {describeManagedMcpTransport(server)}
                </span>
              }
              control={
                <div className="flex items-center gap-1">
                  {!readOnly ? (
                    <>
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() => setDialog({ mode: "edit", id: server.id })}
                      >
                        <T>Edit</T>
                      </Button>
                      <RemoveManagedMcpServerButton
                        server={server}
                        providerName={
                          server.source === undefined
                            ? undefined
                            : providerName(server.source.providerInstanceId)
                        }
                        onConfirm={() => setServers(servers.filter((s) => s.id !== server.id))}
                      />
                    </>
                  ) : null}
                  <Switch
                    aria-label={gt("Use {name}", { name: server.id })}
                    checked={server.enabled}
                    disabled={readOnly}
                    onCheckedChange={(checked) =>
                      setServers(
                        servers.map((s) =>
                          s.id === server.id ? { ...s, enabled: Boolean(checked) } : s,
                        ),
                      )
                    }
                  />
                </div>
              }
            />
          ))
        )}
      </SettingsSection>
      {dialog !== null && !readOnly && (dialog.mode === "add" || editing !== undefined) ? (
        <ManagedMcpServerDialog
          onClose={() => setDialog(null)}
          environmentId={environmentId}
          servers={servers}
          {...(editing === undefined ? {} : { existing: editing })}
        />
      ) : null}
    </>
  );
}

function ImportSummary(
  props: (
    | { readonly provider: string; readonly result: ManagedMcpImportResult }
    | { readonly provider: string; readonly error: string }
  ) & { readonly onDismiss: () => void },
) {
  const gt = useGT();
  return (
    <div className="mx-4 mt-3 grid gap-1 rounded-md border px-3 py-2 text-sm" role="status">
      <div className="flex items-start justify-between gap-2">
        <p>
          {"error" in props
            ? gt("Could not import from {provider}: {error}", {
                provider: props.provider,
                error: props.error,
              })
            : props.result.imported.length === 0
              ? gt("Nothing new to import from {provider}.", { provider: props.provider })
              : gt(
                  "Imported {count, plural, one {# server} other {# servers}} from {provider}. {provider} no longer starts them in T3 Code.",
                  { count: props.result.imported.length, provider: props.provider },
                )}
        </p>
        <Button size="xs" variant="ghost" onClick={props.onDismiss}>
          <T>Dismiss</T>
        </Button>
      </div>
      {"result" in props && props.result.skipped.length > 0 ? (
        <>
          <p className="text-muted-foreground">
            <T>
              These stay with <Var>{props.provider}</Var>:
            </T>
          </p>
          <ul className="list-disc space-y-0.5 ps-5 text-muted-foreground wrap-anywhere">
            {props.result.skipped.map((skipped) => (
              <li key={skipped.name}>
                <span className="font-mono text-foreground">{skipped.name}</span>: {skipped.reason}
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </div>
  );
}

function RemoveManagedMcpServerButton({
  server,
  providerName,
  onConfirm,
}: {
  readonly server: ManagedMcpServer;
  readonly providerName: string | undefined;
  readonly onConfirm: () => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size="xs" variant="ghost" onClick={() => setOpen(true)}>
        <T>Remove</T>
      </Button>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>
                Remove <Var>{server.id}</Var>?
              </T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              {providerName === undefined ? (
                <T>Providers stop seeing its tools.</T>
              ) : (
                <T>
                  <Var>{providerName}</Var> uses its own copy again. Run the import again to bring
                  it back.
                </T>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant="destructive"
              onClick={() => {
                setOpen(false);
                onConfirm();
              }}
            >
              <T>Remove server</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}
