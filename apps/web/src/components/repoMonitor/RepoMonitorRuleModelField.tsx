import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { pickModelSelection } from "@t3tools/shared/model";
import { useGT } from "gt-react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { SettingResetButton } from "../settings/settingsLayout";
import { Label } from "../ui/label";

/** A rule's own model. Unset stays unset: the server resolves the project default at launch. */
export function RepoMonitorRuleModelField(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly value: ModelSelection | null;
  readonly projectDefault: ModelSelection | null | undefined;
  /** False where the server would drop the field. */
  readonly editable: boolean;
  readonly onChange: (value: ModelSelection | null) => void;
}) {
  const gt = useGT();
  const settings = useEnvironmentSettings(props.environmentId);
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(props.environmentId)) ??
    EMPTY_SERVER_PROVIDERS;
  const instanceEntries = providerInstanceEntriesFor(providers, settings, props.projectId);
  const shown = props.value ?? props.projectDefault ?? null;
  const instanceId = shown?.instanceId ?? instanceEntries[0]?.instanceId;
  if (instanceId === undefined) return null;
  const model = shown?.model ?? "";

  return (
    <div className="space-y-1.5">
      <Label>{gt`Model`}</Label>
      <div className="flex items-center gap-1.5">
        <ProviderModelPicker
          environmentId={props.environmentId}
          activeInstanceId={instanceId}
          model={model}
          lockedProvider={null}
          instanceEntries={instanceEntries}
          modelOptionsByInstance={getCustomModelOptionsByInstance(
            settings,
            providers,
            instanceId,
            model,
          )}
          isComposerOwned={false}
          disabled={!props.editable}
          {...(props.value === null ? { triggerLabel: gt`Workspace default` } : {})}
          onInstanceModelChange={(nextInstanceId, nextModel) =>
            props.onChange(pickModelSelection(props.value, nextInstanceId, nextModel))
          }
        />
        {props.value !== null && props.editable ? (
          <SettingResetButton
            ariaLabel={gt`Use the workspace default model`}
            onClick={() => props.onChange(null)}
          />
        ) : null}
      </div>
    </div>
  );
}
