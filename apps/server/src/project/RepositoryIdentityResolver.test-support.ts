import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { RepositoryIdentityResolver } from "./RepositoryIdentityResolver.ts";

export function layerRepositoryIdentityResolverStub(
  input: Pick<RepositoryIdentityResolver["Service"], "resolve">,
) {
  return Layer.succeed(RepositoryIdentityResolver, {
    resolve: input.resolve,
    resolveForProject: Effect.fn("RepositoryIdentityResolverStub.resolveForProject")(
      function* (cwd, options) {
        const repositoryIdentity = yield* input.resolve(cwd, options);
        return { repositoryIdentity, localRepository: null };
      },
    ),
  });
}
