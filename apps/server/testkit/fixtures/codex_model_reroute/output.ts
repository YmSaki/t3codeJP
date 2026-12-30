import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts/orchestrationV2";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import { assertBaseProjection, projectionFor } from "../shared.ts";

export function assertCodexModelRerouteOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assertBaseProjection({
    result,
    transcript,
    runCount: 2,
    runStatuses: ["completed", "completed"],
  });
  const projection = projectionFor(result, transcript.scenario);
  const [first, second] = projection.providerTurns;
  // The reroute names the first turn only; without new settings the second turn's model is unknown.
  assert.deepEqual(first?.turnTokenUsage?.models, ["gpt-6-astra"]);
  assert.notProperty(second?.turnTokenUsage, "models");
  assert.strictEqual(first?.model, "gpt-6-astra");
  // The shell names the newest run, whose model went unreported, not the first run's reroute.
  const shell = result.shellSnapshot.threads.find((thread) => thread.id === projection.thread.id);
  assert.deepEqual(shell?.lastExecution, {
    providerInstanceId: projection.runs[1]!.providerInstanceId,
    driver: ProviderDriverKind.make("codex"),
    model: null,
    source: "run",
    runId: projection.runs.toSorted((left, right) => left.ordinal - right.ordinal)[1]!.id,
  });
}
