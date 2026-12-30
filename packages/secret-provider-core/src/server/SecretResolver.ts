// Reads secrets that settings point at through a configured secret provider. Each read, including
// a failed one, is held so rebuilds never re-prompt an unlock: until `invalidate` (the Settings
// refresh), a `fresh` read, settings no longer using the reference, or an optional TTL counted
// from the provider's answer.
import type { SecretReference } from "@t3tools/contracts/secretReference";
import type { ServerSettings } from "@t3tools/contracts/settings";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import type { SecretProviderDriver, SecretProviderDriverServices } from "./driver.ts";

export class SecretResolver extends Context.Service<
  SecretResolver,
  {
    /**
     * Values in input order; `undefined` marks a reference that could not be read. `fresh` asks the
     * provider again and returns what it answered, but an unreadable or empty answer does not
     * replace a value that is already held.
     */
    readonly read: (
      references: ReadonlyArray<SecretReference>,
      options?: { readonly fresh?: boolean },
    ) => Effect.Effect<ReadonlyArray<string | undefined>>;
    /** Forgets the given references, or every reference, so the next read asks the provider again. */
    readonly invalidate: (references?: ReadonlyArray<SecretReference>) => Effect.Effect<void>;
    /** The name the user gave a secret provider, or its id when it has none or is gone. */
    readonly label: (provider: SecretReference["provider"]) => Effect.Effect<string>;
  }
>()("@t3tools/secret-provider-core/server/SecretResolver") {}

const cacheKey = (reference: SecretReference) =>
  `${reference.provider}\u0000${reference.reference}`;

interface CachedSecret {
  // A provider whose config changed, such as another account, reads again.
  readonly config: string;
  readonly value: string | undefined;
  readonly answeredAt: number;
}

const decodeConfigWith = Schema.decodeUnknownOption<Schema.Codec<unknown, unknown>>;

interface ReadablePlan {
  readonly driver: SecretProviderDriver;
  readonly config: unknown;
  readonly configKey: string;
}

