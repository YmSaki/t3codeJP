import { OrchestrationV2ThreadLastExecution } from "@t3tools/contracts/orchestrationV2";
import { PositiveInt, ProviderTurnId, type RunId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";

/** The projection column: the wire summary plus the order key that keeps late reports out. */
export const StoredThreadLastExecution = Schema.Struct({
  ...OrchestrationV2ThreadLastExecution.fields,
  runOrdinal: Schema.optional(PositiveInt),
  attemptOrdinal: Schema.optional(PositiveInt),
  providerTurnId: Schema.optional(ProviderTurnId),
  providerTurnOrdinal: Schema.optional(PositiveInt),
});
export type StoredThreadLastExecution = typeof StoredThreadLastExecution.Type;

export interface ProviderTurnExecutionReport {
  readonly providerInstanceId: StoredThreadLastExecution["providerInstanceId"];
  readonly driver: StoredThreadLastExecution["driver"];
  readonly model: string | undefined;
  readonly runId: RunId;
  readonly runOrdinal: number;
  readonly attemptOrdinal: number;
  readonly providerTurnId: ProviderTurnId;
  readonly providerTurnOrdinal: number;
}

function compareOrder(
  report: ProviderTurnExecutionReport,
  stored: StoredThreadLastExecution,
): number {
  return (
    report.runOrdinal - (stored.runOrdinal ?? 0) ||
    report.attemptOrdinal - (stored.attemptOrdinal ?? 0) ||
    report.providerTurnOrdinal - (stored.providerTurnOrdinal ?? 0)
  );
}

/**
 * The summary after a started root provider turn reports, or null when it stays as stored.
 * Any run outranks an import; an older run's late report never overwrites a newer one.
 */
export function nextThreadLastExecution(
  stored: StoredThreadLastExecution | null,
  report: ProviderTurnExecutionReport,
): StoredThreadLastExecution | null {
  const fromRun = stored !== null && stored.source === "run" ? stored : null;
  if (fromRun !== null && compareOrder(report, fromRun) < 0) return null;
  const sameTurn = fromRun !== null && fromRun.providerTurnId === report.providerTurnId;
  // A later frame of the same turn may omit the model it already reported.
  const model = report.model ?? (sameTurn ? fromRun.model : null);
  const next: StoredThreadLastExecution = {
    providerInstanceId: report.providerInstanceId,
    driver: report.driver,
    model,
    source: "run",
    runId: report.runId,
    runOrdinal: report.runOrdinal,
    attemptOrdinal: report.attemptOrdinal,
    providerTurnId: report.providerTurnId,
    providerTurnOrdinal: report.providerTurnOrdinal,
  };
  return fromRun !== null &&
    sameTurn &&
    fromRun.model === next.model &&
    fromRun.providerInstanceId === next.providerInstanceId &&
    fromRun.driver === next.driver
    ? null
    : next;
}

/**
 * The summary clients see. A run summary must name the thread's newest started run and an
 * import summary needs no started run; otherwise a build that did not record the newer run
 * wrote history this column missed, so the model is unknown.
 */
export function presentThreadLastExecution(
  stored: StoredThreadLastExecution | null,
  latestStartedRunId: RunId | null,
): OrchestrationV2ThreadLastExecution | undefined {
  if (stored === null) return undefined;
  const matches =
    stored.source === "run" ? stored.runId === latestStartedRunId : latestStartedRunId === null;
  if (!matches) return undefined;
  return {
    providerInstanceId: stored.providerInstanceId,
    driver: stored.driver,
    model: stored.model,
    source: stored.source,
    ...(stored.runId === undefined ? {} : { runId: stored.runId }),
  };
}
