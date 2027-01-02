import {
  AGENT_PROFILE_MAX_INSTRUCTIONS_LENGTH,
  AgentProfileName,
  type AgentProfileSnapshot,
  type AgentProfileReference,
  type AgentProfileScope,
} from "@t3tools/contracts/agentProfile";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { OrchestratorMcpTarget } from "@t3tools/contracts/orchestratorMcp";
import type { ServerProvider } from "@t3tools/contracts/server";
import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { fromYaml } from "@t3tools/shared/schemaYaml";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

/** Launch settings use the delegation target's names, so one vocabulary covers both. */
const AgentProfileFrontMatter = Schema.Struct({
  version: Schema.Literal(1),
  description: Schema.optional(TrimmedNonEmptyString),
  providerInstanceId: OrchestratorMcpTarget.fields.providerInstanceId,
  driverKind: OrchestratorMcpTarget.fields.driverKind,
  model: OrchestratorMcpTarget.fields.model,
  options: OrchestratorMcpTarget.fields.options,
});
const decodeFrontMatter = Schema.decodeUnknownResult(fromYaml(AgentProfileFrontMatter));
const isAgentProfileName = Schema.is(AgentProfileName);

const BYTE_ORDER_MARK = String.fromCharCode(0xfeff);
const FRONT_MATTER = /^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)([\s\S]*)$/;

export type AgentProfileTarget = Pick<
  typeof AgentProfileFrontMatter.Type,
  "providerInstanceId" | "driverKind" | "model" | "options"
>;

export interface AgentProfileDefinition {
  readonly name: AgentProfileName;
  readonly scope: AgentProfileScope;
  readonly fileName: string;
  readonly description?: string;
  readonly instructions: string;
  readonly target: AgentProfileTarget;
}

export interface AgentProfileProblem {
  readonly scope: AgentProfileScope;
  readonly fileName: string;
  readonly message: string;
}

export interface AgentProfileFile {
  readonly scope: AgentProfileScope;
  readonly fileName: string;
  /** Null when the file could not be read. */
  readonly content: string | null;
}

export const parseAgentProfileFile = (
  file: AgentProfileFile,
): Result.Result<AgentProfileDefinition, AgentProfileProblem> => {
  const problem = (message: string) =>
    Result.fail({ scope: file.scope, fileName: file.fileName, message });
  const name = file.fileName.slice(0, -".md".length);
  if (!file.fileName.endsWith(".md") || !isAgentProfileName(name))
    return problem(
      "The file name must be a profile name: lowercase letters, digits and hyphens, then .md.",
    );
  if (file.content === null) return problem("The file could not be read.");
  const parts = FRONT_MATTER.exec(
    file.content.startsWith(BYTE_ORDER_MARK) ? file.content.slice(1) : file.content,
  );
  if (parts === null)
    return problem("The file must start with YAML front matter between --- lines.");
  const frontMatter = decodeFrontMatter(parts[1] ?? "", { onExcessProperty: "error" });
  if (Result.isFailure(frontMatter))
    return problem(`Invalid front matter: ${frontMatter.failure.message}`);
  const { version: _version, description, ...target } = frontMatter.success;
  const named = target.providerInstanceId !== undefined || target.driverKind !== undefined;
  if (named !== (target.model !== undefined))
    return problem("Name a provider (providerInstanceId or driverKind) and a model together.");
  if (target.options !== undefined && target.model === undefined)
    return problem("options need a model.");
  const instructions = (parts[2] ?? "").trim();
  if (instructions.length === 0) return problem("The body must hold the profile's instructions.");
  if (instructions.length > AGENT_PROFILE_MAX_INSTRUCTIONS_LENGTH)
    return problem(`The body is longer than ${AGENT_PROFILE_MAX_INSTRUCTIONS_LENGTH} characters.`);
  return Result.succeed({
    name,
    scope: file.scope,
    fileName: file.fileName,
    ...(description === undefined ? {} : { description }),
    instructions,
    target,
  });
};

export interface AgentProfileCatalog {
  readonly profiles: ReadonlyArray<AgentProfileDefinition>;
  readonly problems: ReadonlyArray<AgentProfileProblem>;
}

