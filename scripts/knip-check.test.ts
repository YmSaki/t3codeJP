// oxlint-disable effecttsgo/node-builtin-import -- Runs the real Knip CLI against a disposable on-disk project.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import * as NodeURL from "node:url";
import { expect, it } from "vite-plus/test";

import { makeKnipProject } from "./knipFixture.ts";

it.each([
  { change: "adding an untracked source", file: "shape.ts", edit: "add" },
  { change: "adding a gitignored declaration", file: "shape.d.ts", edit: "add" },
  { change: "editing an imported type", file: "shape.ts", edit: "between" },
  { change: "saving while the worker returns its result", file: "shape.ts", edit: "during" },
])("invalidates cached schema results after $change", ({ file, edit }) => {
  const cwd = makeKnipProject();
  const write = (file: string, content: string) => {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(cwd, file)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(cwd, file), content);
  };
  const run = (preload?: string) => {
    const env = { ...NodeProcess.env };
    if (preload) {
      env.NODE_OPTIONS = `${env.NODE_OPTIONS ?? ""} --import=${NodeURL.pathToFileURL(NodePath.join(cwd, preload))}`;
    }
    const result = NodeChildProcess.spawnSync(
      NodeProcess.execPath,
      [NodePath.join(import.meta.dirname, "knip-check.ts"), "--cwd", cwd],
      { encoding: "utf8", env },
    );
    return { status: result.status, output: result.stdout + result.stderr };
  };
  try {
    NodeChildProcess.execFileSync("git", ["init", "--quiet", "--initial-branch=main"], { cwd });
    write(".gitignore", "node_modules/\n*.d.ts\n");
    write("package.json", JSON.stringify({ private: true, workspaces: ["apps/*"] }));
    write(
      "knip.json",
      JSON.stringify({
        // As in knip.jsonc.
        rules: { types: "off", nsTypes: "off" },
        workspaces: { "apps/web": { entry: ["main.ts"], project: ["**/*.ts"] } },
      }),
    );
    write(
      "apps/web/package.json",
      JSON.stringify({ name: "web", type: "module", dependencies: { effect: "*" } }),
    );
    write(
      "apps/web/tsconfig.json",
      JSON.stringify({ compilerOptions: { module: "ESNext", moduleResolution: "Bundler" } }),
    );
    write(
      "apps/web/main.ts",
      `
      import "./entry";
      const kept: import("./shape/index").Shape | undefined = undefined;
      console.log(kept);
    `,
    );
    write("apps/web/entry.ts", `export const Value = null as unknown as import("./shape").Shape;`);
    write(
      "apps/web/shape/index.ts",
      `import * as S from "effect/Schema"; export type Shape = typeof S.String;`,
    );
    const path = `apps/web/${file}`;
    if (edit !== "add") {
      write(path, `import * as S from "effect/Schema"; export type Shape = typeof S.Number;`);
    }
    const plain = "export type Shape = { id: number };";
    const preload = "node_modules/save.mjs";
    if (edit === "during") {
      // Save after TypeScript has read the file, before the parent can cache the verdict.
      write(
        preload,
        `
        import { writeFileSync } from "node:fs";
        import { parentPort } from "node:worker_threads";
        if (parentPort && process.argv[1]?.endsWith("knip-schemas.ts")) {
          const post = parentPort.postMessage.bind(parentPort);
          parentPort.postMessage = (result) => {
            writeFileSync(new URL("../${path}", import.meta.url), "${plain}");
            post(result);
          };
        }
      `,
      );
    }
    const first = run(edit === "during" ? preload : undefined);
    expect(first.status, first.output).toBe(0);
    expect(
      NodeFS.existsSync(NodePath.join(cwd, "node_modules/.cache/knip-check/schemas.json")),
    ).toBe(true);

    if (edit === "during") {
      expect(NodeFS.readFileSync(NodePath.join(cwd, path), "utf8")).toBe(plain);
    } else {
      write(path, plain);
    }
    const changed = run();
    expect(changed.status, changed.output).toBe(1);
    expect(changed.output).toContain("Value");
    expect(changed.output).not.toContain(file);
    if (file === "shape.d.ts") {
      NodeFS.unlinkSync(NodePath.join(cwd, path));
      expect(run()).toEqual(first);
    } else {
      NodeFS.rmSync(NodePath.join(cwd, "node_modules/.cache/knip-check"), { recursive: true });
      expect(run()).toEqual(changed);
    }
  } finally {
    NodeFS.rmSync(cwd, { recursive: true, force: true });
  }
});
