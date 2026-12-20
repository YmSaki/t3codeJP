import {
  IsoDateTime,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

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
      scope: SharedSkills.SHARED_SKILL_SCOPE,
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
      yield* write("deploy", "---\ndescription: Ship the app\n---\n\nRun the release script.\n");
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
          scope: SharedSkills.SHARED_SKILL_SCOPE,
          enabled: true,
          description: "Ship the app",
        },
      ]);

      const native = { name: "review", path: "/codex/review/SKILL.md", enabled: true };
      const text = yield* SharedSkills.inlineSharedSkills("$deploy now, then $review", [
        native,
        ...skills,
      ]);
      assert.strictEqual(
        text,
        'deploy now, then $review\n\nThe user invoked these skills. Follow their instructions:\n\n<skill name="deploy">\nRun the release script.\n</skill>',
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
