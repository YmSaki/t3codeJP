import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { resolveThreadProviderMark } from "./threadProviderMark.logic";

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
      name: "names the catalog model the provider ran",
      thread: {
        providerInstanceHistory: [],
        runtime: runtime(codex),
        modelSelection: { instanceId: codex, model: "gpt-5.4" },
      },
      expected: { instanceId: codex, providerName: "Codex", modelName: "GPT-5.4" },
    },
    {
      name: "keeps a recorded slug the catalog no longer lists",
      thread: {
        providerInstanceHistory: [],
        runtime: null,
        modelSelection: { instanceId: codex, model: "gpt-4-legacy" },
      },
      expected: { instanceId: codex, providerName: "Codex", modelName: "gpt-4-legacy" },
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
        modelSelection: { instanceId: claude, model: " " },
      },
      expected: { instanceId: claude, providerName: "Claude", modelName: null },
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
        modelName: "m1",
      },
    },
  ])("$name", ({ thread, expected }) => {
    expect(resolveThreadProviderMark(thread, entries)).toMatchObject(expected);
  });
});
