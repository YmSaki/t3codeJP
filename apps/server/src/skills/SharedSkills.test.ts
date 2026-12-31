import { IsoDateTime, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { prepareSharedSkillPrompt } from "../orchestration-v2/ProviderSkillDelegation.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ServerConfig from "../config.ts";
import * as SharedSkills from "./SharedSkills.ts";

const checkedAt = IsoDateTime.make("2026-12-07T00:00:00.000Z");
const provider = (skills: ServerProvider["skills"]): ServerProvider => ({
  driver: ProviderDriverKind.make("codex"),
  instanceId: ProviderInstanceId.make("codex"),
  enabled: true,
  installed: true,
  status: "ready",
  auth: { status: "authenticated" },
  version: null,
  checkedAt,
  slashCommands: [],
  models: [],
  skills,
  workspaceSnapshots: [{ cwd: "/project", checkedAt, slashCommands: [], models: [], skills }],
});

describe("SharedSkills", () => {
  it("lists shared skills under every provider behind a native skill of the same name", () => {
    const native = { name: "review", path: "/codex/review/SKILL.md", enabled: true };
    const sharedSkill = (name: string) => ({
      name,
      path: `/t3/skills/${name}/SKILL.md`,
      scope: "t3",
      enabled: true,
    });
    const deploy = sharedSkill("deploy");

    const [decorated] = SharedSkills.withSharedSkills(
      [provider([native])],
      [sharedSkill("review"), deploy],
    );

    assert.deepStrictEqual(decorated?.skills, [native, deploy]);
    assert.deepStrictEqual(decorated?.workspaceSnapshots?.[0]?.skills, [native, deploy]);
  });

  it.effect("reads the skills folder and inlines a mentioned shared skill", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-shared-skills-" });
      const skillsDir = path.join(baseDir, "skills");
      const write = (entry: string, contents: string) =>
        fileSystem
          .makeDirectory(path.join(skillsDir, entry), { recursive: true })
          .pipe(
            Effect.andThen(
              fileSystem.writeFileString(path.join(skillsDir, entry, "SKILL.md"), contents),
            ),
          );
      yield* write("deploy", "---\ndescription: Ship the app\n---\n\nOpen ./notes.md.\n");
      yield* write("private", "---\nuser-invocable: false\n---\nnot for users");
      yield* write("oversized", "x".repeat(1_000_001));
      // Not a name the composer can mention.
      yield* write("two words", "Ignored.\n");
      yield* fileSystem.makeDirectory(path.join(skillsDir, "empty"), { recursive: true });

      const skills = yield* Effect.gen(function* () {
        return yield* (yield* SharedSkills.SharedSkills).skills;
      }).pipe(
        Effect.provide(
          SharedSkills.layer.pipe(
            Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
            Layer.provide(NodeServices.layer),
          ),
        ),
      );
      assert.deepStrictEqual(skills, [
        {
          name: "deploy",
          path: path.join(skillsDir, "deploy", "SKILL.md"),
          scope: "t3",
          enabled: true,
          description: "Ship the app",
        },
      ]);

      const native = { name: "review", path: "/codex/review/SKILL.md", enabled: true };
      const config = ServerConfig.layerTest(process.cwd(), baseDir);
      const expand = (text: string, available: typeof skills = skills) =>
        SharedSkills.inlineSharedSkills(text, available).pipe(Effect.provide(config));
      const { text, instructions } = yield* expand("$deploy now, then $review", [
        native,
        ...skills,
      ]);
      assert.include(text, "deploy now, then $review");
      assert.include(instructions, path.join(skillsDir, "deploy"));
      assert.include(instructions, "Open ./notes.md.");
      assert.notInclude(instructions, "description:");
      for (const literal of [
        "> $deploy",
        "`$deploy`",
        "```\n$deploy\n```",
        "[$deploy](https://example.org)",
      ]) {
        assert.deepStrictEqual(yield* expand(literal), { text: literal, instructions: "" });
      }
      const template = "Summarize this text:\n$ARGUMENTS";
      const args = "first $& $$\nsecond $ARGUMENTS";
      yield* write("deploy", template);
      assert.include((yield* expand("$deploy note")).instructions, template);
      const marker = "<!-- t3codejp:arguments -->";
      yield* write("deploy", `${marker}\n${template}`);
      const command = yield* expand(`$deploy ${args}`);
      assert.strictEqual(command.text, "deploy");
      assert.include(command.instructions, `Summarize this text:\n${args}\n</skill>`);
      assert.notInclude(command.instructions, marker);
      assert.notInclude((yield* expand("$deploy")).instructions, "$ARGUMENTS");
      for (const mixed of ["Use $deploy note", "$deploy now $deploy", "$deploy now $review"]) {
        const result = yield* expand(mixed, [native, ...skills]);
        assert.include(result.instructions, template);
        assert.include(result.text, "deploy");
      }
      yield* write("deploy", `${marker}\n\`\`\`\n$ARGUMENTS\n\`\`\``);
      assert.include((yield* expand("$deploy note")).instructions, "$ARGUMENTS");
      const disabled = skills.map((skill) => ({ ...skill, userInvocable: false }));
      assert.strictEqual((yield* expand("$deploy", disabled)).instructions, "");
      yield* write("deploy", "---\nuser-invocable: false\n---\nUnavailable.");
      assert.strictEqual((yield* expand("$deploy").pipe(Effect.result))._tag, "Failure");
    }).pipe(Effect.provide(NodeServices.layer)),
  );
  it.effect("expands only the selected child skill on the destination environment", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const base = yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-child-" });
      for (const name of ["review", "second"]) {
        const folder = path.join(base, "skills", name);
        yield* fs.makeDirectory(folder, { recursive: true });
        yield* fs.writeFileString(path.join(folder, "SKILL.md"), "Instructions for " + name);
      }
      const local = provider([]);
      const native = {
        name: "review",
        path: "/project/.agents/skills/review/SKILL.md",
        enabled: true,
      };
      const workspace = {
        ...local,
        workspaceSnapshots: provider([native]).workspaceSnapshots ?? [],
      };
      const config = ServerConfig.layerTest(process.cwd(), base);
      const layer = SharedSkills.layerProviderRegistry.pipe(
        Layer.provide(ProviderRegistryMock.layer([workspace])),
        Layer.provide(SharedSkills.layer),
        Layer.provideMerge(config),
      );
      yield* Effect.gen(function* () {
        const message = {
          text: "$review\nUse $second as an example",
          createdBy: "user",
          creationSource: "mobile",
          senderThreadId: ThreadId.make("parent"),
        } as const;
        const request = {
          message,
          opensThread: true,
          skip: false,
          cwd: "/other",
          instanceId: local.instanceId,
        };
        const child = yield* prepareSharedSkillPrompt(request);
        assert.strictEqual(child.text, "review\nUse $second as an example");
        assert.include(child.instructions, "Instructions for review");
        assert.notInclude(child.instructions, "Instructions for second");
        yield* fs.writeFileString(
          path.join(base, "skills", "review", "SKILL.md"),
          "<!-- t3codejp:arguments -->\nReview:\n$ARGUMENTS",
        );
        const command = yield* prepareSharedSkillPrompt(request);
        assert.strictEqual(command.text, "review");
        assert.include(command.instructions, "Review:\nUse $second as an example");
        assert.notInclude(command.instructions, "Instructions for second");
        const cited = yield* prepareSharedSkillPrompt({
          ...request,
          message: { ...message, text: "$review\nSee [output](t3-context://v1/terminal/ctx_t)" },
        });
        assert.notInclude(cited.instructions, "t3-context://");
        assert.include(cited.instructions, "ctx_t");
        for (const input of [
          { ...request, opensThread: false },
          { ...request, cwd: "/project" },
          { ...request, message: { ...message, createdBy: "agent" as const } },
          { ...request, instanceId: ProviderInstanceId.make("missing") },
        ]) {
          assert.deepStrictEqual(yield* prepareSharedSkillPrompt(input), {
            text: message.text,
            instructions: "",
          });
        }
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
