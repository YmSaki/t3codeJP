import type { DesktopWindowShare } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { createContext, type ReactNode, useContext, useEffect, useState } from "react";
import { createPortal } from "react-dom";

import { Button } from "../ui/button";

const SetWindowSharingDialogSlot = createContext<((element: HTMLDivElement | null) => void) | null>(
  null,
);

export function WindowSharingStatusHost({ children }: { readonly children: ReactNode }) {
  const [slot, setSlot] = useState<HTMLDivElement | null>(null);

  return (
    <SetWindowSharingDialogSlot.Provider value={setSlot}>
      <WindowSharingStatus dialogSlot={slot} />
      {children}
    </SetWindowSharingDialogSlot.Provider>
  );
}

export function WindowSharingDialogSlot() {
  const setSlot = useContext(SetWindowSharingDialogSlot);
  return setSlot && typeof window !== "undefined" && window.desktopBridge?.windowCapture ? (
    <div className="shrink-0 empty:hidden" ref={setSlot} />
  ) : null;
}

export function WindowSharingStatus({
  dialogSlot = null,
}: {
  readonly dialogSlot?: HTMLDivElement | null;
}) {
  const gt = useGT();
  const [shares, setShares] = useState<ReadonlyArray<DesktopWindowShare>>([]);
  const [failed, setFailed] = useState(false);
  const bridge = typeof window === "undefined" ? undefined : window.desktopBridge?.windowCapture;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Register the native IPC listener for the lifetime of the displayed window.
  useEffect(() => {
    if (!bridge) return;
    let receivedUpdate = false;
    let mounted = true;
    const unsubscribe = bridge.onChanged((next) => {
      receivedUpdate = true;
      setShares(next);
    });
    void bridge
      .list()
      .then((initial) => {
        if (mounted && !receivedUpdate) setShares(initial);
      })
      .catch(() => undefined);
    return () => {
      mounted = false;
      unsubscribe();
    };
  }, [bridge]);

  if (!bridge || shares.length === 0) return null;

  const changeShare = (action: "approve" | "stop" | "approveInput", id: string) => {
    setFailed(false);
    void bridge[action](id).catch(() => setFailed(true));
  };

  const panel = (
    <section
      aria-label={gt("Window sharing")}
      className={
        dialogSlot
          ? "grid max-h-[min(12rem,28vh)] gap-2 overflow-auto border-t p-2"
          : "fixed right-4 bottom-4 z-[120] grid max-h-[calc(100vh-2rem)] w-96 max-w-[calc(100vw-2rem)] gap-2 overflow-auto"
      }
      data-window-sharing=""
    >
      {shares.map(({ id, approvalCode, clientLabel, windowTitle, status, input }) => (
        <div key={id} className="rounded-lg border bg-background p-3 text-sm shadow-lg">
          <p role="status" className="font-medium">
            {input === "active"
              ? gt("Window shared for viewing and input")
              : input === "pending"
                ? gt("Window input request")
                : status === "active"
                  ? gt("Window shared for viewing")
                  : gt("Window viewing request")}
          </p>
          <p className="mt-1 text-muted-foreground [overflow-wrap:anywhere]">
            {gt("{client} · {target}", { client: clientLabel, target: windowTitle })}
          </p>
          <p className="text-muted-foreground">
            {gt("Connection code {code}", { code: approvalCode })}
          </p>
          {input !== "idle" && (
            <p className="mt-1 text-muted-foreground">
              {gt(
                "Open and fill drafts, open and close the command palette, and scroll the thread list.",
              )}
            </p>
          )}
          <div className="mt-2 flex flex-wrap gap-2">
            {status === "pending" && (
              <Button size="sm" onClick={() => changeShare("approve", id)}>
                {gt("Share this window")}
              </Button>
            )}
            {input === "pending" && (
              <Button size="sm" onClick={() => changeShare("approveInput", id)}>
                {gt("Allow window input")}
              </Button>
            )}
            <Button size="sm" variant="outline" onClick={() => changeShare("stop", id)}>
              {status === "active" ? gt("Stop sharing") : gt("Decline")}
            </Button>
          </div>
        </div>
      ))}
      {failed && <p role="alert">{gt("Could not update window sharing.")}</p>}
    </section>
  );
  return dialogSlot ? createPortal(panel, dialogSlot) : panel;
}
