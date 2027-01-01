import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ChromeExtensionControl } from "@t3tools/contracts/chromeExtension";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react";
import { useState } from "react";

import { isElectron } from "~/env";
import { usePreparedConnection } from "~/state/session";
import { chromeExtensionAccess } from "~/state/chromeExtension.core";
import type { EnvironmentPresentation } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { toastManager } from "./ui/toast";

export function useChromeExtension(primary: EnvironmentPresentation, thread?: ScopedThreadRef) {
  const { environmentId, serverConfig } = primary;
  const connection = usePreparedConnection(environmentId);
  const target = connection._tag === "Some" ? connection.value.target : null;
  const canControl = useAtomValue(
    serverEnvironment.controlChromeExtension.permissionAtom(isElectron ? environmentId : null),
  );
  const access =
    primary.connection.phase === "connected" &&
    target?.environmentId === environmentId &&
    serverConfig
      ? chromeExtensionAccess(
          target,
          serverConfig.environment.capabilities,
          { desktop: isElectron, canControl },
          thread,
        )
      : null;
  const query = useEnvironmentQuery(
    access ? serverEnvironment.chromeExtensionStatus({ environmentId, input: {} }) : null,
  );
  const status = query.isSuccess ? query.data : null;
  const control =
    access === "control" && status?.state === "connected" ? status.control : undefined;
  const pairingUrl =
    access && target?._tag === "PrimaryConnectionTarget" ? target.httpBaseUrl : null;
  return { pairingUrl, status, control };
}

export function useChromeExtensionCommand(environmentId: EnvironmentId) {
  const gt = useGT();
  const command = useAtomCommand(serverEnvironment.controlChromeExtension, {
    reportFailure: false,
  });
  const [busy, setBusy] = useState(false);
  const submit = async (input: ChromeExtensionControl) => {
    if (busy) return;
    setBusy(true);
    const result = await command({ environmentId, input });
    if (result._tag !== "Success" || !result.value) {
      toastManager.add({
        type: "error",
        title:
          result._tag === "Success"
            ? gt`This Chrome request is no longer active.`
            : gt`Could not send the request to Chrome.`,
      });
    }
    if (input.action === "enable" || input.action === "disable") setBusy(false);
  };
  return { busy, submit };
}
