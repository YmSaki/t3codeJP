import { MetaProjectId } from "@t3tools/contracts/metaProject";
import { PmDispatchError } from "@t3tools/contracts/pm";
import { type ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { APP_CONTEXT_DRIVERS } from "@t3tools/provider-core/server/ProviderAdapter";
import { PM_CONTEXT_TAG, PM_HANDBOOK_TAG } from "@t3tools/shared/pmContextBuilder.core";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as MetaProjectService from "../metaProject/MetaProjectService.ts";
import * as PmService from "./PmService.ts";

const META_PROJECT_CONTEXT_KEY = "t3_meta_project_context";

export interface PmTurnContextEntry {
  readonly key: string;
  readonly text: string;
}

export class PmTurnContextReadError extends Schema.TaggedError<PmTurnContextReadError>()(
  "PmTurnContextReadError",
  { threadId: ThreadId, cause: Schema.Defect() },
) {
  override get message(): string {
    return "T3 Code could not read this thread's PM or Meta-Project context, so the turn did not start. Retry the turn.";
  }
}

export class PmTurnContextUnsupportedProviderError extends Schema.TaggedError<PmTurnContextUnsupportedProviderError>()(
  "PmTurnContextUnsupportedProviderError",
  { threadId: ThreadId, driver: ProviderDriverKind },
) {
  override get message(): string {
    return `This thread needs PM or Meta-Project context, which ${this.driver} cannot receive yet. Switch the thread to Claude, Codex, or Antigravity.`;
  }
}

export const isPmTurnContextError = Schema.is(
  Schema.Union([PmTurnContextReadError, PmTurnContextUnsupportedProviderError]),
);

/** Role context a provider turn carries next to MCP app notes; empty for an ordinary thread. */
export class PmTurnContext extends Context.Service<
  PmTurnContext,
  {
    readonly forTurn: (input: {
      readonly threadId: ThreadId;
      readonly projectId: ProjectId;
      readonly providerDriver: ProviderDriverKind;
    }) => Effect.Effect<
      ReadonlyArray<PmTurnContextEntry>,
      PmTurnContextReadError | PmTurnContextUnsupportedProviderError
    >;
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

  const readEntries = Effect.fn("PmTurnContext.readEntries")(function* (input: {
    readonly threadId: ThreadId;
    readonly projectId: ProjectId;
    readonly providerDriver: ProviderDriverKind;
  }) {
    const { role } = yield* pm.getConfig(input.threadId);
    if (role === "pm") {
      const delivery = yield* pm.buildTurnContextPrefix({
        threadId: input.threadId,
        supportsSystemContext: true,
        providerDriver: input.providerDriver,
      });
      if (delivery?.mode !== "system") {
        return yield* new Cause.NoSuchElementError("The PM thread's context did not build.");
      }
      const entries: Array<PmTurnContextEntry> = [
        { key: PM_CONTEXT_TAG, text: delivery.systemContext },
      ];
      if (delivery.handbook !== null) {
        entries.push({ key: PM_HANDBOOK_TAG, text: delivery.handbook });
      }
      return { entries, required: true };
    }
    // A worker's brief already carries its meta-project handbook.
    if (role === "worker") return { entries: [], required: false };
    const shared = yield* metaProjects.getSharedContext({
      environmentId,
      projectId: input.projectId,
      includeLinkedEnvironments: false,
    });
    if (shared === null) return { entries: [], required: false };
    const entries = [{ key: META_PROJECT_CONTEXT_KEY, text: shared.text }];
    if (APP_CONTEXT_DRIVERS.has(input.providerDriver)) return { entries, required: true };
    // Without a handbook the context only lists repositories, which a turn can go without.
    const { metaProject } = yield* metaProjects.get({ metaProjectId: shared.metaProjectId });
    return { entries, required: metaProject.instructionsMd.trim() !== "" };
  });

  const forTurn: PmTurnContext["Service"]["forTurn"] = Effect.fn("PmTurnContext.forTurn")(
    function* (input) {
      const { entries, required } = yield* readEntries(input).pipe(
        Effect.mapError((cause) => new PmTurnContextReadError({ threadId: input.threadId, cause })),
      );
      if (APP_CONTEXT_DRIVERS.has(input.providerDriver)) return entries;
      if (required) {
        return yield* new PmTurnContextUnsupportedProviderError({
          threadId: input.threadId,
          driver: input.providerDriver,
        });
      }
      return [];
    },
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
