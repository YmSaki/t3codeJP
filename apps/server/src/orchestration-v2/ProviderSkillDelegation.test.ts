import {
  NodeId,
  IsoDateTime,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  type ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import { serializeComposerDelegatedSkillMention } from "@t3tools/shared/composerTrigger";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { expect, vi } from "vite-plus/test";

import * as ProjectService from "../project/ProjectService.ts";
import * as ServerConfig from "../config.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { delegateSelectedSkills } from "./ProviderSkillDelegation.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

const instanceId = ProviderInstanceId.make("provider-test");
const cwd = "/test/project";
const skill = "custom-review";
const mention = serializeComposerDelegatedSkillMention({
  instanceId,
  name: skill,
  displayName: "Custom Review",
});
const text = `Inspect the current diff ${mention} ${mention}`;
const input = {
  thread: {
    id: ThreadId.make("parent"),
    projectId: ProjectId.make("project"),
    worktreePath: cwd,
    runtimeMode: "approval-required",
    interactionMode: "plan",
  },
  run: { id: RunId.make("run"), rootNodeId: NodeId.make("root") },
  message: { text, attachments: [], createdBy: "user", creationSource: "web" },
  text,
} as const;

function delegateTo(
  driver: string,
  skillInvocationPrefix: ServerProvider["skillInvocationPrefix"],
) {
  const dispatch = vi.fn<ThreadManagementService.ThreadManagementService["Service"]["dispatch"]>(
    () => Effect.succeed({ sequence: 1, storedEvents: [] }),
  );
  const checkedAt = IsoDateTime.make("2026-12-05T00:00:00.000Z");
  const provider = {
    driver: ProviderDriverKind.make(driver),
    instanceId,
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    version: null,
    checkedAt,
    slashCommands: [],
    models: [],
    skills: [],
    ...(skillInvocationPrefix === undefined ? {} : { skillInvocationPrefix }),
    workspaceSnapshots: [
      {
        cwd,
        checkedAt,
        slashCommands: [],
        models: [{ slug: "fixture-model", name: "Fixture", isCustom: false, capabilities: null }],
        skills: [
          {
            name: skill,
            path: "/test/project/skill/SKILL.md",
            enabled: true,
            userInvocationOnly: true,
          },
        ],
      },
    ],
  } satisfies ServerProvider;
  const layer = Layer.mergeAll(
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-skill-delegation-" }),
    IdAllocator.layer,
    Layer.mock(ProjectService.ProjectService)({ workspaceScanDirectory: Effect.succeed }),
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      refreshWorkspaceSnapshot: () => Effect.succeed([provider]),
    }),
    Layer.mock(ThreadManagementService.ThreadManagementService)({
      assertProviderInstanceEnabled: () => Effect.void,
      hasReceipt: () => Effect.succeed(dispatch.mock.calls.length > 0),
      dispatch,
    }),
  ).pipe(Layer.provideMerge(NodeServices.layer));
  return { dispatch, run: delegateSelectedSkills(input).pipe(Effect.provide(layer)) };
}

it.effect.each([
  { driver: "claudeAgent", prefix: "/" },
  { driver: "codex", prefix: "$" },
  { driver: "antigravity", prefix: "/" },
  { driver: "cursor", prefix: "/" },
  { driver: "grok", prefix: "/" },
  { driver: "opencode", prefix: "$" },
] as const)(
  "starts an explicit $driver skill in a child using the workspace catalog and inherited permissions",
  ({ driver, prefix }) =>
    Effect.gen(function* () {
      const { dispatch, run } = delegateTo(driver, prefix);
      const parent = yield* run;
      yield* run;
      expect(parent).toContain("Wait for their completion messages");
      expect(parent).not.toContain("t3skill://");
      expect(dispatch).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          type: "delegated_task.request",
          parentThreadId: input.thread.id,
          parentRunId: input.run.id,
          parentNodeId: input.run.rootNodeId,
          task: `${prefix}custom-review\nInspect the current diff`,
          modelSelection: { instanceId, model: "fixture-model" },
          runtimeMode: "approval-required",
          interactionMode: "plan",
          completionWake: "always",
        }),
      );
    }),
);

// An OpenCode 1 snapshot carries no prefix: its child would read `$name` as plain text.
it.effect("rejects a skill on an instance that cannot run one in a child", () =>
  Effect.gen(function* () {
    const { dispatch, run } = delegateTo("opencode", undefined);
    const failure = yield* Effect.flip(run);
    expect(failure.message).toBe(
      `Provider ${instanceId} cannot run skill ${skill} in a child thread.`,
    );
    expect(dispatch).not.toHaveBeenCalled();
  }),
);
