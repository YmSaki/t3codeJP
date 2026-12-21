import type { DesktopConnectAction, DesktopConnectState, EnvironmentId } from "@t3tools/contracts";
import { desktopDevice } from "~/cloud/linkEnvironmentAtoms";
import { invalidateDesktopConnectDiscovery } from "./useDesktopConnectDiscovery";
import { useAtomCommand } from "~/state/use-atom-command";
import { OFFICIAL_CONNECT } from "@t3tools/shared/productConfig";
import { officialConnectPreference } from "~/cloud/publicConfig";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { m } from "~/i18n/messages";
import { T, useGT } from "gt-react";
import { useState, useEffect, useEffectEvent, type ReactNode } from "react";

import { isLocalEnvironmentDisabled } from "../../localEnvironment";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

// Toggling relaunches desktop; the switch reflects startup state.
export function LocalEnvironmentSetting() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const enabled = !isLocalEnvironmentDisabled();
  return (
    <RestartSetting
      setting={searchableSetting("local-environment")}
      enabled={enabled}
      setEnabled={window.desktopBridge?.setLocalEnvironmentEnabled}
      description={
        enabled
          ? gt(
              "Run agents on this computer. Turn off to use T3 Code only with remote environments.",
            )
          : gt("Turned off. Agents only run in remote environments.")
      }
      confirmTitle={enabled ? gt("Turn off local environment?") : gt("Turn on local environment?")}
      confirmDescription={
        enabled
          ? gt(
              "T3 Code will restart without running a server on this computer. Any agents and terminals running here will stop, and other devices will no longer be able to connect to this computer. Your projects, history, and remote environments are unaffected.",
            )
          : gt("T3 Code will restart and start running a server on this computer again.")
      }
    />
  );
}

export function OfficialConnectSetting({
  denial,
  environmentId,
}: {
  readonly denial?: string | undefined;
  readonly environmentId?: EnvironmentId | null;
}) {
  const enabled = officialConnectPreference();
  if (enabled === null) return null;
  return enabled && environmentId && !denial ? (
    <LinkedConnectSetting key={environmentId} environmentId={environmentId} />
  ) : (
    <OfficialConnectRow enabled={enabled} denial={denial} />
  );
}

