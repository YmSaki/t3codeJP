import { CommandId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import {
  isUserSkillMessage,
  matchComposerDelegatedSkillMentions,
  selectedSkillMentions,
} from "@t3tools/shared/composerTrigger";
import {
  isDelegatableProviderSkill,
  SHARED_SKILL_SCOPE,
  supportsProviderSkillDelegation,
} from "@t3tools/shared/inlineSkills";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { resolveRuntimeMode } from "../mcp/delegatedTaskModes.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { inlineSharedSkills } from "../skills/SharedSkills.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import { dispatchDelegatedTask } from "./ThreadMessageIntake.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

class ProviderSkillDelegationError extends Schema.TaggedError<ProviderSkillDelegationError>()(
  "ProviderSkillDelegationError",
  { message: Schema.String },
) {}

export const delegateSelectedSkills = Effect.fn("ProviderSkillDelegation.delegateSelectedSkills")(
  function* (input: {
    readonly thread: Pick<
      OrchestrationV2AppThread,
      "id" | "projectId" | "worktreePath" | "runtimeMode" | "interactionMode"
    >;
    readonly run: Pick<OrchestrationV2Run, "id" | "rootNodeId">;
    readonly message: Parameters<typeof selectedSkillMentions>[0] &
      Pick<OrchestrationV2ConversationMessage, "attachments">;
    readonly text: string;
  }) {
    const mentions = selectedSkillMentions(input.message);
    if (mentions.length === 0 || input.run.rootNodeId === null) return input.text;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const registry = yield* ProviderRegistry.ProviderRegistry;
    const adapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
    const projects = yield* ProjectService.ProjectService;
    const { thread, run } = input;
    const rootNodeId = input.run.rootNodeId;
    const cwd =
      thread.worktreePath ??
      Option.getOrUndefined(yield* projects.getById(thread.projectId, { includeDeleted: true }))
        ?.workspaceRoot;
    const scanCwd = cwd === undefined ? undefined : yield* projects.workspaceScanDirectory(cwd);
    const argumentsText = Array.from(matchComposerDelegatedSkillMentions(input.text))
      .reduceRight(
        (text, mention) => text.slice(0, mention.start) + text.slice(mention.end),
        input.text,
      )
      .trim();
    const commands = new Map<string, (typeof mentions)[number]>();
    for (const mention of mentions) {
      commands.set(`${encodeURIComponent(mention.instanceId)}/${mention.name}`, mention);
    }
    const requests = yield* Effect.forEach(commands, ([key, mention]) =>
      Effect.gen(function* () {
        const commandId = CommandId.make(`command:skill-delegation:${run.id}:${key}`);
        if (yield* threads.hasReceipt(commandId)) return undefined;
        const instanceId = ProviderInstanceId.make(mention.instanceId);
        yield* threads.assertProviderInstanceEnabled({
          projectId: thread.projectId,
          commandId,
          instanceId,
        });
        const providers =
          cwd === undefined
            ? yield* registry.getProviders
            : yield* registry.refreshWorkspaceSnapshot({
                instanceId,
                cwd,
                ...(scanCwd === undefined ? {} : { scanCwd }),
              });
        const provider = providers.find((candidate) => candidate.instanceId === instanceId);
        const unavailable = new ProviderSkillDelegationError({
          message: `Provider ${instanceId} is unavailable for skill ${mention.name}.`,
        });
        if (provider === undefined || !supportsProviderSkillDelegation(provider)) {
          return yield* unavailable;
        }
        const adapter = yield* adapters.get(instanceId).pipe(Effect.mapError(() => unavailable));
        const prefix =
          adapter.skillInvocationPrefix === undefined ? "/" : yield* adapter.skillInvocationPrefix;
        if (prefix === undefined) {
          return yield* new ProviderSkillDelegationError({
            message: `Provider ${instanceId} cannot run skill ${mention.name} in a child thread.`,
          });
        }
        const workspace = provider.workspaceSnapshots?.find((snapshot) => snapshot.cwd === cwd);
        const skill = (workspace?.skills ?? provider.skills).find(
          (candidate) => candidate.name === mention.name,
        );
        if (skill === undefined || !isDelegatableProviderSkill(skill)) {
          return yield* new ProviderSkillDelegationError({
            message: `Skill ${mention.name} is no longer available on ${instanceId}.`,
          });
        }
        const model = (workspace?.models ?? provider.models)[0]?.slug;
        if (model === undefined) {
          return yield* new ProviderSkillDelegationError({
            message: `Provider ${instanceId} has no available model.`,
          });
        }
        const invocation = `${skill.scope === SHARED_SKILL_SCOPE ? "$" : prefix}${skill.name}`;
        const modelSelection = { instanceId, model };
        const runtimeMode = yield* resolveRuntimeMode(thread.runtimeMode, undefined, {
          modelSelection,
          supportedRuntimeModes: provider.supportedRuntimeModes,
        });
        return {
          type: "delegated_task.request",
          commandId,
          createdBy: "user",
          creationSource: input.message.creationSource,
          parentThreadId: thread.id,
          parentRunId: run.id,
          parentNodeId: rootNodeId,
          task: argumentsText ? `${invocation}\n${argumentsText}` : invocation,
          title: skill.displayName ?? skill.name,
          modelSelection,
          runtimeMode,
          interactionMode: thread.interactionMode,
          completionWake: "always",
        } as const;
      }),
    );
    for (const request of requests) {
      if (request !== undefined) yield* dispatchDelegatedTask(request, input.message.attachments);
    }
    const text = Array.from(matchComposerDelegatedSkillMentions(input.text)).reduceRight(
      (text, mention) => text.slice(0, mention.start) + mention.name + text.slice(mention.end),
      input.text,
    );
    return `${text}\n\n[T3 Code has started the selected skills in child threads. Wait for their completion messages before continuing the requested work.]`;
  },
);

export const prepareSharedSkillPrompt = Effect.fn(
  "ProviderSkillDelegation.prepareSharedSkillPrompt",
)(function* (input: {
  readonly message: Parameters<typeof selectedSkillMentions>[0];
  readonly opensThread: boolean;
  readonly instanceId: ProviderInstanceId;
  readonly cwd: string | null;
  readonly skip: boolean;
}) {
  const { message } = input;
  const unchanged = { text: message.text, instructions: "" };
  if (input.skip || !isUserSkillMessage(message) || !/\p{Sc}/u.test(message.text)) return unchanged;
  // A delegated child receives the selected name on the first line and the parent's arguments below.
  const child = message.senderThreadId !== undefined;
  const text = child ? (message.text.split("\n", 1)[0] ?? "") : message.text;
  if (child && (!input.opensThread || !/^\$[a-zA-Z0-9_-]+$/.test(text))) return unchanged;
  const registry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  if (Option.isNone(registry)) return unchanged;
  const provider = (yield* registry.value.getProviders).find(
    (candidate) => candidate.instanceId === input.instanceId,
  );
  if (!provider) return unchanged;
  const workspace = provider.workspaceSnapshots?.find((snapshot) => snapshot.cwd === input.cwd);
  const expanded = yield* inlineSharedSkills(text, workspace?.skills ?? provider.skills);
  return child ? { ...expanded, text: expanded.text + message.text.slice(text.length) } : expanded;
});
