import type { ComposerContextRecord } from "@t3tools/contracts/composerContext";
import type { ServerProvider, ServerProviderSkill } from "@t3tools/contracts/server";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import { SKILL_MENTION_PATTERN } from "@t3tools/shared/composerInlineTokens";
import {
  composerSkillTextRanges,
  matchComposerDelegatedSkillMentions,
} from "@t3tools/shared/composerTrigger";
import { matchInlineSkills, SHARED_SKILL_SCOPE } from "@t3tools/shared/inlineSkills";
import * as ByteSize from "effect/ByteSize";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { ServerConfig } from "../config.ts";
import {
  FRONTMATTER_PATTERN,
  parseSkillFrontmatter,
} from "../provider/Drivers/skillFrontmatter.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";

// Match the limit for skills inlined by the Cursor adapter.
const MAX_SKILL_BYTES = ByteSize.bytes(1_000_000);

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

class SharedSkillUnavailable extends Schema.TaggedError<SharedSkillUnavailable>()(
  "SharedSkillUnavailable",
  { skillName: Schema.String },
) {
  override get message() {
    return `Shared skill ${this.skillName} is no longer available. Refresh the skill list and try again.`;
  }
}

const readSkill = Effect.fn("SharedSkills.readSkill")(
  function* (name: string) {
    if (!isMentionableName(name)) return undefined;
    const { sharedSkillsDir } = yield* ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = path.join(sharedSkillsDir, name);
    const skillPath = path.join(directory, "SKILL.md");
    const root = yield* fs.realPath(sharedSkillsDir);
    const file = yield* fs.realPath(skillPath);
    if (path.relative(root, file) !== path.join(name, "SKILL.md")) return undefined;
    const info = yield* fs.stat(file);
    if (info.type !== "File" || info.size > MAX_SKILL_BYTES) return undefined;
    const contents = yield* fs.readFileString(file);
    const match = FRONTMATTER_PATTERN.exec(contents);
    const meta = match
      ? parseSkillFrontmatter(match[1] ?? "", (yield* Effect.promise(() => import("yaml"))).parse)
      : undefined;
    if (meta?.kind === "malformed" || (meta?.kind === "parsed" && meta.userInvocable === false)) {
      return undefined;
    }
    const instructions = contents.slice(match?.[0].length ?? 0).trim();
    if (!instructions) return undefined;
    const skill: ServerProviderSkill = {
      name,
      path: skillPath,
      scope: SHARED_SKILL_SCOPE,
      enabled: true,
      ...(meta?.kind === "parsed" && meta.description ? { description: meta.description } : {}),
    };
    return { skill, directory, instructions };
  },
  Effect.orElseSucceed(() => undefined),
);

const ARGUMENT_MARKER = /^<!-- t3codejp:arguments -->\r?\n/;

function renderCommand(
  instructions: string,
  args: string,
  records: ReadonlyArray<ComposerContextRecord>,
) {
  const template = instructions.replace(ARGUMENT_MARKER, "");
  const [slot, extra] = template.matchAll(/^\$ARGUMENTS(?=\r?$)/gm);
  if (!slot || extra) return undefined;
  const end = slot.index + slot[0].length;
  if (
    !composerSkillTextRanges(template).some(
      (range) => range.start <= slot.index && end <= range.end,
    )
  )
    return undefined;
  const argument = projectComposerContextForProvider({ text: args.trimStart(), records });
  return template.slice(0, slot.index) + argument + template.slice(end);
}

export const inlineSharedSkills = Effect.fn("SharedSkills.inlineSharedSkills")(function* (
  text: string,
  available: ReadonlyArray<ServerProviderSkill>,
  options?: {
    readonly delegatedTail: string;
    readonly records: ReadonlyArray<ComposerContextRecord>;
  },
) {
  const delegatedTail = options?.delegatedTail ?? "";
  const unchanged = { text: text + delegatedTail, instructions: "" };
  const shared = new Set(
    available.filter(
      (skill) =>
        skill.scope === SHARED_SKILL_SCOPE && skill.enabled && skill.userInvocable !== false,
    ),
  );
  if (!shared.size) return unchanged;
  const candidates = Array.from(matchInlineSkills(text, available));
  if (!candidates.some(({ skill }) => shared.has(skill))) return unchanged;
  const ranges = composerSkillTextRanges(text);
  const selected = candidates.filter(({ start, end }) =>
    ranges.some((range) => range.start <= start && range.end >= end),
  );
  const mentions = selected.filter(({ skill }) => shared.has(skill));
  if (!mentions.length) return unchanged;
  const blocks = new Map<string, string>();
  let command: string | undefined;
  for (const { skill, start, end } of mentions) {
    if (blocks.has(skill.name)) continue;
    const loaded = yield* readSkill(skill.name);
    if (!loaded || loaded.skill.path !== skill.path)
      return yield* new SharedSkillUnavailable({ skillName: skill.name });
    let instructions = loaded.instructions;
    if (
      ARGUMENT_MARKER.test(instructions) &&
      start === 0 &&
      (end === text.length || /\s/.test(text.charAt(end))) &&
      selected.length === 1 &&
      matchComposerDelegatedSkillMentions(text).next().done
    ) {
      const rendered = renderCommand(
        instructions,
        text.slice(end) + delegatedTail,
        options?.records ?? [],
      );
      if (rendered !== undefined) {
        instructions = rendered;
        command = skill.name;
      }
    }
    blocks.set(
      skill.name,
      `<skill name="${skill.name}">\nBase directory for relative paths: ${loaded.directory}\n${instructions}\n</skill>`,
    );
  }
  const plain = mentions.reduceRight(
    (result, mention) =>
      result.slice(0, mention.start) + mention.skill.name + result.slice(mention.end),
    text,
  );
  return {
    text: command ?? plain + delegatedTail,
    instructions: `\n\nThe user invoked these skills. Follow their instructions:\n\n${Array.from(blocks.values()).join("\n\n")}`,
  };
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
    const scan = fileSystem.readDirectory(sharedSkillsDir).pipe(
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
      Effect.flatMap((entries) => Effect.forEach(entries.toSorted(), readSkill)),
      Effect.map((skills) => skills.flatMap((item) => (item ? [item.skill] : []))),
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
      rebuildMissingAndRefresh: Effect.flatMap(registry.rebuildMissingAndRefresh, decorate),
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
