import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as AgentProfileService from "./AgentProfileService.ts";

const layer = AgentProfileService.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-agent-profiles-" })),
  Layer.provideMerge(NodeServices.layer),
);

const profile = (body: string) => `---\nversion: 1\n---\n${body}\n`;

it.effect(
  "reads user profiles from T3 home and project profiles from the project's product folder",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const profiles = yield* AgentProfileService.AgentProfileService;
      const projectRoot = yield* fileSystem.makeTempDirectoryScoped();

      expect(yield* profiles.list({ projectRoot })).toMatchObject({ profiles: [], problems: [] });

      const userDirectory = path.join(config.baseDir, "agents");
      const projectDirectory = path.join(projectRoot, ".t3codejp", "agents");
      yield* fileSystem.makeDirectory(userDirectory, { recursive: true });
      yield* fileSystem.makeDirectory(projectDirectory, { recursive: true });
      yield* fileSystem.writeFileString(path.join(userDirectory, "writer.md"), profile("Write."));
      yield* fileSystem.writeFileString(path.join(userDirectory, "notes.txt"), "ignored");
      yield* fileSystem.writeFileString(path.join(projectDirectory, "tester.md"), profile("Test."));

      const listed = yield* profiles.list({ projectRoot });
      expect(listed.directories).toEqual({ user: userDirectory, project: projectDirectory });
      expect(listed.profiles.map((entry) => `${entry.scope}:${entry.name}`)).toEqual([
        "user:writer",
        "project:tester",
      ]);
      expect(
        (yield* profiles.list({ projectRoot: null })).profiles.map((entry) => entry.name),
      ).toEqual(["writer"]);
      const resolved = yield* profiles.resolve({ projectRoot, reference: { name: "tester" } });
      expect(resolved.instructions).toBe("Test.");
    }).pipe(Effect.scoped, Effect.provide(layer)),
);
