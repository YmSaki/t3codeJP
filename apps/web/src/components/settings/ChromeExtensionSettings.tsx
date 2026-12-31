import { AuthAccessWriteScope, AuthPreviewOperateScope } from "@t3tools/contracts/auth";
import {
  CHROME_EXTENSION_PAIRING_LABEL,
  isChromeExtensionServer,
} from "@t3tools/contracts/chromeExtensionProtocol";
import {
  encodeChromeExtensionConnectionCode,
  type ChromeExtensionStatus,
} from "@t3tools/contracts/chromeExtension";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { authEnvironment } from "~/state/auth";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope, usePreparedConnection } from "~/state/session";
import { usePrimaryEnvironment } from "~/state/environments";
import { useAtomCommand } from "~/state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { toastManager } from "../ui/toast";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

function useStatusLabel(status: ChromeExtensionStatus | null) {
  const gt = useGT();
  if (status === null) return { badge: null, description: gt`Checking the connection…` };
  switch (status.state) {
    case "connected":
      return {
        badge: gt`Connected`,
        description: gt`${{ browser: status.browser.name }} ${{ version: status.browser.version }} is connected with extension ${{ extension: status.extensionVersion }}. Browser control is disabled.`,
      };
    case "incompatible":
      return {
        badge: gt`Update needed`,
        description: gt`Extension ${{ extension: status.extensionVersion }} does not match this server. Update T3 Code and the extension, then reconnect.`,
      };
    case "disconnected":
      return {
        badge: null,
        description: gt`Paste the code into the extension on this computer. Browser control is disabled.`,
      };
  }
}

export function ChromeExtensionSetting() {
  const primary = usePrimaryEnvironment();
  if (!primary?.serverConfig?.environment.capabilities.chromeExtensionPairing) return null;
  return (
    <ChromeExtensionStatusRow key={primary.environmentId} environmentId={primary.environmentId} />
  );
}

function ChromeExtensionStatusRow({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const { data: status } = useEnvironmentQuery(
    serverEnvironment.chromeExtensionStatus({ environmentId, input: {} }),
    useMessages(),
  );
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
      description={description}
      control={
        <div className="flex flex-wrap items-center justify-end gap-2">
          <ConnectionCodeButton environmentId={environmentId} connectedAt={connectedAt} />
        </div>
      }
    />
  );
}

function ConnectionCodeButton({
  environmentId,
  connectedAt,
}: {
  readonly environmentId: EnvironmentId;
  /** When the current extension connected; a code made before a newer connection was used. */
  readonly connectedAt: string | null;
}) {
  const gt = useGT();
  const connection = usePreparedConnection(environmentId);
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
  const httpBaseUrl = connection._tag === "Some" ? connection.value.httpBaseUrl : null;
  const canPair = useEnvironmentScope(environmentId, AuthAccessWriteScope);
  const canPreview = useEnvironmentScope(environmentId, AuthPreviewOperateScope);
  const allowed = canPair && canPreview;

  const create = async () => {
    if (!allowed || httpBaseUrl === null || !isChromeExtensionServer(new URL(httpBaseUrl))) return;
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

  if (httpBaseUrl !== null && !isChromeExtensionServer(new URL(httpBaseUrl)))
    return <span className="text-sm text-muted-foreground">{gt`Local connections only`}</span>;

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
      disabled={!allowed || httpBaseUrl === null || creating}
      onClick={() => void create()}
    >
      {gt`Create connection code`}
    </Button>
  );
}
