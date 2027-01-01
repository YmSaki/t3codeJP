import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react";
import { GlobeIcon } from "lucide-react";

import { chromeExtensionConsent, type ChromeControlState } from "~/state/chromeExtension.core";
import type { EnvironmentPresentation } from "~/state/environments";
import { Button } from "../ui/button";
import { useChromeExtension, useChromeExtensionCommand } from "../useChromeExtension";
import { ComposerBanner } from "./ComposerBanner";

export function ChromeExtensionConsent({
  primary,
  thread,
}: {
  primary: EnvironmentPresentation;
  thread: ScopedThreadRef;
}) {
  const { control } = useChromeExtension(primary, thread);
  const pending = chromeExtensionConsent(control, thread);
  if (!control || !pending) return null;
  return (
    <ChromeRequest
      key={JSON.stringify([thread.environmentId, control.connectionId, pending.requestId])}
      environmentId={thread.environmentId}
      connectionId={control.connectionId}
      pending={pending}
    />
  );
}

function ChromeRequest({
  environmentId,
  connectionId,
  pending,
}: {
  environmentId: ScopedThreadRef["environmentId"];
  connectionId: string;
  pending: NonNullable<ChromeControlState["pending"]>;
}) {
  const gt = useGT();
  const { busy, submit } = useChromeExtensionCommand(environmentId);
  const respond = (action: "allow" | "deny") =>
    submit({ action, connectionId, requestId: pending.requestId });

  return (
    <ComposerBanner.Root detached variant="warning" density="spacious" className="mb-2">
      <ComposerBanner.Row layout="approval">
        <ComposerBanner.Icon>
          <GlobeIcon />
        </ComposerBanner.Icon>
        <ComposerBanner.Content className="flex-col items-start gap-1" role="alert">
          <span className="font-medium">
            {pending.action === "open"
              ? gt`Open this URL in a new background tab in this Chrome browser?`
              : gt`Check the preview tab’s loading status in this Chrome browser?`}
          </span>
          <code
            dir="ltr"
            translate="no"
            className="max-h-24 w-full select-text overflow-auto break-all whitespace-pre-wrap"
          >
            {pending.url}
          </code>
          <span className="text-muted-foreground">{gt`Automatically denied after 60 seconds.`}</span>
        </ComposerBanner.Content>
        <ComposerBanner.Actions>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void respond("deny")}>
            {gt`Deny`}
          </Button>
          <Button size="sm" disabled={busy} onClick={() => void respond("allow")}>
            {gt`Allow once`}
          </Button>
        </ComposerBanner.Actions>
      </ComposerBanner.Row>
    </ComposerBanner.Root>
  );
}
