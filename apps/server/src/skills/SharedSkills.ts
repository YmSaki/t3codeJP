import type { ServerProvider, ServerProviderSkill } from "@t3tools/contracts";
import { SKILL_MENTION_PATTERN } from "@t3tools/shared/composerInlineTokens";
import { matchInlineSkills } from "@t3tools/shared/inlineSkills";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import { ServerConfig } from "../config.ts";
import { FRONTMATTER_PATTERN, parseSkillFrontmatter } from "../provider/Drivers/ClaudeSkills.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";

/** The scope of skills in T3 home's shared folder; clients badge them as shared. */
export const SHARED_SKILL_SCOPE = "t3";

const isMentionableName = (name: string) => {
  const [mention] = `$${name}`.matchAll(SKILL_MENTION_PATTERN);
  return mention?.[2] === name && !name.includes(":");
};

const mergeSkills = (
  native: ReadonlyArray<ServerProviderSkill>,
  shared: ReadonlyArray<ServerProviderSkill>,
): ReadonlyArray<ServerProviderSkill> => {
  const names = new Set(native.map((skill) => skill.name));
  const added = shared.filter((skill) => !names.has(skill.name));
  return added.length === 0 ? native : [...native, ...added];
};

/** Lists shared skills under every provider, behind any native skill with the same name. */
export const withSharedSkills = (
  providers: ReadonlyArray<ServerProvider>,
  shared: ReadonlyArray<ServerProviderSkill>,
): ReadonlyArray<ServerProvider> =>
  shared.length === 0
    ? providers
    : providers.map((provider) => ({
        ...provider,
        skills: mergeSkills(provider.skills, shared),
        ...(provider.workspaceSnapshots === undefined
          ? {}
          : {
              workspaceSnapshots: provider.workspaceSnapshots.map((snapshot) => ({
                ...snapshot,
                skills: mergeSkills(snapshot.skills, shared),
              })),
            }),
      }));

/**
 * Providers can't load T3's folder themselves, so a mention of a shared skill carries the
 * skill's instructions in the message, the same way for every provider.
 */
const appendSharedSkillInstructions = (
  text: string,
  skills: ReadonlyArray<{ readonly name: string; readonly contents: string }>,
): string => {
  if (skills.length === 0) return text;
  const blocks = skills.map(
    (skill) =>
      `<skill name="${skill.name}">\n${skill.contents.replace(FRONTMATTER_PATTERN, "").trim()}\n</skill>`,
  );
  return `${text}\n\nThe user invoked these skills. Follow their instructions:\n\n${blocks.join("\n\n")}`;
};

/** Expands the shared skills `text` mentions, from the skills listed for this provider. */
export const inlineSharedSkills = Effect.fn("SharedSkills.inlineSharedSkills")(function* (
  text: string,
  available: ReadonlyArray<ServerProviderSkill>,
) {
  const shared = available.filter((skill) => skill.scope === SHARED_SKILL_SCOPE);
  if (shared.length === 0) return text;
  const mentions = Array.from(matchInlineSkills(text, shared));
  if (mentions.length === 0) return text;
  const fileSystem = yield* FileSystem.FileSystem;
  const invoked = new Map<string, ServerProviderSkill>();
  for (const mention of mentions) invoked.set(mention.skill.name, mention.skill);
  const contents = yield* Effect.forEach(invoked.values(), (skill) =>
    fileSystem.readFileString(skill.path).pipe(
      Effect.map((value) => ({ name: skill.name, contents: value })),
      Effect.catch((cause) =>
        Effect.logWarning("Could not read a shared skill.", { path: skill.path, cause }).pipe(
          Effect.as(undefined),
        ),
      ),
    ),
  );
  const read = contents.filter((skill) => skill !== undefined);
  const readNames = new Set(read.map((skill) => skill.name));
  const plain = mentions.reduceRight(
    (result, mention) =>
      readNames.has(mention.skill.name)
        ? result.slice(0, mention.start) + mention.skill.name + result.slice(mention.end)
        : result,
    text,
  );
  return appendSharedSkillInstructions(plain, read);
});

