// @effect-diagnostics nodeBuiltinImport:off - The one-shot catalog checker uses synchronous Node subprocess APIs.
import { assert, it } from "@effect/vitest";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { generateCatalog } from "./i18n-generate.ts";

it("passes config and entry paths with spaces intact to the generator", () => {
  const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "i18n temp space "));
  try {
    const entry = NodePath.join(tmp, "generator fixture.mjs");
    const config = NodePath.join(tmp, "gt config.json");
    NodeFS.writeFileSync(config, JSON.stringify({ value: "translation" }));
    NodeFS.writeFileSync(
      entry,
      `
      import fs from "node:fs";
      const [command, flag, config] = process.argv.slice(2);
      if (command !== "generate" || flag !== "--config") process.exit(1);
      console.log(fs.readFileSync(config, "utf8"));
    `,
    );
    const result = generateCatalog(tmp, entry, ["generate"], config);
    assert.strictEqual(result.status, 0, `${result.error ?? ""}\n${result.stderr}`);
    assert.deepStrictEqual(JSON.parse(result.stdout), { value: "translation" });
  } finally {
    NodeFS.rmSync(tmp, { recursive: true, force: true });
  }
});
