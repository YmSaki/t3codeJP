import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { describe, expect, it } from "vite-plus/test";

import {
  adoptPmWorkerProjectDefault,
  decidePmWorkerModelSelection,
} from "./pmWorkerModelSelection.core.ts";

const codex = ProviderInstanceId.make("codex");
const claude = ProviderInstanceId.make("claude");
const pmSelection: ModelSelection = {
  instanceId: codex,
  model: "gpt-5",
  options: [{ id: "effort", value: "high" }],
};
const claudeDefault: ModelSelection = {
  instanceId: claude,
  model: "claude-sonnet-4-5",
  options: [{ id: "effort", value: "max" }],
};
const needsClaudeDefault = {
  type: "needs-project-default",
  instanceId: claude,
  pmInstanceId: codex,
} as const;

describe("decidePmWorkerModelSelection", () => {
  it("inherits the PM selection only for the PM's own provider", () => {
    for (const providerInstanceId of [null, codex]) {
      expect(
        decidePmWorkerModelSelection({ pmSelection, providerInstanceId, model: null }),
      ).toEqual({ type: "selected", modelSelection: pmSelection });
    }
    expect(
      decidePmWorkerModelSelection({ pmSelection, providerInstanceId: claude, model: null }),
    ).toEqual(needsClaudeDefault);
  });

  it("uses an explicit model, keeping PM options only for the PM's exact model", () => {
    const cases = [
      [claude, "claude-opus-4-1", { instanceId: claude, model: "claude-opus-4-1" }],
      [null, "gpt-5-mini", { instanceId: codex, model: "gpt-5-mini" }],
      [codex, "gpt-5", pmSelection],
    ] as const;
    for (const [providerInstanceId, model, modelSelection] of cases) {
      expect(decidePmWorkerModelSelection({ pmSelection, providerInstanceId, model })).toEqual({
        type: "selected",
        modelSelection,
      });
    }
  });
});

describe("adoptPmWorkerProjectDefault", () => {
  it("adopts the target project's default only when it is on the requested provider", () => {
    expect(adoptPmWorkerProjectDefault(needsClaudeDefault, claudeDefault)).toEqual({
      type: "selected",
      modelSelection: claudeDefault,
    });

    const cases = [
      [null, "The target project has no default model."],
      [pmSelection, "The target project's default model is on codex."],
      [undefined, "The linked environment does not report the target project's default model."],
    ] as const;
    for (const [projectDefault, explanation] of cases) {
      const decision = adoptPmWorkerProjectDefault(needsClaudeDefault, projectDefault);
      expect(decision.type).toBe("rejected");
      if (decision.type !== "rejected") continue;
      expect(decision.reason).toContain(explanation);
      expect(decision.reason).toContain(
        "Pass a model for claude, or set the target project's default model to a claude model.",
      );
    }
  });
});
