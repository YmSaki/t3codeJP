import {
  AgentProfileError,
  type AgentProfilePreview,
  type ScopedAgentProfile,
} from "@t3tools/contracts/agentProfile";
// oxlint-disable effecttsgo/node-builtin-import -- Persist a stable identity for accepted retries.
import * as NodeCrypto from "node:crypto";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { CommandId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import * as Option from "effect/Option";
import * as Project from "../project/ProjectService.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { resolveProjectProviderInstanceEnabled } from "@t3tools/contracts/settings";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { Project as ProjectRecord } from "@t3tools/contracts/project";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import type { AgentProfileReference } from "@t3tools/contracts/agentProfile";
import { supportsAgentProfile, agentProfileModelSelection } from "./agentProfile.core.ts";
import * as AgentProfileService from "./AgentProfileService.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { withWorkspaceModels } from "../provider/providerModels.core.ts";
import * as OrchestrationMcp from "../mcp/OrchestratorMcpService.ts";
/**
 * Resolves a profile from this environment's files and holds its provider to delegate_task's
 * bar: installed, healthy, signed in, with a V2 adapter, and on for the project.
 */
export const resolveAgentProfile = Effect.fn("ProjectHandlers.resolveAgentProfile")(function* (
  reference: AgentProfileReference,
  project: Pick<ProjectRecord, "id" | "workspaceRoot"> | null,
  fallback?: ModelSelection,
) {
  const definition = yield* AgentProfileService.AgentProfileService.pipe(
    Effect.flatMap((profiles) =>
      profiles.resolve({ projectRoot: project?.workspaceRoot ?? null, reference }),
    ),
    Effect.catchTags({
      AgentProfileReferenceError: (error) =>
        Effect.fail(
          new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
        ),
      AgentProfileReadError: (error) =>
        Effect.fail(
          new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
        ),
    }),
  );
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const settings = yield* ServerSettings.ServerSettingsService.pipe(
    Effect.flatMap((service) => service.getSettings),
    Effect.tapError((cause) =>
      Effect.logDebug("Could not read provider settings for an agent profile", { cause }),
    ),
    Effect.mapError(
      () =>
        new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "Could not read the provider settings.",
        }),
    ),
  );
  const capable = new Set(
    yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2.pipe(
      Effect.flatMap((adapters) => adapters.list()),
    ),
  );
  const target =
    definition.target.model === undefined && fallback
      ? {
          providerInstanceId: fallback.instanceId,
          model: fallback.model,
          ...(fallback.options ? { options: fallback.options } : {}),
        }
      : definition.target;
  const select = (providers: ReadonlyArray<ServerProvider>) => {
    const scoped = withWorkspaceModels(providers, project?.workspaceRoot);
    const selection = agentProfileModelSelection(target, scoped, (provider) =>
      OrchestrationMcp.providerConstraints(
        resolveProjectProviderInstanceEnabled(settings, project?.id ?? null, provider.instanceId)
          ? provider
          : { ...provider, enabled: false },
        capable.has(provider.instanceId),
      ),
    );
    return { scoped, selection };
  };
  let { scoped, selection } = select(yield* registry.getProviders);
  const named = target.providerInstanceId;
  // As delegation does: background agents miss foreground-only health probes, so re-probe once.
  if (Result.isFailure(selection) && named !== undefined)
    ({ scoped, selection } = select(yield* registry.refreshInstance(named)));
  if (Result.isFailure(selection))
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: `Profile ${definition.name} (${definition.scope}): ${selection.failure}`,
    });
  const modelSelection = selection.success;
  const provider =
    modelSelection &&
    scoped.find((candidate) => candidate.instanceId === modelSelection.instanceId);
  if (modelSelection !== undefined && provider)
    yield* OrchestrationMcp.validateModelOptions(
      provider,
      modelSelection.model,
      modelSelection.options,
    );
  return { definition, modelSelection, driverKind: provider?.driver };
});

const unavailable = (message: string) => new AgentProfileError({ message });

const projectForProfile = Effect.fn("AgentProfileLaunch.projectForProfile")(function* (
  projectId: ProjectId,
) {
  const projects = yield* Project.ProjectService;
  const project = yield* projects
    .getById(projectId)
    .pipe(Effect.mapError(() => unavailable("Could not read the project.")));
  if (Option.isNone(project)) return yield* unavailable("The project was not found.");
  return project.value;
});