export class SharedSkills extends Context.Service<
  SharedSkills,
  {
    readonly skills: Effect.Effect<ReadonlyArray<ServerProviderSkill>>;
    readonly changes: Stream.Stream<void>;
  }
>()("t3/skills/SharedSkills") {}

export const layer = Layer.effect(
  SharedSkills,
  Effect.gen(function* () {
    const { sharedSkillsDir } = yield* ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const readSkill = Effect.fn("SharedSkills.readSkill")(function* (entry: string) {
      const name = entry.trim();
      if (!isMentionableName(name)) return undefined;
      const skillPath = path.join(sharedSkillsDir, entry, "SKILL.md");
      const contents = yield* fileSystem
        .readFileString(skillPath)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (contents === undefined) return undefined;
      const frontmatter = parseSkillFrontmatter(contents);
      if (frontmatter.kind === "malformed") return undefined;
      return {
        name,
        path: skillPath,
        scope: SHARED_SKILL_SCOPE,
        enabled: true,
        ...(frontmatter.kind === "parsed" && frontmatter.description
          ? { description: frontmatter.description }
          : {}),
      } satisfies ServerProviderSkill;
    });

    const scan = fileSystem.readDirectory(sharedSkillsDir).pipe(
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
      Effect.flatMap((entries) => Effect.forEach(entries.toSorted(), readSkill)),
      Effect.map((skills) => skills.filter((skill) => skill !== undefined)),
    );

    yield* fileSystem
      .makeDirectory(sharedSkillsDir, { recursive: true })
      .pipe(Effect.ignoreCause({ log: true }));
    const current = yield* Ref.make(yield* scan);
    const changes = yield* Effect.acquireRelease(PubSub.unbounded<void>(), PubSub.shutdown);
    const rescan = Effect.gen(function* () {
      const next = yield* scan;
      const changed = yield* Ref.modify(current, (previous) =>
        Equal.equals(previous, next) ? [false, previous] : [true, next],
      );
      if (changed) yield* PubSub.publish(changes, undefined);
    });

    yield* fileSystem.watch(sharedSkillsDir, { recursive: true }).pipe(
      // A save emits several events, and fs.watch can fire before content is flushed.
      Stream.debounce(Duration.millis(100)),
      Stream.runForEach(() => rescan),
      Effect.ignoreCause({ log: true }),
      Effect.forkScoped,
    );

    return {
      skills: Ref.get(current),
      get changes() {
        return Stream.fromPubSub(changes);
      },
    };
  }),
);

/** The provider registry with shared skills listed under every provider. */
export const layerProviderRegistry = Layer.effect(
  ProviderRegistry,
  Effect.gen(function* () {
    const registry = yield* ProviderRegistry;
    const sharedSkills = yield* SharedSkills;
    const decorate = (providers: ReadonlyArray<ServerProvider>) =>
      Effect.map(sharedSkills.skills, (shared) => withSharedSkills(providers, shared));
    return {
      ...registry,
      getProviders: Effect.flatMap(registry.getProviders, decorate),
      refresh: (provider) => Effect.flatMap(registry.refresh(provider), decorate),
      refreshInstance: (instanceId) =>
        Effect.flatMap(registry.refreshInstance(instanceId), decorate),
      reloadSecretsAndRefresh: (instanceId) =>
        Effect.flatMap(registry.reloadSecretsAndRefresh(instanceId), decorate),
      applySecretAndRefresh: (reference, value) =>
        Effect.flatMap(registry.applySecretAndRefresh(reference, value), decorate),
      refreshAfterUpdate: (provider, selectedInstanceId) =>
        Effect.flatMap(registry.refreshAfterUpdate(provider, selectedInstanceId), decorate),
      refreshWorkspaceSnapshot: (input) =>
        Effect.flatMap(registry.refreshWorkspaceSnapshot(input), decorate),
      get streamChanges() {
        return Stream.merge(
          registry.streamChanges,
          sharedSkills.changes.pipe(Stream.mapEffect(() => registry.getProviders)),
        ).pipe(Stream.mapEffect(decorate));
      },
    } satisfies ProviderRegistry["Service"];
  }),
);