export const make = Effect.fn("SecretResolver.make")(function* (options: {
  readonly drivers: ReadonlyArray<SecretProviderDriver>;
  readonly secretProviders: Effect.Effect<ServerSettings["secretProviders"]>;
  /** How long a read is held. Without one, a read is held until it is invalidated. */
  readonly ttl?: Duration.Duration | undefined;
  /** Each time the references still in use change; every other held read is forgotten. */
  readonly referenced?: Stream.Stream<ReadonlyArray<SecretReference>> | undefined;
}) {
  const ttlMillis = options.ttl === undefined ? undefined : Duration.toMillis(options.ttl);
  const context = yield* Effect.context<SecretProviderDriverServices>();
  const driversByKind = new Map(
    options.drivers.map((driver) => [
      driver.kind,
      { driver, decodeConfig: decodeConfigWith(driver.definition.configSchema) },
    ]),
  );
  const cache = new Map<string, CachedSecret>();
  const semaphore = yield* Semaphore.make(1);

  // Only a provider this build can read is cached; anything else fails fast and is checked again
  // on the next read.
  const planFor = (
    providers: ServerSettings["secretProviders"],
    reference: SecretReference,
  ): ReadablePlan | undefined => {
    const provider = providers[reference.provider];
    const entry = provider === undefined ? undefined : driversByKind.get(provider.kind);
    if (provider === undefined || entry === undefined) return undefined;
    const { driver, decodeConfig } = entry;
    if (!driver.definition.isReference(reference.reference)) return undefined;
    const config = decodeConfig(provider.config);
    return Option.isNone(config)
      ? undefined
      : { driver, config: config.value, configKey: JSON.stringify(config.value) };
  };

  // An expired read counts as never made, so it is neither answered nor kept over a failed read.
  const isCached = (reference: SecretReference, plan: ReadablePlan, now: number) => {
    const cached = cache.get(cacheKey(reference));
    return (
      cached?.config === plan.configKey &&
      (ttlMillis === undefined || now - cached.answeredAt < ttlMillis)
    );
  };

  const answer = (
    references: ReadonlyArray<SecretReference>,
    plans: ReadonlyArray<ReadablePlan | undefined>,
    now: number,
    answered: ReadonlyMap<string, string | undefined> = new Map(),
  ) =>
    references.map((reference, index) => {
      const key = cacheKey(reference);
      if (answered.has(key)) return answered.get(key);
      const plan = plans[index];
      return plan !== undefined && isCached(reference, plan, now)
        ? cache.get(key)?.value
        : undefined;
    });

  // Cache hits answer without the lock, so a read waiting on an unlock never stalls a cached one.
  const read: SecretResolver["Service"]["read"] = Effect.fn("SecretResolver.read")(function* (
    references,
    readOptions,
  ) {
    const fresh = readOptions?.fresh === true;
    const isMissingFor =
      (plans: ReadonlyArray<ReadablePlan | undefined>, now: number) =>
      (reference: SecretReference, index: number) => {
        const plan = plans[index];
        return plan !== undefined && (fresh || !isCached(reference, plan, now));
      };
    const initialProviders = yield* options.secretProviders;
    const initialPlans = references.map((reference) => planFor(initialProviders, reference));
    const requestedAt = yield* Clock.currentTimeMillis;
    if (!references.some(isMissingFor(initialPlans, requestedAt)))
      return answer(references, initialPlans, requestedAt);

    return yield* semaphore.withPermits(1)(
      Effect.gen(function* () {
        const providers = yield* options.secretProviders;
        const plans = references.map((reference) => planFor(providers, reference));

        const now = yield* Clock.currentTimeMillis;
        const isMissing = isMissingFor(plans, now);
        const wanted = new Map<
          string,
          {
            readonly plan: ReadablePlan;
            readonly byReference: Map<string, SecretReference>;
          }
        >();
        references.forEach((reference, index) => {
          const plan = plans[index];
          if (plan === undefined || !isMissing(reference, index)) return;
          const group = wanted.get(reference.provider) ?? { plan, byReference: new Map() };
          group.byReference.set(reference.reference, reference);
          wanted.set(reference.provider, group);
        });
        const answered = new Map<string, string | undefined>();
        for (const { plan, byReference } of wanted.values()) {
          const values = yield* plan.driver.read(plan.config, [...byReference.keys()]);
          // A TTL runs from the answer, so a slow unlock does not hand back an already-stale read.
          const answeredAt = yield* Clock.currentTimeMillis;
          [...byReference.values()].forEach((reference, index) => {
            const value = values[index];
            const readable = value !== undefined && value.trim() !== "";
            answered.set(cacheKey(reference), value);
            if (!fresh || readable || !isCached(reference, plan, now)) {
              cache.set(cacheKey(reference), { config: plan.configKey, value, answeredAt });
            }
          });
        }
        return answer(references, plans, now, answered);
      }),
    );
  }, Effect.provideContext(context));

  const invalidate: SecretResolver["Service"]["invalidate"] = (references) =>
    semaphore.withPermits(1)(
      Effect.sync(() => {
        if (references === undefined) cache.clear();
        else for (const reference of references) cache.delete(cacheKey(reference));
      }),
    );

  if (options.referenced !== undefined) {
    yield* Stream.runForEach(options.referenced, (references) =>
      semaphore.withPermits(1)(
        Effect.sync(() => {
          const kept = new Set(references.map(cacheKey));
          for (const key of cache.keys()) if (!kept.has(key)) cache.delete(key);
        }),
      ),
    ).pipe(Effect.forkScoped);
  }

  const label: SecretResolver["Service"]["label"] = (provider) =>
    options.secretProviders.pipe(
      Effect.map(
        (providers) =>
          (Object.hasOwn(providers, provider) ? providers[provider]?.label.trim() : undefined) ||
          provider,
      ),
    );

  return SecretResolver.of({ read, invalidate, label });
});

export const layer = (options: Parameters<typeof make>[0]) =>
  Layer.effect(SecretResolver, make(options));
