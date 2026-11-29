import {
  MetaProjectId,
  PmDispatchError,
  type ProjectId,
  type ProviderDriverKind,
  type ThreadId,
} from "@t3tools/contracts";
import { PM_CONTEXT_TAG } from "@t3tools/shared/pmContextBuilder.core";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as MetaProjectService from "../metaProject/MetaProjectService.ts";
import * as PmService from "./PmService.ts";

const META_PROJECT_CONTEXT_KEY = "t3_meta_project_context";

export interface PmTurnContextEntry {
  readonly key: string;
  readonly text: string;
}

/** Role context a provider turn carries next to MCP app notes; empty for an ordinary thread. */
export class PmTurnContext extends Context.Service<
  PmTurnContext,
  {
    readonly forTurn: (input: {
      readonly threadId: ThreadId;
      readonly projectId: ProjectId;
      readonly providerDriver: ProviderDriverKind;
    }) => Effect.Effect<ReadonlyArray<PmTurnContextEntry>>;
  }
>()("t3/pm/PmTurnContext") {}

// A meta-project deleted since the PM thread was linked reads as none, as an unlinked thread does.
export const makeMetaProjectResolver =
  (
    metaProjects: Pick<MetaProjectService.MetaProjectService["Service"], "get">,
  ): PmService.PmMetaProjectResolver =>
  (metaProjectId) =>
    metaProjects.get({ metaProjectId: MetaProjectId.make(metaProjectId) }).pipe(
      Effect.map(({ metaProject }) => ({
        id: metaProject.id,
        name: metaProject.title,
        handbookMarkdown: metaProject.instructionsMd,
        members: metaProject.members.map((member) => ({
          environmentId: member.environmentId,
          projectId: member.projectId,
          role: member.role,
          name: member.label ?? member.projectId,
        })),
      })),
      Effect.catchIf(
        (error) => error.reason === "not_found",
        () => Effect.succeed(null),
      ),
      Effect.mapError((cause) => new PmDispatchError({ cause })),
    );

const make = Effect.gen(function* () {
  const metaProjects = yield* MetaProjectService.MetaProjectService;
  const environmentId = yield* ServerEnvironment.ServerEnvironment.pipe(
    Effect.flatMap((environment) => environment.getEnvironmentId),
  );
  // Read-only: this instance builds context and never launches or stops workers.
  const pm = yield* PmService.make({ resolveMetaProject: makeMetaProjectResolver(metaProjects) });

  const forTurn: PmTurnContext["Service"]["forTurn"] = Effect.fn("PmTurnContext.forTurn")(
    function* (input) {
      const { role } = yield* pm.getConfig(input.threadId);
      if (role === "pm") {
        const delivery = yield* pm.buildTurnContextPrefix({
          threadId: input.threadId,
          supportsSystemContext: true,
          providerDriver: input.providerDriver,
        });
        return delivery?.mode === "system"
          ? [{ key: PM_CONTEXT_TAG, text: delivery.systemContext }]
          : [];
      }
      // A worker's brief already carries its meta-project handbook.
      if (role === "worker") return [];
      const shared = yield* metaProjects.getSharedContext({
        environmentId,
        projectId: input.projectId,
        includeLinkedEnvironments: false,
      });
      return shared === null ? [] : [{ key: META_PROJECT_CONTEXT_KEY, text: shared.text }];
    },
    (effect, input) =>
      effect.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Failed to read PM turn context; the turn starts without it.", {
            threadId: input.threadId,
            cause,
          }).pipe(Effect.as([])),
        ),
      ),
  );

  return PmTurnContext.of({ forTurn });
});

export const layer = Layer.effect(PmTurnContext, make);

export const layerEmpty = Layer.succeed(
  PmTurnContext,
  PmTurnContext.of({
    forTurn: Effect.fn("PmTurnContext.forTurn")(function () {
      return Effect.succeed([]);
    }),
  }),
);
