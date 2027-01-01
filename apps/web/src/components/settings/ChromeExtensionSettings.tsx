import { AuthAccessWriteScope, AuthPreviewOperateScope } from "@t3tools/contracts/auth";
import { CHROME_EXTENSION_PAIRING_LABEL } from "@t3tools/contracts/chromeExtensionProtocol";
import {
  encodeChromeExtensionConnectionCode,
  type ChromeExtensionStatus,
} from "@t3tools/contracts/chromeExtension";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useGT } from "gt-react";
import { useState } from "react";

import { isElectron } from "~/env";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { authEnvironment } from "~/state/auth";
import type { ChromeControlState } from "~/state/chromeExtension.core";
import { useEnvironmentScope } from "~/state/session";
import { type EnvironmentPresentation, usePrimaryEnvironment } from "~/state/environments";
import { useAtomCommand } from "~/state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { useChromeExtension, useChromeExtensionCommand } from "../useChromeExtension";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

function useStatusLabel(status: ChromeExtensionStatus | null) {
  const gt = useGT();
  if (status === null) return { badge: null, description: gt`Checking the connection…` };
  switch (status.state) {
    case "connected":
      return {
        badge: gt`Connected`,
        description: gt`${{ browser: status.browser.name }} ${{ version: status.browser.version }} is connected with extension ${{ extension: status.extensionVersion }}.`,
      };
    case "incompatible":
      return {
        badge: gt`Update needed`,
        description: gt`Extension ${{ extension: status.extensionVersion }} does not match this server. Update T3 Code and the extension, then reconnect.`,
      };
    case "disconnected":
      return {
        badge: null,
        description: gt`Paste the code into the extension on this computer.`,
      };
  }
}

export function ChromeExtensionSetting() {
  const primary = usePrimaryEnvironment();
  if (!primary?.serverConfig?.environment.capabilities.chromeExtensionPairing) return null;
  return <ChromeExtensionStatusRow key={primary.environmentId} primary={primary} />;
}

function ChromeExtensionStatusRow({ primary }: { readonly primary: EnvironmentPresentation }) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const { environmentId } = primary;
  const { status, control, pairingUrl } = useChromeExtension(primary);
  const { badge, description } = useStatusLabel(status);
  const connectedAt = status?.state === "connected" ? status.connectedAt : null;
  return (
    <SettingsRow
      {...searchableSetting("chrome-extension")}
      title={
        <span className="flex items-center gap-2">
          {gt`Google Chrome`}
          {badge ? <Badge variant="secondary">{badge}</Badge> : null}
        </span>
      }
      status={
        !isElectron &&
        status?.state === "connected" &&
        primary.serverConfig?.environment.capabilities.chromeExtensionControl === true
          ? gt`Previews require a local connection in the desktop app.`
          : null
      }
      description={
        pairingUrl === null && primary.connection.phase === "connected"
          ? gt`Local connections only`
          : description
      }
      control={
        pairingUrl && (
          <ConnectionCodeButton
            environmentId={environmentId}
            connectedAt={connectedAt}
            httpBaseUrl={pairingUrl}
          />
        )
      }
    >
      {control && (
        <ChromePreviewSwitch
          key={control.connectionId}
          environmentId={environmentId}
          control={control}
        />
      )}
    </SettingsRow>
  );
}

function ChromePreviewSwitch({
  environmentId,
  control,
}: {
  environmentId: EnvironmentId;
  control: ChromeControlState;
}) {
  const gt = useGT();
  const { busy, submit } = useChromeExtensionCommand(environmentId);
  const title = gt`Chrome previews for this connection`;
  return (
    <div className="flex items-center justify-between gap-4 py-3">
      <div className="space-y-1">
        <div className="text-sm font-medium">{title}</div>
        <p className="text-xs text-muted-foreground">
          {gt`Approve each action in chat. Check status only in the same run. Disconnecting turns previews off.`}
        </p>
      </div>
      <Switch
        aria-label={title}
        checked={control.enabled}
        disabled={busy}
        onCheckedChange={(enabled) =>
          void submit({
            connectionId: control.connectionId,
            action: enabled ? "enable" : "disable",
          })
        }
      />
    </div>
  );
}

function ConnectionCodeButton({
  environmentId,
  connectedAt,
  httpBaseUrl,
}: {
  readonly environmentId: EnvironmentId;
  readonly httpBaseUrl: string;
  /** When the current extension connected; a code made before a newer connection was used. */
  readonly connectedAt: string | null;
}) {
  const gt = useGT();
  const createPairingCredential = useAtomCommand(authEnvironment.createPairingCredential, {
    reportFailure: false,
  });
  const [issued, setIssued] = useState<{
    readonly code: string;
    readonly connectedAt: string | null;
  } | null>(null);
  // A newer connection used the code; it stays gone after that browser disconnects.
  if (issued !== null && connectedAt !== null && issued.connectedAt !== connectedAt)
    setIssued(null);
  const code = issued?.connectedAt === connectedAt ? issued.code : null;
  const [creating, setCreating] = useState(false);
  const { copyToClipboard, isCopied } = useCopyToClipboard<void>({
    onError: (error) => {
      toastManager.add({ type: "error", title: gt`Could not copy`, description: error.message });
    },
  });
  const canPair = useEnvironmentScope(environmentId, AuthAccessWriteScope);
  const canPreview = useEnvironmentScope(environmentId, AuthPreviewOperateScope);
  const allowed = canPair && canPreview;

  const create = async () => {
    if (!allowed) return;
    setCreating(true);
    const result = await createPairingCredential({
      environmentId,
      input: {
        purpose: "chrome-extension",
        label: CHROME_EXTENSION_PAIRING_LABEL,
        scopes: [AuthPreviewOperateScope],
      },
    });
    setCreating(false);
    if (result._tag !== "Success") {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not create a connection code`,
        description: error instanceof Error ? error.message : undefined,
      });
      return;
    }
    setIssued({
      code: encodeChromeExtensionConnectionCode({
        v: 1,
        url: new URL(httpBaseUrl).origin,
        credential: result.value.credential,
      }),
      connectedAt,
    });
  };

  if (allowed && code !== null) {
    return (
      <div className="flex w-72 max-w-full items-center gap-2">
        <Input
          readOnly
          value={code}
          aria-label={gt`Connection code`}
          onFocus={(event) => event.currentTarget.select()}
        />
        <Button size="sm" variant="outline" onClick={() => copyToClipboard(code)}>
          {isCopied ? gt`Copied` : gt`Copy`}
        </Button>
      </div>
    );
  }
  return (
    <Button
      size="sm"
      variant="outline"
      disabled={!allowed || creating}
      onClick={() => void create()}
    >
      {gt`Create connection code`}
    </Button>
  );
}