function LinkedConnectSetting({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const run = useAtomCommand(desktopDevice, { reportFailure: false });
  const [state, setState] = useState<DesktopConnectState>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const request = async (action: DesktopConnectAction) => {
    const result = await run({ target: { environmentId }, action });
    if (result._tag === "Failure") throw new Error(gt("Could not update T3 Connect access."));
    return result.value;
  };
  const update = async (action: DesktopConnectAction) => {
    setBusy(true);
    setError(null);
    const next = await request(action).catch(() => undefined);
    if (action === "disconnect" || next?.status === "linked") invalidateDesktopConnectDiscovery();
    setBusy(false);
    if (next) setState(next);
    else setError(gt("Could not update T3 Connect access."));
    return next;
  };

  const read = useEffectEvent(() => request("status"));
  const status = state?.status;
  const waiting = status === "starting" || status === "pending" || status === "linking";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Resume the server's pending device grant when settings reopen.
  useEffect(() => {
    if (busy || (status && !waiting)) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const check = async () => {
      try {
        const next = await read();
        if (disposed) return;
        if (waiting && next.status === "linked") invalidateDesktopConnectDiscovery();
        setState(next);
        if (next.status === "starting" || next.status === "pending" || next.status === "linking") {
          timer = setTimeout(() => void check(), 1500);
        }
      } catch {
        if (!disposed) setState({ status: "unavailable" });
      }
    };
    void check();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [busy, status, waiting]);

  return (
    <>
      <OfficialConnectRow
        enabled
        beforeDisable={async () => {
          const result = await update("disconnect");
          if (result?.status !== "idle" && result?.status !== "unavailable") {
            throw new Error(gt("Could not update T3 Connect access."));
          }
        }}
      />
      <SettingsRow
        title={gt("Share this computer")}
        description={
          error ??
          (state?.status === "pending" ? (
            <span>
              {gt("Enter this code on the official website to share this computer.")}{" "}
              <strong className="select-all font-mono">{state.userCode}</strong>{" "}
              <a
                href={state.verificationUrl}
                target="_blank"
                rel="noreferrer"
                className="underline"
              >
                {gt("Open verification page")}
              </a>
            </span>
          ) : status === "linked" ? (
            gt("Linked. Sign in to the same account on your phone.")
          ) : status === "failed" ? (
            gt("Sign-in failed, was denied or expired. Request a new code.")
          ) : status === "tunnel-failed" ? (
            gt("Could not start the tunnel. Disconnect and try again.")
          ) : status === "unlink-failed" ? (
            gt("Could not remove the account link. Try disconnecting again.")
          ) : status === "unavailable" ? (
            gt("Could not update T3 Connect access.")
          ) : waiting || busy || !state ? (
            gt("Connecting…")
          ) : (
            gt("Only approve a code you requested on this computer.")
          ))
        }
        control={
          status === "linked" || status === "unlink-failed" || status === "tunnel-failed" ? (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void update("disconnect")}
            >
              <T>Disconnect</T>
            </Button>
          ) : waiting ? (
            <Button
              size="sm"
              variant="outline"
              disabled={busy || status === "linking"}
              onClick={() => void update("cancel")}
            >
              <T>Cancel</T>
            </Button>
          ) : (
            <Button
              size="sm"
              disabled={busy || !state}
              onClick={() => void update(status === "unavailable" ? "status" : "start")}
            >
              {status === "unavailable" ? gt("Retry") : gt("Get device code")}
            </Button>
          )
        }
      />
    </>
  );
}

function OfficialConnectRow({
  enabled,
  denial,
  beforeDisable,
}: {
  readonly enabled: boolean;
  readonly denial?: string | undefined;
  readonly beforeDisable?: () => Promise<void>;
}) {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const setEnabled = window.desktopBridge?.setOfficialConnectEnabled;
  if (!setEnabled) return null;
  return (
    <RestartSetting
      setting={searchableSetting("official-connect")}
      enabled={enabled}
      setEnabled={async (next) => {
        if (!next) await beforeDisable?.();
        await setEnabled(next);
      }}
      denial={enabled ? undefined : denial}
      description={gt(
        "After restarting, choose Share this computer and confirm the device code on the T3 Tools website.",
      )}
      confirmTitle={enabled ? gt("Disable official T3 Connect?") : gt("Allow official T3 Connect?")}
      confirmDescription={
        <>
          {enabled
            ? gt(
                "Restarting stops local agents and terminals and disconnects this computer from the official relay.",
              )
            : gt(
                "Restarting stops local agents and terminals. T3CodeJP is an unofficial client. Using the service is subject to T3 Tools’ terms and privacy policy.",
              )}{" "}
          <a
            className="underline"
            href={OFFICIAL_CONNECT.termsUrl}
            target="_blank"
            rel="noreferrer"
          >
            {gt("Terms of Service")}
          </a>
          {" · "}
          <a
            className="underline"
            href={OFFICIAL_CONNECT.privacyUrl}
            target="_blank"
            rel="noreferrer"
          >
            {gt("Privacy Policy")}
          </a>
        </>
      }
    />
  );
}

function RestartSetting({
  setting,
  enabled,
  setEnabled,
  description,
  confirmTitle,
  confirmDescription,
  denial,
}: {
  readonly setting: ReturnType<ReturnType<typeof useSearchableSetting>>;
  readonly enabled: boolean;
  readonly setEnabled: ((enabled: boolean) => Promise<void>) | undefined;
  readonly description: string;
  readonly confirmTitle: string;
  readonly confirmDescription: ReactNode;
  readonly denial?: string | undefined;
}) {
  const gt = useGT();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [isUpdating, setIsUpdating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!setEnabled) return null;

  const applyChange = async () => {
    setIsUpdating(true);
    setError(null);
    try {
      await setEnabled(!enabled);
    } catch (cause) {
      setError(
        cause instanceof Error
          ? (thrownErrorMessage(cause, m) ?? cause.message)
          : gt("Couldn't change this setting."),
      );
      setIsUpdating(false);
    }
  };

  return (
    <>
      <SettingsRow
        {...setting}
        description={denial ?? description}
        managed={denial}
        control={
          <Switch
            checked={enabled}
            disabled={isUpdating || denial !== undefined}
            onCheckedChange={() => setConfirmOpen(true)}
            aria-label={setting.title}
          />
        }
      />
      <AlertDialog
        open={confirmOpen}
        onOpenChange={(open) => {
          if (isUpdating) return;
          setConfirmOpen(open);
          if (!open) setError(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{confirmTitle}</AlertDialogTitle>
            <AlertDialogDescription>{confirmDescription}</AlertDialogDescription>
          </AlertDialogHeader>
          {error ? <p className="px-6 pb-4 text-sm text-destructive">{error}</p> : null}
          <AlertDialogFooter>
            <AlertDialogClose disabled={isUpdating} render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant={enabled ? "destructive" : "default"}
              disabled={isUpdating}
              onClick={() => void applyChange()}
            >
              {isUpdating ? (
                <>
                  <Spinner size="sm" />
                  <T>Restarting…</T>
                </>
              ) : enabled ? (
                gt("Restart and turn off")
              ) : (
                gt("Restart and turn on")
              )}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}
