import type { EnvironmentId, TriageReportInput, TriageReportResult } from "@t3tools/contracts";
import { triageDraft } from "@t3tools/client-runtime/state/server";
import { useState } from "react";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useGT } from "gt-react-native";
import {
  Button,
  KeyboardAvoidingView,
  Modal,
  ScrollView,
  Text,
  TextInput,
  View,
} from "react-native";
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
    <Modal visible presentationStyle="pageSheet" animationType="slide" onRequestClose={close}>
      <KeyboardAvoidingView behavior="padding" className="flex-1 bg-sheet px-5 py-10">
        <Text className="mb-4 text-xl font-semibold text-foreground">{title}</Text>
        <ScrollView keyboardShouldPersistTaps="handled" className="flex-1">
          {notice ? (
            <Text className="text-foreground">{notice}</Text>
          ) : review ? (
            <View className="gap-4">
              <Text selectable className="text-foreground-muted">
                {review.destination}
              </Text>
              {review.draft.kind === "issue" ? (
                <Text selectable className="font-bold text-foreground">
                  {review.draft.title}
                </Text>
              ) : null}
              <Text selectable className="text-foreground">
                {review.draft.body}
              </Text>
            </View>
          ) : (
            <View className="gap-4">
              <Button
                title={other}
                disabled={busy}
                onPress={() => {
                  setComment(!comment);
                  setTarget("");
                }}
              />
              <Text className="text-foreground">{label}</Text>
              <TextInput
                className="rounded-lg border border-border p-3 text-foreground"
                accessibilityLabel={label}
                editable={!busy}
                value={target}
                onChangeText={setTarget}
              />
              <Text className="text-foreground">{gt("Body")}</Text>
              <TextInput
                className="min-h-48 rounded-lg border border-border p-3 text-foreground"
                textAlignVertical="top"
                accessibilityLabel={gt("Body")}
                multiline
                editable={!busy}
                value={body}
                onChangeText={setBody}
              />
            </View>
          )}
        </ScrollView>
        <View className="flex-row items-center justify-between pt-4">
          <Button title={cancel} disabled={busy} onPress={close} />
          {!notice ? (
            <Button
              key={action}
              title={action}
              disabled={busy || (!review && !draft)}
              onPress={next}
            />
          ) : null}
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}
