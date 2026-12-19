import type { EnvironmentId, TriageReportInput, TriageReportResult } from "@t3tools/contracts";
import { triageDraft } from "@t3tools/client-runtime/state/server";
import { useState } from "react";
import { serverEnvironment } from "../state/server";
import { useAtomCommand } from "../state/use-atom-command";
import { useGT } from "gt-react";
import {
  Dialog,
  DialogPopup,
  DialogTitle,
  DialogHeader,
  DialogPanel,
  DialogFooter,
} from "./ui/dialog";
import { Button } from "./ui/button";
export function TriageReportDialog({
  environmentId,
  onClose,
}: {
  environmentId: EnvironmentId;
  onClose: () => void;
}) {
  const gt = useGT();
  const send = useAtomCommand(serverEnvironment.triageReport, { reportFailure: false });
  const [comment, setComment] = useState(false);
  const [target, setTarget] = useState("");
  const [body, setBody] = useState("");
  const [review, setReview] = useState<Extract<TriageReportResult, { status: "review" }> | null>(
    null,
  );
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const draft = triageDraft(comment, target, body);
  const act = async (input: TriageReportInput) => {
    if (busy) return;
    setBusy(true);
    try {
      const result = await send({ environmentId, input });
      if (input.action === "cancel") {
        onClose();
        return;
      }
      if (result._tag === "Failure") {
        setNotice(
          input.action === "approve"
            ? gt("Check GitHub before trying again. The report may have been posted.")
            : gt("Could not prepare the report."),
        );
      } else if (result.value.status === "review") setReview(result.value);
      else if (result.value.status === "posted") setNotice(gt("Report posted."));
    } finally {
      setBusy(false);
    }
  };
  const close = () => {
    if (busy) return;
    if (review && !notice) void act({ action: "cancel", id: review.id });
    else onClose();
  };
  const next = () => {
    if (review) void act({ action: "approve", id: review.id });
    else if (draft) void act({ action: "review", draft });
  };
  const title = gt("Review triage report");
  const label = comment ? gt("Issue number") : gt("Title");
  const action = review ? gt("Approve and post") : gt("Review");
  const other = comment ? gt("New issue") : gt("Comment");
  const cancel = notice ? gt("Close") : gt("Cancel");
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogPopup showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          {notice ? (
            <p role="status">{notice}</p>
          ) : review ? (
            <div className="space-y-3 text-sm [overflow-wrap:anywhere]">
              <p className="font-mono text-muted-foreground">{review.destination}</p>
              {review.draft.kind === "issue" ? (
                <strong className="block whitespace-pre-wrap">{review.draft.title}</strong>
              ) : null}
              <pre className="whitespace-pre-wrap font-sans">{review.draft.body}</pre>
            </div>
          ) : (
            <>
              <Button
                variant="outline"
                disabled={busy}
                onClick={() => {
                  setComment(!comment);
                  setTarget("");
                }}
              >
                {other}
              </Button>
              <label className="block space-y-1 text-sm">
                {label}
                <input
                  className="block w-full rounded-lg border p-2"
                  disabled={busy}
                  value={target}
                  onChange={(e) => setTarget(e.target.value)}
                />
              </label>
              <label className="block space-y-1 text-sm">
                {gt("Body")}
                <textarea
                  className="block min-h-48 w-full rounded-lg border p-2"
                  disabled={busy}
                  value={body}
                  onChange={(e) => setBody(e.target.value)}
                />
              </label>
            </>
          )}
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={close}>
            {cancel}
          </Button>
          {!notice ? (
            <Button key={action} disabled={busy || (!review && !draft)} onClick={next}>
              {action}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
