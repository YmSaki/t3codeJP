import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { NodeId, IsoDateTime, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { serializeComposerDelegatedSkillMention } from "@t3tools/shared/composerTrigger";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { ChatAttachmentId, ChatFileAttachment } from "@t3tools/contracts/chatAttachment";
import {
  createAttachmentId,
  resolveAttachmentPath,
  parseThreadSegmentFromAttachmentId,
  toSafeThreadAttachmentSegment,
} from "../attachmentStore.ts";
import * as Layer from "effect/Layer";
import { expect, vi } from "vite-plus/test";

import * as ProjectService from "../project/ProjectService.ts";
import * as ServerConfig from "../config.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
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
  adapter: Partial<ProviderAdapter.ProviderAdapter["Service"]> = {},
  scope?: string,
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
            ...(scope ? { scope } : {}),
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
    Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
      get: () =>
        Effect.succeed(
          ProviderAdapter.ProviderAdapter.of({
            instanceId,
            driver: ProviderDriverKind.make(driver),
            getCapabilities: () => Effect.die("unused"),
            planSelectionTransition: () => Effect.die("unused"),
            openSession: () => Effect.die("unused"),
            ...adapter,
          }),
        ),
    }),
    Layer.mock(ThreadManagementService.ThreadManagementService)({
      assertProviderInstanceEnabled: () => Effect.void,
      hasReceipt: () => Effect.succeed(dispatch.mock.calls.length > 0),
      dispatch,
    }),
  ).pipe(Layer.provideMerge(NodeServices.layer), Layer.provideMerge(NodeCrypto.layer));
  return { dispatch, layer, run: delegateSelectedSkills(input).pipe(Effect.provide(layer)) };
}

// Adapters that declare no prefix keep the `/name` form every child received before.
it.effect.each([
  { driver: "claudeAgent", declared: undefined, prefix: "/" },
  { driver: "codex", declared: "$", prefix: "$" },
  { driver: "antigravity", declared: undefined, prefix: "/" },
  { driver: "cursor", declared: undefined, prefix: "/" },
  { driver: "claudeAgent", declared: undefined, prefix: "$", scope: "t3" },
  { driver: "grok", declared: undefined, prefix: "/" },
  { driver: "opencode", declared: "$", prefix: "$" },
] as const)(
  "starts an explicit $driver skill in a child using the workspace catalog and inherited permissions",
  (row) =>
    Effect.gen(function* () {
      const { dispatch, run } = delegateTo(
        row.driver,
        row.declared === undefined ? {} : { skillInvocationPrefix: Effect.succeed(row.declared) },
        "scope" in row ? row.scope : undefined,
      );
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
          task: `${row.prefix}custom-review\nInspect the current diff`,
          modelSelection: { instanceId, model: "fixture-model" },
          runtimeMode: "approval-required",
          interactionMode: "plan",
          completionWake: "always",
        }),
      );
    }),
);

it.effect("copies the selected skill's file into the delegated thread once", () => {
  const { dispatch, layer } = delegateTo("codex", { skillInvocationPrefix: Effect.succeed("$") });
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { attachmentsDir } = yield* ServerConfig.ServerConfig;
    const attachment = ChatFileAttachment.make({
      type: "file",
      id: ChatAttachmentId.make(createAttachmentId(input.thread.id, "txt")!),
      name: "review.txt",
      mimeType: "text/plain",
      sizeBytes: 3,
    });
    const path = resolveAttachmentPath({ attachmentsDir, attachment })!;
    yield* fs.writeFileString(path, "abc");
    const run = delegateSelectedSkills({
      ...input,
      message: { ...input.message, attachments: [attachment] },
    });
    yield* run;
    yield* run;
    expect(dispatch).toHaveBeenCalledTimes(1);
    const command = dispatch.mock.calls[0]![0];
    if (command.type !== "delegated_task.request" || !("attachments" in command))
      throw new Error("Missing delegated task");
    const child = (yield* IdAllocator.IdAllocatorV2).derive.delegatedTaskThread(command);
    expect(command.attachments).toEqual([{ ...attachment, id: expect.any(String) }]);
    expect(parseThreadSegmentFromAttachmentId(command.attachments![0]!.id)).toBe(
      toSafeThreadAttachmentSegment(child),
    );
    expect(yield* fs.readFileString(path)).toBe("abc");
  }).pipe(Effect.provide(layer));
});

// OpenCode 1 would read `$name` as plain text, so its adapter reports no prefix.
it.effect("rejects a skill on an instance that cannot run one in a child", () =>
  Effect.gen(function* () {
    const { dispatch, run } = delegateTo("opencode", {
      skillInvocationPrefix: Effect.undefined,
    });
    const failure = yield* Effect.flip(run);
    expect(failure.message).toBe(
      `Provider ${instanceId} cannot run skill ${skill} in a child thread.`,
    );
    expect(dispatch).not.toHaveBeenCalled();
  }),
);
