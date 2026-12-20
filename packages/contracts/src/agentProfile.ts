import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";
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
export const AgentProfileSnapshot = Schema.Struct({
  name: AgentProfileName,
  scope: AgentProfileScope,
  version: Schema.Literal(1),
  description: Schema.optional(TrimmedNonEmptyString),
  instructions: TrimmedNonEmptyString.check(
    Schema.isMaxLength(AGENT_PROFILE_MAX_INSTRUCTIONS_LENGTH),
  ),
  /** The selection the thread started with, after any explicit launch override. */
  modelSelection: ModelSelection,
});
export type AgentProfileSnapshot = typeof AgentProfileSnapshot.Type;
