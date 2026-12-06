const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { describe, it } = require("node:test");

const root = path.resolve(__dirname, "../..");

function extractStepBlock(workflowText, stepName) {
  const escaped = stepName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = workflowText.match(
    new RegExp(
      `      - (?:id: [^\\n]+\\n        )?name: ${escaped}\\n([\\s\\S]*?)(?=\\n      - (?:name|id|uses):|$)`,
    ),
  );
  assert.ok(match, `Missing step '${stepName}'`);
  return match[1];
}

function extractLabelSyncScript(labelWorkflowText) {
  const match = labelWorkflowText.match(
    /      - name: Sync native change label[\s\S]*?\n          script: \|\n([\s\S]*)$/,
  );
  assert.ok(match, "Missing 'Sync native change label' script in mobile-fingerprint-label.yml");
  return match[1]
    .split("\n")
    .map((line) => (line.startsWith("            ") ? line.slice(12) : line))
    .join("\n");
}

describe("mobile fingerprint label sync workflows", () => {
  it("always emits fingerprint-result without gating on event PR label snapshots", () => {
    const checkWorkflow = fs.readFileSync(
      path.join(root, ".github/workflows/mobile-fingerprint-check.yml"),
      "utf8",
    );

    assert.equal(
      checkWorkflow.includes("github.event.pull_request.labels"),
      false,
      "check workflow must not depend on stale pull_request event label snapshots",
    );

    for (const stepName of [
      "Setup Vite+",
      "Fingerprint merge result",
      "Fingerprint base",
      "Compare fingerprints",
    ]) {
      const block = extractStepBlock(checkWorkflow, stepName);
      assert.match(block, /(?:^|\n)\s*if:\s*steps\.changes\.outputs\.relevant == 'true'/);
    }

    for (const stepName of ["Record changed platforms", "Upload changed platforms"]) {
      const block = extractStepBlock(checkWorkflow, stepName);
      assert.equal(
        /(?:^|\n)\s*if:/.test(block),
        false,
        `'${stepName}' must run unconditionally so label sync still receives empty results when relevant=false`,
      );
    }
  });

  it("removes a racing native label added between the new push snapshot and label sync", async () => {
    const labelWorkflow = fs.readFileSync(
      path.join(root, ".github/workflows/mobile-fingerprint-label.yml"),
      "utf8",
    );
    const scriptBody = extractLabelSyncScript(labelWorkflow);
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    const runSyncScript = new AsyncFunction("github", "context", "core", scriptBody);

    // Keep empty artifact upload unconditional so racing older label additions still clear.
    const liveLabels = new Set(["📱 Native Change"]);
    const actions = [];
    const github = {
      rest: {
        issues: {
          getLabel: async () => ({
            data: {
              color: "d93f0b",
              description:
                "Changes the native fingerprint; merging blocks production OTAs until a new store build ships.",
            },
          }),
          listLabelsOnIssue: async () => ({
            data: [...liveLabels].map((name) => ({ name })),
          }),
          addLabels: async ({ labels }) => {
            actions.push(["add", labels]);
            for (const label of labels) liveLabels.add(label);
          },
          removeLabel: async ({ name }) => {
            actions.push(["remove", name]);
            liveLabels.delete(name);
          },
        },
      },
    };
    const infoLogs = [];
    const core = { info: (msg) => infoLogs.push(msg) };
    const context = { repo: { owner: "YmSaki", repo: "t3codeJP" } };

    const prevPrNumber = process.env.PR_NUMBER;
    const prevChanged = process.env.CHANGED_PLATFORMS;
    process.env.PR_NUMBER = "327";
    process.env.CHANGED_PLATFORMS = "";
    try {
      await runSyncScript(github, context, core);
    } finally {
      if (prevPrNumber === undefined) delete process.env.PR_NUMBER;
      else process.env.PR_NUMBER = prevPrNumber;
      if (prevChanged === undefined) delete process.env.CHANGED_PLATFORMS;
      else process.env.CHANGED_PLATFORMS = prevChanged;
    }

    assert.deepEqual(actions, [["remove", "📱 Native Change"]]);
    assert.deepEqual([...liveLabels], []);
    assert.ok(infoLogs.some((line) => line.includes("native fingerprint unchanged")));
  });
});
