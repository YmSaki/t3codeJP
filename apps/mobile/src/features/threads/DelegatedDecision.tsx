import type { DelegatedQuestionSummary } from "@t3tools/contracts/orchestrationV2";
import { useGT } from "gt-react-native";
import { View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";

export function DecisionDetails({ details }: { details: DelegatedQuestionSummary["escalation"] }) {
  const gt = useGT();
  if (details === undefined) return null;
  return (
    <View className="gap-1 px-3 py-2">
      <Text className="font-medium">{gt`Your decision is needed`}</Text>
      {details ? (
        <>
          <Text>{details.reason}</Text>
          <Text>
            {gt`Options and impact`} · {details.options}
          </Text>
          <Text>
            {gt`Recommendation`} · {details.recommendation}
          </Text>
          <Text>
            {gt`Reference`} · {details.reference}
          </Text>
        </>
      ) : null}
    </View>
  );
}

export function DelegatedDecision({ question }: { question: DelegatedQuestionSummary }) {
  const gt = useGT();
  const { answeredBy, escalation } = question;
  return (
    <View className="gap-1 px-3 py-2">
      <Text className="font-medium">{question.question}</Text>
      {answeredBy ? (
        <>
          <Text>
            {answeredBy.type === "agent" ? gt`Delegator answered` : gt`User answered`}
            {question.resumed ? " · " + gt`Work resumed` : null}
          </Text>
          {answeredBy.type === "agent" && answeredBy.rationale ? (
            <Text>{answeredBy.rationale}</Text>
          ) : null}
        </>
      ) : escalation === undefined ? (
        <Text>{gt`Waiting for delegator`}</Text>
      ) : (
        <DecisionDetails details={escalation} />
      )}
    </View>
  );
}
