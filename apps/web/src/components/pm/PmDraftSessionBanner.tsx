import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { MetaProjectId, type EnvironmentId, type ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { BotIcon } from "lucide-react";

import type { PmDraftSession } from "~/pmBoard.logic";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { useMetaProject } from "~/state/metaProjects";
import { pmBoardEnvironment, usePmBoardActions, usePmRoleChangePending } from "~/state/pmBoard";
import type { ComposerBannerStackItem } from "../chat/ComposerBannerStack";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";

function StartStandardThreadButton(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly sendBusy: boolean;
}) {
  const gt = useGT();
  const actions = usePmBoardActions();
  const canSetRole = useAtomValue(pmBoardEnvironment.setRole.permissionAtom(props.environmentId));
  const busy = usePmRoleChangePending(props.environmentId, props.threadId);

  const startStandardThread = async () => {
    if (props.sendBusy) return;
    const result = await actions.setRole({
      environmentId: props.environmentId,
      threadId: props.threadId,
      role: "standard",
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Could not change thread role"),
          description: String(squashAtomCommandFailure(result)),
        }),
      );
    }
  };

  return (
    <Button
      size="xs"
      variant="ghost"
      disabled={!canSetRole || busy || props.sendBusy}
      onClick={() => void startStandardThread()}
    >
      {gt("Start a standard thread instead")}
    </Button>
  );
}

/**
 * Shown on an unsent draft whose first send starts a PM session. It reads the session the send
 * itself carries to the thread it starts, and the project and machine that send uses.
 */
export function usePmDraftSessionBanner(input: {
  readonly session: PmDraftSession | null;
  readonly project: EnvironmentProject | null;
  readonly environmentLabel: string | null;
  /** Auto balance picks the machine again as the draft sends. */
  readonly automaticEnvironment: boolean;
  /** A multiple-model send starts one PM thread per model. */
  readonly multipleModels: boolean;
  readonly sendBusy: boolean;
}): ComposerBannerStackItem | null {
  const gt = useGT();
  const workspaceEnvironmentId = usePrimaryEnvironmentId();
  const { session } = input;
  const metaProjectId = session?.metaProjectId ?? null;
  const workspace = useMetaProject(
    metaProjectId === null ? null : workspaceEnvironmentId,
    metaProjectId === null ? null : MetaProjectId.make(metaProjectId),
  ).data;
  if (session === null) return null;

  const project =
    input.project === null
      ? null
      : input.project.isScratch
        ? gt("No project")
        : input.project.title;
  const environment = input.environmentLabel;
  const description =
    project === null
      ? undefined
      : input.automaticEnvironment
        ? input.multipleModels
          ? gt("Starts one PM session per model in {project} on the machine auto balance picks", {
              project,
            })
          : gt("Starts in {project} on the machine auto balance picks", { project })
        : environment === null
          ? undefined
          : input.multipleModels
            ? gt("Starts one PM session per model in {project} on {environment}", {
                project,
                environment,
              })
            : gt("Starts in {project} on {environment}", { project, environment });
  return {
    id: "pm-draft-session",
    variant: "info",
    icon: <BotIcon />,
    title: workspace
      ? gt("PM session for {workspace}", { workspace: workspace.title })
      : gt("PM session"),
    description,
    actions: (
      <StartStandardThreadButton
        environmentId={session.record.environmentId}
        threadId={session.record.threadId}
        sendBusy={input.sendBusy}
      />
    ),
  };
}
