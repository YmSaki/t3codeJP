import {
  DEFAULT_MODEL,
  DEFAULT_MODEL_BY_PROVIDER,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts";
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

describe("resolveThreadProviderMark", () => {
  it.each([
    {
      name: "does not treat the current catalog selection as execution evidence",
      thread: {
        providerInstanceHistory: [],
        runtime: runtime(codex),
        modelSelection: { instanceId: codex, model: "gpt-5.4" },
      },
      expected: { instanceId: codex, providerName: "Codex", modelName: null },
    },
    {
      name: "does not treat an unlisted selection as execution evidence",
      thread: {
        providerInstanceHistory: [],
        runtime: null,
        modelSelection: { instanceId: codex, model: "gpt-4-legacy" },
      },
      expected: { instanceId: codex, providerName: "Codex", modelName: null },
    },
    {
      name: "does not credit the last provider with a model picked on another one",
      thread: {
        providerInstanceHistory: [],
        runtime: runtime(codex),
        modelSelection: { instanceId: claude, model: "opus" },
      },
      expected: { instanceId: codex, providerName: "Codex", modelName: null },
    },
    {
      name: "marks an imported session without a model as unknown",
      thread: {
        providerInstanceHistory: [],
        runtime: null,
        modelSelection: {
          instanceId: codex,
          model: DEFAULT_MODEL_BY_PROVIDER[ProviderDriverKind.make("codex")] ?? DEFAULT_MODEL,
        },
      },
      expected: { instanceId: codex, providerName: "Codex", modelName: null },
    },
    {
      name: "falls back to the runtime's provider name for an unconfigured instance",
      thread: {
        providerInstanceHistory: [],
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
      runtime: runtime(codex),
      modelSelection: { instanceId: codex, model: "gpt-5.4" },
    };
    const before = resolveThreadProviderMark(thread, entries);
    const after = resolveThreadProviderMark(
      { ...thread, modelSelection: { instanceId: codex, model: "gpt-next" } },
      entries,
    );
    expect(after).toEqual(before);
    expect(after.modelName).toBeNull();
  });
});
