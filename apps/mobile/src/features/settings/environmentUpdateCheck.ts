import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import {
  errorDisplayMessage,
  MarkedText,
  messageFromError,
  translatableMessage,
} from "@t3tools/client-runtime/errors";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { type M, msg } from "gt-react-native";

import { findEnvironmentUpdate } from "./environment-maintenance";

export interface EnvironmentReleaseCheck {
  readonly fromVersion: string;
  readonly targetVersion: string | null;
}

export class EnvironmentUpdateCheckError extends Schema.TaggedError<EnvironmentUpdateCheckError>()(
  "EnvironmentUpdateCheckError",
  {
    message: Schema.String,
    i18nMessage: Schema.optionalKey(MarkedText),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const asError = (cause: unknown) =>
  new EnvironmentUpdateCheckError({
    ...(cause instanceof Error
      ? messageFromError(cause)
      : translatableMessage(msg("Could not check for updates."))),
    cause,
  });

/**
 * Looks up the newest T3CodeJP release for one environment. The atom is not
 * kept alive, so leaving the screen interrupts the lookup and aborts its fetch.
 * The argument reads the server version, which an outdated server only
 * reports through a separate description request.
 */
export const environmentReleaseCheckAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.fn(
    (
      readEnvironment: () => Promise<
        Pick<ExecutionEnvironmentDescriptor, "serverVersion" | "platform" | "capabilities">
      >,
    ) =>
      Effect.gen(function* () {
        const environment = yield* Effect.tryPromise({ try: readEnvironment, catch: asError });
        const fromVersion = environment.serverVersion;
        const targetVersion = yield* Effect.tryPromise({
          try: (signal) =>
            findEnvironmentUpdate(
              fromVersion,
              environment.platform,
              environment.capabilities,
              signal,
            ),
          catch: asError,
        }).pipe(
          Effect.timeoutOrElse({
            duration: "20 seconds",
            orElse: () =>
              Effect.fail(
                new EnvironmentUpdateCheckError({
                  ...translatableMessage(msg("Checking for updates timed out. Try again.")),
                }),
              ),
          }),
        );
        return { fromVersion, targetVersion } satisfies EnvironmentReleaseCheck;
      }),
  ).pipe(Atom.withLabel(`mobile:environment-release-check:${environmentId}`)),
);

export function releaseCheckValue(
  result: AsyncResult.AsyncResult<EnvironmentReleaseCheck, Error>,
): EnvironmentReleaseCheck | null {
  return AsyncResult.getOrElse(result, () => null);
}

export function releaseCheckError(
  result: AsyncResult.AsyncResult<EnvironmentReleaseCheck, Error>,
  m: M,
): string | null {
  if (!AsyncResult.isFailure(result) || result.waiting) return null;
  return errorDisplayMessage(Option.getOrNull(AsyncResult.error(result)), m);
}