export const listAgentProfiles = Effect.fn("AgentProfileLaunch.list")(function* (
  projectId: ProjectId,
) {
  const project = yield* projectForProfile(projectId);
  const service = yield* AgentProfileService.AgentProfileService;
  const { profiles } = yield* service
    .list({ projectRoot: project.workspaceRoot })
    .pipe(Effect.mapError(() => unavailable("Could not read agent profiles.")));
  return profiles.map(({ scope, name }) => ({ scope, name }));
});

interface ProfileLaunch {
  readonly commandId: CommandId;
  readonly projectId: ProjectId;
  readonly runtimeMode: RuntimeMode;
  readonly creationSource: "web" | "mobile";
  readonly modelSelection: ModelSelection;
}

const launchIdentity = (input: ProfileLaunch, preview: AgentProfilePreview) =>
  JSON.stringify([
    input.commandId,
    input.projectId,
    input.runtimeMode,
    input.creationSource,
    preview.environmentId,
    preview.revision,
    preview.profile.name,
    preview.profile.scope,
    preview.profile.driverKind,
    preview.profile.modelSelection.instanceId,
    preview.profile.modelSelection.model,
    preview.profile.modelSelection.options?.map(({ id, value }) => [id, value]),
  ]);

export const previewAgentProfile = Effect.fn("AgentProfileLaunch.preview")(function* (
  input: ProfileLaunch & {
    readonly reference: ScopedAgentProfile;
  },
) {
  const project = yield* projectForProfile(input.projectId);
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironmentIdentity)
    .getEnvironmentId;
  const { definition, modelSelection, driverKind } = yield* resolveAgentProfile(
    input.reference,
    project,
    input.modelSelection,
  ).pipe(Effect.mapError((error) => unavailable(error.message)));
  if (!driverKind || !supportsAgentProfile(driverKind) || !modelSelection)
    return yield* unavailable("This provider cannot receive agent profile instructions.");
  yield* OrchestrationMcp.requireWorkspaceModel(modelSelection, project.workspaceRoot).pipe(
    Effect.mapError((error) => unavailable(error.message)),
  );
  const service = yield* AgentProfileService.AgentProfileService;
  const preview = {
    environmentId,
    projectId: project.id,
    revision: definition.revision,
    profile: {
      name: definition.name,
      scope: definition.scope,
      version: 1 as const,
      ...(definition.description === undefined ? {} : { description: definition.description }),
      instructions: definition.instructions,
      driverKind,
      modelSelection,
    },
  } satisfies AgentProfilePreview;
  return { ...preview, revision: service.signPreview(launchIdentity(input, preview)) };
});

export const confirmAgentProfile = Effect.fn("AgentProfileLaunch.confirm")(function* (
  input: ProfileLaunch & {
    readonly confirmedProfile: AgentProfilePreview;
  },
  accepted = false,
) {
  const { confirmedProfile: confirmed } = input;
  if (
    confirmed.environmentId !==
      (yield* (yield* ServerEnvironment.ServerEnvironmentIdentity).getEnvironmentId) ||
    confirmed.projectId !== input.projectId ||
    !modelSelectionsEqual(confirmed.profile.modelSelection, input.modelSelection)
  )
    return yield* unavailable(
      "Confirm this profile and model for a new thread in the selected project.",
    );
  const launchFingerprint = NodeCrypto.createHash("sha256")
    .update(launchIdentity(input, confirmed))
    .digest("hex");
  // ThreadLaunchService checks the persisted fingerprint and snapshot on receipt replay.
  if (accepted) return { ...confirmed.profile, launchFingerprint };
  const current = yield* previewAgentProfile({ ...input, reference: confirmed.profile });
  const profile = current.profile;
  if (
    current.environmentId !== confirmed.environmentId ||
    current.revision !== confirmed.revision ||
    profile.scope !== confirmed.profile.scope ||
    profile.name !== confirmed.profile.name ||
    profile.description !== confirmed.profile.description ||
    profile.instructions !== confirmed.profile.instructions ||
    profile.driverKind !== confirmed.profile.driverKind ||
    !modelSelectionsEqual(profile.modelSelection, input.modelSelection)
  )
    return yield* unavailable(
      "The profile or model changed. Review it again before starting the thread.",
    );
  return { ...profile, launchFingerprint };
});
