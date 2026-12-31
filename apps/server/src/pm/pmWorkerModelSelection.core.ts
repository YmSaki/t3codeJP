import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";

type Selected = { readonly type: "selected"; readonly modelSelection: ModelSelection };
type NeedsProjectDefault = {
  readonly type: "needs-project-default";
  readonly instanceId: ProviderInstanceId;
  readonly pmInstanceId: ProviderInstanceId;
};

export const decidePmWorkerModelSelection = (input: {
  readonly pmSelection: ModelSelection;
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly model: string | null;
}): Selected | NeedsProjectDefault => {
  const { pmSelection, model } = input;
  const instanceId = input.providerInstanceId ?? pmSelection.instanceId;
  const isPmProvider = instanceId === pmSelection.instanceId;
  if (model !== null) {
    return {
      type: "selected",
      modelSelection:
        isPmProvider && model === pmSelection.model ? pmSelection : { instanceId, model },
    };
  }
  return isPmProvider
    ? { type: "selected", modelSelection: pmSelection }
    : { type: "needs-project-default", instanceId, pmInstanceId: pmSelection.instanceId };
};

/**
 * Never substitutes the PM's model: only a default on the requested provider is adopted.
 * `undefined` is a linked environment too old to report the default, which is refused.
 */
export const adoptPmWorkerProjectDefault = (
  request: NeedsProjectDefault,
  projectDefault: ModelSelection | null | undefined,
): Selected | { readonly type: "rejected"; readonly reason: string } => {
  const { instanceId } = request;
  if (projectDefault?.instanceId === instanceId) {
    return { type: "selected", modelSelection: projectDefault };
  }
  return {
    type: "rejected",
    reason: [
      `Worker provider ${instanceId} differs from the PM thread's ${request.pmInstanceId}, and no model was given.`,
      projectDefault === undefined
        ? "The linked environment does not report the target project's default model."
        : projectDefault === null
          ? "The target project has no default model."
          : `The target project's default model is on ${projectDefault.instanceId}.`,
      `Pass a model for ${instanceId}, or set the target project's default model to a ${instanceId} model.`,
    ].join(" "),
  };
};
