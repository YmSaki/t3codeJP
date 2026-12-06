const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { describe, it } = require("node:test");
const { decide, readWorkspace, splitTestPackages } = require("./ci-changes.cjs");

const root = path.resolve(__dirname, "../..");
const packages = readWorkspace();

describe("ci-changes", () => {
  it("partitions testable packages disjointly on a full run and routes mobile to test_mobile", () => {
    const { outputs } = decide(null, packages, true);

    assert.equal(outputs.typecheck, true);
    assert.equal(outputs.test, true);
    assert.equal(outputs.test_2, true);
    assert.equal(outputs.test_mobile, true);
    assert.equal(outputs.test_web, true);
    assert.equal(outputs.test_server, true);
    assert.equal(outputs.test_packages, "");

    const bucket1 = outputs.test_packages_1.split(" ").filter(Boolean);
    const bucket2 = outputs.test_packages_2.split(" ").filter(Boolean);
    assert.ok(bucket1.length > 0 && bucket2.length > 0);
    assert.equal(outputs.test_1_desktop, bucket1.includes("@t3tools/desktop"));
    assert.equal(outputs.test_2_desktop, bucket2.includes("@t3tools/desktop"));
    assert.notEqual(
      outputs.test_1_desktop,
      outputs.test_2_desktop,
      "@t3tools/desktop should run in exactly one test bucket",
    );

    const excluded = new Set(["t3", "@t3tools/web", "@t3tools/mobile", "@t3tools/monorepo"]);
    for (const excludedPkg of excluded) {
      assert.ok(!bucket1.includes(excludedPkg), `${excludedPkg} must not be in bucket1`);
      assert.ok(!bucket2.includes(excludedPkg), `${excludedPkg} must not be in bucket2`);
    }

    const expected = packages
      .filter((pkg) => pkg.hasTest && !excluded.has(pkg.name))
      .map((pkg) => pkg.name)
      .sort();
    const combined = [...bucket1, ...bucket2].sort();
    assert.equal(new Set(combined).size, combined.length, "buckets must not overlap");
    assert.deepEqual(combined, expected);
  });

  it("isolates mobile-only changes from web, server, and desktop tests", () => {
    const { outputs } = decide(["apps/mobile/src/App.tsx"], packages, false);

    assert.equal(outputs.typecheck, true);
    assert.equal(outputs.test_mobile, true);
    assert.equal(outputs.test, true);
    assert.equal(outputs.test_2, false);
    assert.equal(outputs.test_web, false);
    assert.equal(outputs.test_server, false);
    assert.equal(outputs.test_1_desktop, false);
    assert.equal(outputs.test_2_desktop, false);
    assert.equal(outputs.test_packages_1, "@t3tools/scripts");
    assert.equal(outputs.test_packages_2, "");
  });

  it("puts a single leaf testable package in bucket 1 and skips test_2", () => {
    const { outputs } = decide(["evals/src/index.ts"], packages, false);

    assert.equal(outputs.test, true);
    assert.equal(outputs.test_2, false);
    assert.equal(outputs.test_packages_1, "@t3tools/evals");
    assert.equal(outputs.test_packages_2, "");
    assert.equal(outputs.test_1_desktop, false);
    assert.equal(outputs.test_2_desktop, false);
  });

  it("disables all gated outputs on docs-only inert changes", () => {
    const { outputs } = decide(["docs/guide.md"], packages, false);

    assert.equal(outputs.typecheck, false);
    assert.equal(outputs.build, false);
    assert.equal(outputs.desktop_launch, false);
    assert.equal(outputs.test, false);
    assert.equal(outputs.test_2, false);
    assert.equal(outputs.test_mobile, false);
    assert.equal(outputs.test_web, false);
    assert.equal(outputs.test_server, false);
    assert.equal(outputs.rust, false);
    assert.equal(outputs.release_smoke, false);
    assert.equal(outputs.mobile_native, false);
  });

  it("balances two synthetic packages cleanly", () => {
    const { bucket1, bucket2 } = splitTestPackages([
      { name: "pkg-a", dir: "a", hasTest: true, deps: [] },
      { name: "pkg-b", dir: "b", hasTest: true, deps: [] },
    ]);
    assert.equal(bucket1.length, 1);
    assert.equal(bucket2.length, 1);
  });

  it("aligns ci.yml check needs and $renamed mapping with ci-changes outputs", () => {
    const ciYml = fs.readFileSync(path.join(root, ".github/workflows/ci.yml"), "utf8");
    const needsMatch = ciYml.match(/\n  check:\n[\s\S]*?needs:\n\s*\[([\s\S]*?)\]/);
    assert.ok(needsMatch, "check job needs list must exist");
    const needs = needsMatch[1]
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

    const renamedMatch = ciYml.match(/\|\s*(\{[\s\S]*?\})\s*as \$renamed/);
    assert.ok(renamedMatch, "$renamed object in check job must exist");
    const renamed = JSON.parse(renamedMatch[1].replace(/([a-z0-9_]+):/g, '"$1":'));

    const sampleOutputs = decide(null, packages, true).outputs;
    const outputKeys = new Set(Object.keys(sampleOutputs));
    for (const job of needs) {
      if (job === "changes" || job === "lint") continue;
      const gates = renamed[job] ?? [job];
      for (const gate of gates) {
        assert.ok(
          outputKeys.has(gate),
          `ci.yml check job maps '${job}' -> '${gate}', which is missing from ci-changes outputs`,
        );
      }
    }
  });
});
