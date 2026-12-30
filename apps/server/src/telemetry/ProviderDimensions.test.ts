import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { type ServerProvider } from "@t3tools/contracts/server";
import { expect, it } from "@effect/vitest";

import { type AgentThread, agentToolProperties, handoffSettings } from "./ProviderDimensions.ts";

const provider = (
  instanceId: string,
  driver: string,
  models: ReadonlyArray<{ slug: string; isCustom: boolean }>,
) =>
  ({
    instanceId: ProviderInstanceId.make(instanceId),
    driver,
    models,
  }) as unknown as ServerProvider;

const providers = [
  // Codex lists whatever its configured endpoint serves, all as non-custom.
  provider("work-codex", "codex", [
    { slug: "gpt-5.5", isCustom: false },
    { slug: "acme-private-codex", isCustom: false },
  ]),
  provider("claudeAgent", "claudeAgent", [
    { slug: "claude-opus-5-5", isCustom: false },
    { slug: "my-private-finetune", isCustom: true },
  ]),
  provider("opencode", "opencode", [{ slug: "ollama/acme-internal", isCustom: false }]),
];

const thread = (
  instanceId: string,
  model: string,
  overrides: Partial<AgentThread> = {},
): AgentThread => ({
  modelSelection: { instanceId: ProviderInstanceId.make(instanceId), model },
  runtimeMode: "full-access",
  interactionMode: "default",
  createdBy: "user",
  creationSource: "web",
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: ThreadId.make("t") },
  ...overrides,
});

it("omits custom, user-configured, and unknown models and instance names", () => {
  expect(
    agentToolProperties({
      tool: "t3_thread_send",
      providers,
      caller: thread("claudeAgent", "my-private-finetune"),
      targets: [
        thread("opencode", "ollama/acme-internal"),
        thread("removed-instance", "gpt-5.5"),
        thread("work-codex", "acme-private-codex"),
        thread("work-codex", "gpt-5.5"),
      ],
      outcome: { outcome: "ok" },
    }).map(({ callerProvider, callerModel, targetProvider, targetModel }) => ({
      callerProvider,
      callerModel,
      targetProvider,
      targetModel,
    })),
  ).toEqual([
    {
      callerProvider: "claudeAgent",
      callerModel: undefined,
      targetProvider: "opencode",
      targetModel: undefined,
    },
    {
      callerProvider: "claudeAgent",
      callerModel: undefined,
      targetProvider: "unknown",
      targetModel: undefined,
    },
    {
      callerProvider: "claudeAgent",
      callerModel: undefined,
      targetProvider: "codex",
      targetModel: undefined,
    },
    {
      callerProvider: "claudeAgent",
      callerModel: undefined,
      targetProvider: "codex",
      targetModel: "gpt-5.5",
    },
  ]);
  const [privateCaller] = agentToolProperties({
    tool: "delegate_task",
    providers,
    caller: thread("work-codex", "acme-private-codex"),
    targets: [],
    outcome: { outcome: "ok" },
  });
  expect(privateCaller?.callerProvider).toBe("codex");
  expect(privateCaller?.callerModel).toBeUndefined();
});

it("drops input strings outside the schema's literals, since rejected calls are recorded too", () => {
  expect(handoffSettings("delegate_task", { mode: "/home/me/secret" }, undefined)).toEqual({
    targetChosen: false,
    mode: "async",
  });
  expect(
    handoffSettings("t3_thread_launch", { workspaceStrategy: { type: "/home/me/secret" } }, {}),
  ).toEqual({ targetChosen: false, workspace: "root" });
});

it("records the binding the saved scheduled task resolved to, and none for failures", () => {
  expect(handoffSettings("schedule_task", {}, { boundThreadId: null })).toEqual({
    bindToCurrentThread: false,
  });
  expect(
    handoffSettings(
      "schedule_task",
      { bindToCurrentThread: true },
      { _tag: "OrchestratorMcpFailure", code: "invalid_request", message: "Different project." },
    ),
  ).toEqual({});
});
