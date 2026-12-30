import { DEFAULT_MODEL, DEFAULT_MODEL_BY_PROVIDER } from "@t3tools/contracts/model";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import { resolveThreadProviderMark } from "./threadProviderMark.core";

const codex = ProviderInstanceId.make("codex");
const claude = ProviderInstanceId.make("claude");
const entries = new Map([
  [
    codex,
    {
      displayName: "Codex",
      driverKind: ProviderDriverKind.make("codex"),
      models: [{ slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null }],
    },
  ],
  [
    claude,
    {
      displayName: "Claude",
      driverKind: ProviderDriverKind.make("claudeAgent"),
      models: [],
    },
  ],
]);

function runtime(providerInstanceId: ProviderInstanceId, providerName: string | null = null) {
  return {
    status: "idle" as const,
    activeRunId: null,
    providerInstanceId,
    providerName,
    lastError: null,
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

function execution(
  providerInstanceId: ProviderInstanceId,
  model: string | null,
  source: "run" | "import" = "run",
) {
  return {
    providerInstanceId,
    driver: ProviderDriverKind.make(providerInstanceId === claude ? "claudeAgent" : "codex"),
    model,
    source,
  };
}

describe("resolveThreadProviderMark", () => {
  it.each([
    {
      name: "names the model the server recorded the provider running",
      thread: {
        providerInstanceHistory: [],
        lastExecution: execution(codex, "gpt-5.4"),
        runtime: runtime(codex),
        modelSelection: { instanceId: codex, model: "gpt-next" },
      },
      expected: { instanceId: codex, providerName: "Codex", modelName: "GPT-5.4" },
    },
    {
      name: "shows an executed model the catalog does not list by its slug",
      thread: {
        providerInstanceHistory: [],
        lastExecution: execution(codex, "gpt-4-legacy", "import"),
        runtime: null,
        modelSelection: { instanceId: codex, model: "gpt-5.4" },
      },
      expected: { instanceId: codex, providerName: "Codex", modelName: "gpt-4-legacy" },
    },
    {
      name: "does not credit a newly picked provider with what another one ran",
      thread: {
        providerInstanceHistory: [codex],
        lastExecution: execution(codex, "gpt-5.4"),
        runtime: null,
        modelSelection: { instanceId: claude, model: "opus" },
      },
      expected: { instanceId: codex, providerName: "Codex", modelName: "GPT-5.4" },
    },
    {
      name: "keeps execution history after a provider switch updates the runtime",
      thread: {
        providerInstanceHistory: [codex],
        lastExecution: execution(codex, "gpt-5.4"),
        runtime: runtime(claude, "Claude"),
        modelSelection: { instanceId: claude, model: "opus" },
      },
      expected: { instanceId: codex, providerName: "Codex", modelName: "GPT-5.4" },
    },
    {
      name: "marks a run whose provider reported no model as unknown",
      thread: {
        providerInstanceHistory: [],
        lastExecution: execution(codex, null),
        runtime: runtime(codex),
        modelSelection: { instanceId: codex, model: "gpt-5.4" },
      },
      expected: { instanceId: codex, providerName: "Codex", modelName: null },
    },
    {
      name: "does not treat the current catalog selection as execution evidence",
      thread: {
        providerInstanceHistory: [],
        lastExecution: null,
        runtime: runtime(codex),
        modelSelection: { instanceId: codex, model: "gpt-5.4" },
      },
      expected: { instanceId: codex, providerName: "Codex", modelName: null },
    },
    {
      name: "does not treat an unlisted selection as execution evidence",
      thread: {
        providerInstanceHistory: [],
        lastExecution: null,
        runtime: null,
        modelSelection: { instanceId: codex, model: "gpt-4-legacy" },
      },
      expected: { instanceId: codex, providerName: "Codex", modelName: null },
    },
    {
      name: "does not credit the last provider with a model picked on another one",
      thread: {
        providerInstanceHistory: [],
        lastExecution: null,
        runtime: runtime(codex),
        modelSelection: { instanceId: claude, model: "opus" },
      },
      expected: { instanceId: codex, providerName: "Codex", modelName: null },
    },
    {
      name: "marks an imported session without a model as unknown",
      thread: {
        providerInstanceHistory: [],
        lastExecution: null,
        runtime: null,
        modelSelection: {
          instanceId: codex,
          model: DEFAULT_MODEL_BY_PROVIDER[ProviderDriverKind.make("codex")] ?? DEFAULT_MODEL,
        },
      },
      expected: { instanceId: codex, providerName: "Codex", modelName: null },
    },
    {
      name: "never names an executed instance after a different runtime provider",
      thread: {
        providerInstanceHistory: [],
        lastExecution: execution(ProviderInstanceId.make("removed"), "m1"),
        runtime: runtime(claude, "Claude"),
        modelSelection: { instanceId: claude, model: "opus" },
      },
      expected: {
        instanceId: ProviderInstanceId.make("removed"),
        providerName: "removed",
        modelName: "m1",
      },
    },
    {
      name: "falls back to the runtime's provider name for an unconfigured instance",
      thread: {
        providerInstanceHistory: [],
        lastExecution: null,
        runtime: runtime(ProviderInstanceId.make("removed"), "Old agent"),
        modelSelection: { instanceId: ProviderInstanceId.make("removed"), model: "m1" },
      },
      expected: {
        instanceId: ProviderInstanceId.make("removed"),
        providerName: "Old agent",
        modelName: null,
      },
    },
  ])("$name", ({ thread, expected }) => {
    expect(resolveThreadProviderMark(thread, entries)).toMatchObject(expected);
  });

  it("does not change executed-model history after a same-provider next-turn pick", () => {
    const thread = {
      providerInstanceHistory: [],
      lastExecution: execution(codex, "gpt-5.4"),
      runtime: runtime(codex),
      modelSelection: { instanceId: codex, model: "gpt-5.4" },
    };
    const before = resolveThreadProviderMark(thread, entries);
    const after = resolveThreadProviderMark(
      { ...thread, modelSelection: { instanceId: codex, model: "gpt-next" } },
      entries,
    );
    expect(after).toEqual(before);
    expect(after.modelName).toBe("GPT-5.4");
  });
});
