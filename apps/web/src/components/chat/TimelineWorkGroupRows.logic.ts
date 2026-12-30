import { formatWholeSecondsDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { type M, mSource } from "gt-react";

export function formatWorkingTimerNow(
  startIso: string,
  serverNowMs: number,
  m: M = mSource,
): string {
  const startedAtMs = Date.parse(startIso);
  return formatWholeSecondsDuration(serverNowMs - startedAtMs, m);
}
