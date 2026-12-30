import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { type AgentProfileReference, AgentProfileScope } from "@t3tools/contracts/agentProfile";
import { DEFAULT_HOME_DIRECTORY } from "@t3tools/shared/productIdentity";

import * as ServerConfig from "../config.ts";
import {
  type AgentProfileCatalog,
  type AgentProfileDefinition,
  type AgentProfileFile,
  buildAgentProfileCatalog,
  resolveAgentProfileReference,
} from "./agentProfile.core.ts";

export class AgentProfileReadError extends Schema.TaggedError<AgentProfileReadError>()(
  "AgentProfileReadError",
  { scope: AgentProfileScope, directory: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not read the ${this.scope} agent profiles in ${this.directory}.`;
  }
}

export class AgentProfileReferenceError extends Schema.TaggedError<AgentProfileReferenceError>()(
  "AgentProfileReferenceError",
  {
    reason: Schema.Literals(["not_found", "ambiguous", "invalid"]),
    problem: Schema.String,
  },
) {
  override get message(): string {
    return this.problem;
  }
}

export interface AgentProfileDirectories {
  readonly user: string;
  /** Null without a project. */
  readonly project: string | null;
}

export class AgentProfileService extends Context.Service<
  AgentProfileService,
  {
    /** `projectRoot` is the project's checkout, never a thread's worktree. */
    readonly list: (input: {
      readonly projectRoot: string | null;
    }) => Effect.Effect<
      AgentProfileCatalog & { readonly directories: AgentProfileDirectories },
      AgentProfileReadError
    >;
    readonly resolve: (input: {
      readonly projectRoot: string | null;
      readonly reference: AgentProfileReference;
    }) => Effect.Effect<AgentProfileDefinition, AgentProfileReadError | AgentProfileReferenceError>;
  }
>()("t3/agentProfile/AgentProfileService") {}

const PROFILE_DIRECTORY = "agents";

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;

  const directoriesFor = (projectRoot: string | null): AgentProfileDirectories => ({
    user: path.join(config.baseDir, PROFILE_DIRECTORY),
    project:
      projectRoot === null
        ? null
        : path.join(projectRoot, DEFAULT_HOME_DIRECTORY, PROFILE_DIRECTORY),
  });

  // An unreadable file stays in the catalog as a problem, so a reference to it fails closed.
  const readScope = Effect.fn("AgentProfileService.readScope")(function* (
    scope: AgentProfileScope,
    directory: string,
  ) {
    const names = yield* fileSystem.readDirectory(directory).pipe(
      Effect.catchTags({
        PlatformError: (error) =>
          error.reason._tag === "NotFound"
            ? Effect.succeed<ReadonlyArray<string>>([])
            : Effect.fail(new AgentProfileReadError({ scope, directory, cause: error })),
      }),
    );
    return yield* Effect.forEach(
      names.filter((name) => name.endsWith(".md")).toSorted(),
      (fileName) =>
        fileSystem.readFileString(path.join(directory, fileName)).pipe(
          Effect.map((content): AgentProfileFile => ({ scope, fileName, content })),
          Effect.orElseSucceed((): AgentProfileFile => ({ scope, fileName, content: null })),
        ),
    );
  });

  const list: AgentProfileService["Service"]["list"] = Effect.fn("AgentProfileService.list")(
    function* ({ projectRoot }) {
      const directories = directoriesFor(projectRoot);
      const files = [
        ...(yield* readScope("user", directories.user)),
        ...(directories.project === null ? [] : yield* readScope("project", directories.project)),
      ];
      return { directories, ...buildAgentProfileCatalog(files) };
    },
  );

  const resolve: AgentProfileService["Service"]["resolve"] = Effect.fn(
    "AgentProfileService.resolve",
  )(function* ({ projectRoot, reference }) {
    const resolved = resolveAgentProfileReference(yield* list({ projectRoot }), reference);
    if (Result.isFailure(resolved))
      return yield* new AgentProfileReferenceError({
        reason: resolved.failure.reason,
        problem: resolved.failure.message,
      });
    return resolved.success;
  });

  return AgentProfileService.of({ list, resolve });
});

export const layer = Layer.effect(AgentProfileService, make);