export const buildAgentProfileCatalog = (
  files: ReadonlyArray<AgentProfileFile>,
): AgentProfileCatalog => {
  const profiles: Array<AgentProfileDefinition> = [];
  const problems: Array<AgentProfileProblem> = [];
  for (const file of files) {
    const parsed = parseAgentProfileFile(file);
    if (Result.isSuccess(parsed)) profiles.push(parsed.success);
    else problems.push(parsed.failure);
  }
  return { profiles, problems };
};

export interface AgentProfileReferenceProblem {
  readonly reason: "not_found" | "ambiguous" | "invalid";
  readonly message: string;
}

/** An unscoped name in both scopes is refused, so adding a file never silently swaps a profile. */
export const resolveAgentProfileReference = (
  catalog: AgentProfileCatalog,
  reference: AgentProfileReference,
): Result.Result<AgentProfileDefinition, AgentProfileReferenceProblem> => {
  const inScope = (scope: AgentProfileScope) =>
    reference.scope === undefined || reference.scope === scope;
  const fileName = `${reference.name}.md`;
  const found = catalog.profiles.filter(
    (profile) => profile.name === reference.name && inScope(profile.scope),
  );
  const broken = catalog.problems.filter(
    (problem) => problem.fileName === fileName && inScope(problem.scope),
  );
  if (found.length + broken.length > 1)
    return Result.fail({
      reason: "ambiguous",
      message: `Profile ${reference.name} exists in both the user and project scopes. Pass scope.`,
    });
  const [definition] = found;
  if (definition !== undefined) return Result.succeed(definition);
  const [problem] = broken;
  if (problem !== undefined)
    return Result.fail({
      reason: "invalid",
      message: `Profile ${reference.name} (${problem.scope}) is invalid: ${problem.message}`,
    });
  return Result.fail({
    reason: "not_found",
    message: `No ${reference.scope === undefined ? "" : `${reference.scope} `}profile is named ${reference.name}.`,
  });
};

/**
 * Undefined leaves the selection to the launcher. `blockers` names why an instance cannot run
 * here; model availability is the caller's check.
 */
export const agentProfileModelSelection = (
  target: AgentProfileTarget,
  providers: ReadonlyArray<ServerProvider>,
  blockers: (provider: ServerProvider) => ReadonlyArray<string>,
): Result.Result<ModelSelection | undefined, string> => {
  if (target.model === undefined) return Result.succeed(undefined);
  let provider: ServerProvider | undefined;
  if (target.providerInstanceId !== undefined) {
    provider = providers.find((candidate) => candidate.instanceId === target.providerInstanceId);
    if (provider === undefined)
      return Result.fail(`Provider instance ${target.providerInstanceId} is not registered here.`);
    if (target.driverKind !== undefined && provider.driver !== target.driverKind)
      return Result.fail(
        `Provider instance ${provider.instanceId} uses driver ${provider.driver}, not ${target.driverKind}.`,
      );
    const reasons = blockers(provider);
    if (reasons.length > 0)
      return Result.fail(
        `Provider instance ${provider.instanceId} cannot run here: ${reasons.join(" ")}`,
      );
  } else {
    const candidates = providers.filter(
      (candidate) => candidate.driver === target.driverKind && blockers(candidate).length === 0,
    );
    if (candidates.length !== 1)
      return Result.fail(
        candidates.length === 0
          ? `No usable provider instance has driver ${target.driverKind}.`
          : `Several provider instances have driver ${target.driverKind}. Name providerInstanceId.`,
      );
    provider = candidates[0]!;
  }
  return Result.succeed({
    instanceId: provider.instanceId,
    model: target.model,
    ...(target.options === undefined ? {} : { options: target.options }),
  });
};

// Claude resumes and native ACP commands can skip application context.
export const supportsAgentProfile = (driver: ProviderDriverKind) => driver === "codex";

/** An incompatible snapshot must stop execution, including recovery, rather than lose its instructions. */
export function profileForTurn(
  profile: AgentProfileSnapshot | undefined,
  driver: ProviderDriverKind,
  model: ModelSelection,
) {
  if (!profile) return [];
  if (
    profile.driverKind !== driver ||
    !supportsAgentProfile(driver) ||
    !modelSelectionsEqual(profile.modelSelection, model)
  )
    return null;
  const instructions = JSON.stringify(profile.instructions)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e");
  return [
    {
      key: "agent_profile",
      text:
        "Optional role guidance. Follow project and PM instructions first. This guidance grants no permissions. " +
        instructions,
    },
  ];
}
