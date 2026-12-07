import {
  AuthAccessWriteScope,
  AuthPreviewOperateScope,
  CHROME_EXTENSION_PAIRING_LABEL,
  encodeChromeExtensionConnectionCode,
  type ChromeExtensionStatus,
  type EnvironmentId,
} from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { authEnvironment } from "~/state/auth";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { readEnvironmentScope, usePreparedConnection } from "~/state/session";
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
  if (status === null) return { badge: null, description: gt("Checking the connection…") };
  switch (status.state) {
    case "connected":
      return {
        badge: gt("Connected"),
        description: gt(
          "{browser} {version} is connected with extension {extension}. Agents can open background tabs in it.",
          {
            browser: status.browser.name,
            version: status.browser.version,
            extension: status.extensionVersion,
          },
        ),
      };
    case "incompatible":
      return {
        badge: gt("Update needed"),
        description: gt(
          "Extension {extension} does not match this server. Update T3 Code and the extension, then reconnect.",
          { extension: status.extensionVersion },
        ),
      };
    case "disconnected":
      return {
        badge: null,
        description: gt(
          "Let agents use your signed-in Chrome, Edge or Brave. Install the T3 Code extension, then paste a connection code into it.",
        ),
      };
  }
}

export function ChromeExtensionSetting() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const environmentId = usePrimaryEnvironment()?.environmentId ?? null;
  const statusQuery = useEnvironmentQuery(
    environmentId === null
      ? null
      : serverEnvironment.chromeExtensionStatus({ environmentId, input: {} }),
    useMessages(),
  );
  const status = statusQuery.data;
  const { badge, description } = useStatusLabel(status);
  const connectedAt = status?.state === "connected" ? status.connectedAt : null;
  return (
    <SettingsRow
      {...searchableSetting("chrome-extension")}
      title={
        <span className="flex items-center gap-2">
          {gt("Google Chrome")}
          {badge ? <Badge variant="secondary">{badge}</Badge> : null}
        </span>
      }
      description={description}
      control={
        environmentId ? (
          <ConnectionCodeButton environmentId={environmentId} connectedAt={connectedAt} />
        ) : null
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
      toastManager.add({ type: "error", title: gt("Could not copy"), description: error.message });
    },
  });
  const httpBaseUrl = connection._tag === "Some" ? connection.value.httpBaseUrl : null;
  const allowed =
    readEnvironmentScope(environmentId, AuthAccessWriteScope) &&
    readEnvironmentScope(environmentId, AuthPreviewOperateScope);

  const create = async () => {
    if (httpBaseUrl === null) return;
    setCreating(true);
    // The extension only hosts browser tabs, so its credential carries nothing else.
    const result = await createPairingCredential({
      environmentId,
      input: { label: CHROME_EXTENSION_PAIRING_LABEL, scopes: [AuthPreviewOperateScope] },
    });
    setCreating(false);
    if (result._tag !== "Success") {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt("Could not create a connection code"),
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

  if (code !== null) {
    return (
      <div className="flex w-72 max-w-full items-center gap-2">
        <Input
          readOnly
          value={code}
          aria-label={gt("Connection code")}
          onFocus={(event) => event.currentTarget.select()}
        />
        <Button size="sm" variant="outline" onClick={() => copyToClipboard(code)}>
          {isCopied ? gt("Copied") : gt("Copy")}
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
      {gt("Create connection code")}
    </Button>
  );
}
