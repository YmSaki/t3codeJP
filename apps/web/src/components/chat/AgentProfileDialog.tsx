import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { createProfileDialog } from "@t3tools/client-runtime/state/orchestration";
import type { ScopedAgentProfile } from "@t3tools/contracts/agentProfile";
import { CommandId, type EnvironmentId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { useContext, useState } from "react";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { UserRoundCheckIcon } from "lucide-react";
import { randomUUID } from "../../lib/utils";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";

export function AgentProfileDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectRoot: string;
  readonly draftKey: string;
  readonly runtimeMode: RuntimeMode;
  readonly readModel: () => ModelSelection;
}) {
  const navigate = useNavigate();
  const gt = useGT();
  const { environmentId, projectId, runtimeMode } = props;
  const registry = useContext(RegistryContext);
  const [dialog] = useState(() =>
    createProfileDialog(registry, orchestrationEnvironment, {
      environmentId,
      projectId,
      runtimeMode,
      draftKey: props.draftKey,
      creationSource: "web",
    }),
  );
  const { phase, profiles, problem, selected } = useAtomValue(dialog.state);
  const permitted = useAtomValue(
    orchestrationEnvironment.launchProfileThread.permissionAtom(environmentId),
  );
  if (!permitted) return null;
  const { close, open } = dialog;
  const select = (item: ScopedAgentProfile) =>
    dialog.select(item, props.readModel(), CommandId.make(randomUUID()));
  const start = async () => {
    const threadId = await dialog.start();
    if (!threadId) return;
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams({ environmentId, threadId }),
    });
  };
  const profile = selected?.preview.profile;
  const error =
    problem === "list"
      ? gt`Could not load profiles. Check the connection and permissions.`
      : problem === "preview"
        ? gt`Profile unavailable. Check the file and choose a supported Codex model.`
        : problem === "launch"
          ? gt`Could not confirm the launch. Check your threads before retrying or review the profile again.`
          : null;
  const scope = (value: ScopedAgentProfile) => (value.scope === "user" ? gt`User` : gt`Project`);
  const loading = phase === "loading";
  const starting = phase === "starting";

  return (
    <Dialog
      open={phase !== "closed"}
      onOpenChange={(next) => {
        if (!next) close();
      }}
    >
      <div className="flex justify-center">
        <Button size="sm" variant="ghost" onClick={() => void open()}>
          <UserRoundCheckIcon />
          {gt`New thread from profile`}
        </Button>
      </div>
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>
            {profile ? gt`Review agent profile` : gt`New thread from profile`}
          </DialogTitle>
          <DialogDescription>{gt`Create a separate, empty thread. Your draft stays here.`}</DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-3">
            <div className="break-all font-mono text-xs text-muted-foreground">
              {environmentId} · {props.projectRoot}
            </div>
            {error ? (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            ) : null}
            {loading ? (
              <p role="status">{gt`Loading…`}</p>
            ) : profile ? (
              <>
                <div>
                  <h3 className="text-base font-semibold">
                    {profile.name} · {scope(profile)}
                  </h3>
                  {profile.description ? (
                    <p className="break-words text-sm text-muted-foreground">
                      {profile.description}
                    </p>
                  ) : null}
                </div>
                <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
                  <dt>{gt`Model`}</dt>
                  <dd className="break-all">
                    {profile.driverKind} · {profile.modelSelection.instanceId} ·{" "}
                    {profile.modelSelection.model}
                  </dd>
                  {profile.modelSelection.options?.map(({ id, value }) => (
                    <div className="contents" key={id}>
                      <dt>{id}</dt>
                      <dd className="break-all">{String(value)}</dd>
                    </div>
                  ))}
                  <dt>{gt`Permissions`}</dt>
                  <dd>{runtimeMode}</dd>
                </dl>
                <div>
                  <h4 className="mb-1 text-sm font-medium">{gt`Instructions`}</h4>
                  <pre
                    tabIndex={0}
                    className="max-h-56 overflow-auto whitespace-pre-wrap rounded-lg border bg-muted/40 p-3 font-mono text-xs break-words"
                  >
                    {profile.instructions}
                  </pre>
                </div>
                <p className="text-xs text-muted-foreground">{gt`This thread keeps the instructions and model. Project and PM rules and permissions still apply.`}</p>
              </>
            ) : profiles.length === 0 && !error ? (
              <p>{gt`No valid profiles found. Add a Markdown file in agents/ under T3 home or .t3codejp/agents/ in this project.`}</p>
            ) : (
              profiles.map((item) => (
                <Button
                  variant="outline"
                  key={item.scope + ":" + item.name}
                  onClick={() => void select(item)}
                >
                  {item.name} · {scope(item)}
                </Button>
              ))
            )}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" disabled={starting} onClick={close}>{gt`Cancel`}</Button>
          {profile ? (
            <Button
              disabled={starting}
              onClick={() => void start()}
            >{gt`Confirm and create thread`}</Button>
          ) : null}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
