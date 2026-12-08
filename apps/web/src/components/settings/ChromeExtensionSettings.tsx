import {
  AuthAccessWriteScope,
  AuthPreviewOperateScope,
  CHROME_EXTENSION_PAIRING_LABEL,
  encodeChromeExtensionConnectionCode,
  type ChromeExtensionStatus,
  type EnvironmentId,
} from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { chromeExtensionReleaseDownloadUrl } from "@t3tools/shared/cliRelease";
import { Link } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { DownloadIcon } from "lucide-react";
import { useState } from "react";

import { APP_VERSION } from "~/branding";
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
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { toastManager } from "../ui/toast";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const CHROME_EXTENSIONS_URL = "chrome://extensions";

function useChromeExtensionStatus() {
  const environmentId = usePrimaryEnvironment()?.environmentId ?? null;
  const statusQuery = useEnvironmentQuery(
    environmentId === null
      ? null
      : serverEnvironment.chromeExtensionStatus({ environmentId, input: {} }),
    useMessages(),
  );
  return { environmentId, status: statusQuery.data };
}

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

function DownloadExtensionPopover({ updateNeeded = false }: { readonly updateNeeded?: boolean }) {
  const gt = useGT();
  const downloadUrl = chromeExtensionReleaseDownloadUrl(APP_VERSION);
  const { copyToClipboard, isCopied } = useCopyToClipboard<void>({
    onError: (error) => {
      toastManager.add({ type: "error", title: gt("Could not copy"), description: error.message });
    },
  });

  return (
    <Popover>
      <PopoverTrigger render={<Button size="sm" variant="outline" />}>
        <DownloadIcon className="size-3.5" />
        {updateNeeded ? gt("Update extension") : gt("Download extension")}
      </PopoverTrigger>
      <PopoverPopup align="end" className="w-80">
        <div className="flex flex-col gap-3">
          <PopoverTitle>
            {updateNeeded ? gt("Update Chrome extension") : gt("Install Chrome extension")}
          </PopoverTitle>
          <ol className="list-decimal space-y-1.5 pl-4 text-xs text-muted-foreground">
            <li>{gt("Download and unzip the extension archive from GitHub Releases.")}</li>
            <li>
              {gt("Open chrome://extensions in Chrome, Edge or Brave and turn on Developer mode.")}
            </li>
            <li>
              {updateNeeded
                ? gt("Replace the unpacked folder contents, then reload the extension.")
                : gt("Choose Load unpacked and select the unzipped folder.")}
            </li>
          </ol>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="default"
              render={<a href={downloadUrl} target="_blank" rel="noreferrer noopener" />}
            >
              <DownloadIcon className="size-3.5" />
              {gt("Download ZIP")}
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() => copyToClipboard(CHROME_EXTENSIONS_URL)}
            >
              {isCopied ? gt("Copied") : gt("Copy chrome://extensions")}
            </Button>
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}

export function ChromeExtensionSetting() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const { environmentId, status } = useChromeExtensionStatus();
  const { badge, description } = useStatusLabel(status);
  const connectedAt = status?.state === "connected" ? status.connectedAt : null;
  const updateNeeded = status?.state === "incompatible";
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
        <div className="flex flex-wrap items-center justify-end gap-2">
          <DownloadExtensionPopover updateNeeded={updateNeeded} />
          {environmentId ? (
            <ConnectionCodeButton environmentId={environmentId} connectedAt={connectedAt} />
          ) : null}
        </div>
      }
    />
  );
}

export function ChromeExtensionAboutRow() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const { status } = useChromeExtensionStatus();
  const { badge } = useStatusLabel(status);
  const updateNeeded = status?.state === "incompatible";
  return (
    <SettingsRow
      {...searchableSetting("chrome-extension-about")}
      title={
        <span className="flex items-center gap-2">
          {gt("Chrome extension")}
          {badge ? <Badge variant="secondary">{badge}</Badge> : null}
        </span>
      }
      description={
        updateNeeded
          ? gt("A newer extension archive is needed for this version of T3 Code.")
          : gt("Install or update the browser extension so agents can use your signed-in Chrome.")
      }
      control={
        <div className="flex flex-wrap items-center justify-end gap-2">
          <DownloadExtensionPopover updateNeeded={updateNeeded} />
          <Button size="sm" variant="outline" render={<Link to="/settings/browser" />}>
            {gt("Configure")}
          </Button>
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
