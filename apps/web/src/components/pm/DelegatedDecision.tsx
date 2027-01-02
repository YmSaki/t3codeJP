import type { DelegatedQuestionSummary } from "@t3tools/contracts/orchestrationV2";
import { useGT } from "gt-react";

export function DecisionDetails({ details }: { details: DelegatedQuestionSummary["escalation"] }) {
  const gt = useGT();
  if (details === undefined) return null;
  return (
    <div className="space-y-1 wrap-anywhere text-xs">
      <p className="font-medium">{gt`Your decision is needed`}</p>
      {details ? (
        <>
          <p>{details.reason}</p>
          <p>
            {gt`Options and impact`} · {details.options}
          </p>
          <p>
            {gt`Recommendation`} · {details.recommendation}
          </p>
          <p>
            {gt`Reference`} · {details.reference}
          </p>
        </>
      ) : null}
    </div>
  );
}

export function DelegatedDecision({ question }: { question: DelegatedQuestionSummary }) {
  const gt = useGT();
  const { answeredBy, escalation } = question;
  return (
    <div className="space-y-1 rounded-md bg-muted/40 p-2 text-xs wrap-anywhere">
      <p className="font-medium">{question.question}</p>
      {answeredBy ? (
        <>
          <p>
            {answeredBy.type === "agent" ? gt`Delegator answered` : gt`User answered`}
            {question.resumed ? " · " + gt`Work resumed` : null}
          </p>
          {answeredBy.type === "agent" && answeredBy.rationale ? (
            <p>{answeredBy.rationale}</p>
          ) : null}
        </>
      ) : escalation === undefined ? (
        <p>{gt`Waiting for delegator`}</p>
      ) : (
        <DecisionDetails details={escalation} />
      )}
    </div>
  );
}
