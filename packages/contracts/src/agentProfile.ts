import * as Schema from "effect/Schema";

import { ProviderDriverKind } from "./providerInstance.ts";
import { EnvironmentId, ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";

/** Every thread event carries the thread, so a snapshot's instructions stay bounded. */
export const AGENT_PROFILE_MAX_INSTRUCTIONS_LENGTH = 16_000;

/** `user` is the environment's T3 home; `project` is the project checkout, never a thread worktree. */
export const AgentProfileScope = Schema.Literals(["user", "project"]);
export type AgentProfileScope = typeof AgentProfileScope.Type;

/** A profile's name is its file name without `.md`. */
export const AgentProfileName = TrimmedNonEmptyString.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,63}$/),
);
export type AgentProfileName = typeof AgentProfileName.Type;

export const AgentProfileReference = Schema.Struct({
  name: AgentProfileName,
  scope: Schema.optional(
    AgentProfileScope.annotate({ description: "Required when both scopes have the name." }),
  ),
});
export type AgentProfileReference = typeof AgentProfileReference.Type;

/** What a thread launched from a profile keeps; later edits to the file never change it. */
const profileFields = {
  name: AgentProfileName,
  scope: AgentProfileScope,
  version: Schema.Literal(1),
  description: Schema.optional(TrimmedNonEmptyString),
  instructions: TrimmedNonEmptyString.check(
    Schema.isMaxLength(AGENT_PROFILE_MAX_INSTRUCTIONS_LENGTH),
  ),
  /** The selection the thread started with, after any explicit launch override. */
  modelSelection: ModelSelection,
};
export const AgentProfileSnapshot = Schema.Struct({
  ...profileFields,
  driverKind: Schema.optional(ProviderDriverKind),
  launchFingerprint: Schema.optional(TrimmedNonEmptyString),
});
export type AgentProfileSnapshot = typeof AgentProfileSnapshot.Type;

export const ScopedAgentProfile = Schema.Struct({
  name: AgentProfileName,
  scope: AgentProfileScope,
});
export type ScopedAgentProfile = typeof ScopedAgentProfile.Type;

export const AgentProfilePreview = Schema.Struct({
  environmentId: EnvironmentId,
  projectId: ProjectId,
  revision: TrimmedNonEmptyString,
  profile: Schema.Struct({ ...profileFields, driverKind: ProviderDriverKind }),
});
export type AgentProfilePreview = typeof AgentProfilePreview.Type;

export class AgentProfileError extends Schema.TaggedError<AgentProfileError>()(
  "AgentProfileError",
  {
    message: Schema.String,
  },
) {}
