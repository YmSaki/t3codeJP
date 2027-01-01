import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_FILE_BYTES } from "@t3tools/contracts/chatAttachment";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { PreviewTabId } from "@t3tools/contracts/preview";
import {
  PREVIEW_RECORDING_STOP_TIMEOUT_MS,
  PreviewAutomationRecordingTransferError,
  PreviewAutomationRecordingDesktopUpdateRequiredError,
  PreviewAutomationRecordingArtifact,
  PreviewAutomationActInputs,
  type PreviewAutomationOperation,
  type PreviewAutomationOpenInput,
  type PreviewAutomationRecordingStatus,
  type PreviewAutomationResizeResult,
  type PreviewAutomationSetColorSchemeResult,
  type PreviewAutomationSnapshot,
  type PreviewAutomationSnapshotMetadata,
  type PreviewAutomationStatus,
} from "@t3tools/contracts/previewAutomation";
import type { ToolActivityIcon } from "@t3tools/contracts/providerRuntime";

import {
  parseAttachmentUuid,
  parseAttachmentFileExtension,
  PENDING_ATTACHMENT_THREAD_SEGMENT,
  toSafeThreadAttachmentSegment,
} from "../../../attachmentStore.ts";
import { resolveAttachmentRelativePath } from "../../../attachmentPaths.ts";
import { isDelegatedAppThread } from "@t3tools/contracts/orchestrationV2";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ServerConfig from "../../../config.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as PreviewAutomationBroker from "../../PreviewAutomationBroker.ts";
import { PreviewSnapshotToolkit, PreviewStandardToolkit, PreviewToolkit } from "./tools.ts";

/** Whether a preview the agent
 * said nothing about surfaces is the user's `browserAutoShowFloatingPreview`
 * preference, which is desktop-local and unreadable from here — filling in
 * `true` would silently override it for every `preview_open`.
 */
function normalizePreviewOpenInput(input: PreviewAutomationOpenInput): PreviewAutomationOpenInput {
  const open = input.open ?? input.show;
  return {
    ...input,
    ...(open === undefined ? {} : { open, show: open }),
    reuseExistingTab: input.reuseExistingTab ?? true,
  };
}

const invoke = Effect.fn("PreviewToolkit.invoke")(function* <A>(
  operation: PreviewAutomationOperation,
  input: unknown,
  timeoutMs?: number,
  tabId?: PreviewTabId,
): Effect.fn.Return<
  { result: A; toolIcon?: ToolActivityIcon },
  import("@t3tools/contracts/previewAutomation").PreviewAutomationError,
  McpInvocationContext.McpInvocationContext | PreviewAutomationBroker.PreviewAutomationBroker
> {
  const scope = yield* McpInvocationContext.requireThreadMcpCapability("preview");
  const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
  let targetTabId = tabId;
  const result = yield* broker.invoke<A>({
    onTargetTab: (resolvedTabId) => {
      targetTabId = resolvedTabId;
    },
    scope,
    operation,
    input,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(tabId === undefined ? {} : { tabId }),
  });
  if (["status", "open", "navigate", "snapshot"].includes(operation)) return { result };
  const statusTabId =
    (operation !== "evaluate" && typeof result === "object" && result !== null
      ? (result as { tabId?: PreviewTabId }).tabId
      : undefined) ?? targetTabId;
  const page = yield* broker
    .invoke<Pick<PreviewAutomationStatus, "url">>({
      scope,
      operation: "status",
      input: { urlOnly: true },
      timeoutMs: 500,
      updateCurrentTab: false,
      ...(statusTabId === undefined ? {} : { tabId: statusTabId }),
    })
    .pipe(Effect.orElseSucceed(() => null));
  return {
    result,
    ...(page?.url && /^https?:\/\//i.test(page.url) && page.url.length <= 4096
      ? { toolIcon: { _tag: "website" as const, pageUrl: page.url } }
      : {}),
  };
});

const invokeTargeted = <A extends object>(
  operation: PreviewAutomationOperation,
  input: {
    readonly tabId?: PreviewTabId | undefined;
    readonly [key: string]: unknown;
  },
  timeoutMs?: number,
) => {
  const { tabId, ...operationInput } = input;
  return invoke<A>(operation, operationInput, timeoutMs, tabId).pipe(
    Effect.map(({ result, toolIcon }) => ({
      ...result,
      ...(toolIcon ? { toolIcon } : {}),
    })),
  );
};

const decodeActInput = Record.map(PreviewAutomationActInputs, (schema) =>
  Schema.decodeUnknownEffect(schema),
);

const UploadedRecordingArtifact = Schema.Struct({
  ...PreviewAutomationRecordingArtifact.fields,
  uploadedAttachmentId: Schema.optional(Schema.String),
});
const decodeUploadedRecordingArtifact = Schema.decodeUnknownEffect(UploadedRecordingArtifact);

export const claimPreviewRecording = Effect.fn("PreviewToolkit.claimRecording")(function* (
  threadId: ThreadId,
  response: unknown,
) {
  const artifact = yield* decodeUploadedRecordingArtifact(response).pipe(
    Effect.mapError(
      (cause) =>
        new PreviewAutomationRecordingTransferError({
          threadId,
          cause,
        }),
    ),
  );
  if (!artifact.uploadedAttachmentId) {
    return yield* new PreviewAutomationRecordingDesktopUpdateRequiredError({ threadId });
  }
  const config = yield* ServerConfig.ServerConfig;
  const uuid = parseAttachmentUuid(artifact.uploadedAttachmentId);
  const extension = parseAttachmentFileExtension(artifact.uploadedAttachmentId);
  const threadSegment = toSafeThreadAttachmentSegment(threadId);
  const pendingId = `${PENDING_ATTACHMENT_THREAD_SEGMENT}-${uuid}-${extension}`;
  if (!uuid || !extension || !threadSegment || artifact.uploadedAttachmentId !== pendingId) {
    return yield* new PreviewAutomationRecordingTransferError({
      threadId,
    });
  }
  const finalId = `${threadSegment}-${uuid}-${extension}`;
  const currentPath = resolveAttachmentRelativePath({
    attachmentsDir: config.attachmentsDir,
    relativePath: `${pendingId}.${extension}`,
  });
  const finalPath = resolveAttachmentRelativePath({
    attachmentsDir: config.attachmentsDir,
    relativePath: `${finalId}.${extension}`,
  });
  if (!currentPath || !finalPath) {
    return yield* new PreviewAutomationRecordingTransferError({ threadId });
  }
  const fileSystem = yield* FileSystem.FileSystem;
  const validateFile = (filePath: string) =>
    fileSystem.stat(filePath).pipe(
      Effect.filterOrFail(
        (stat) =>
          stat.type === "File" &&
          Number(stat.size) === artifact.sizeBytes &&
          artifact.sizeBytes > 0 &&
          artifact.sizeBytes <= PROVIDER_SEND_TURN_MAX_FILE_BYTES,
        () => new PreviewAutomationRecordingTransferError({ threadId }),
      ),
    );
  yield* Effect.gen(function* () {
    yield* validateFile(currentPath);
    yield* fileSystem.rename(currentPath, finalPath);
  }).pipe(
    Effect.catchIf(
      (cause) =>
        cause._tag !== "PreviewAutomationRecordingTransferError" &&
        cause.reason._tag === "NotFound",
      () => validateFile(finalPath),
    ),
    Effect.mapError((cause) => new PreviewAutomationRecordingTransferError({ threadId, cause })),
  );
  const { uploadedAttachmentId: _uploadedAttachmentId, ...recording } = artifact;
  return { ...recording, id: finalId, path: finalPath };
});

const chromeFailure = () =>
  new OrchestratorMcpFailure({
    code: "invalid_request",
    message: "Chrome action unavailable, declined or unconfirmed. Do not retry or switch browsers.",
  });

const invokeChrome = Effect.fn("PreviewToolkit.chrome")(function* (
  action: "open" | "status",
  url?: string,
) {
  const scope = yield* McpInvocationContext.requireThreadMcpCapability("preview");
  const { chrome } = yield* PreviewAutomationBroker.PreviewAutomationBroker;
  if (!chrome || scope.client || scope.thread.subagent) return yield* chromeFailure();
  const threads = yield* ThreadManagement.ThreadManagementService;
  const { threadId, providerInstanceId } = scope.thread;
  const readTurn = Effect.gen(function* () {
    const shell = yield* threads.getThreadShell(threadId);
    if (
      !shell?.activeRunId ||
      shell.deletedAt ||
      shell.archivedAt ||
      shell.providerInstanceId !== providerInstanceId
    )
      return;
    // A steer keeps the original message ID. A stop can precede the terminal run event.
    const { thread, runs, messages, turnItems } = yield* threads.getThreadRecords(
      threadId,
      ["runs", "messages", "turnItems"],
      {
        runIds: [shell.activeRunId],
        messageRunIds: [shell.activeRunId],
        messageRoles: ["user"],
        recentMessageLimit: 2,
        turnItemRunIds: [shell.activeRunId],
        turnItemTypes: ["run_interrupt_request"],
      },
    );
    if (
      isDelegatedAppThread(thread) ||
      thread.linkOrigin ||
      thread.launchedFrom ||
      thread.workflowRun ||
      thread.lineage.workflowStep
    )
      return;
    const run = runs.find((candidate) => candidate.id === shell.activeRunId);
    if (
      run?.status !== "running" ||
      messages.length !== 1 ||
      messages[0]?.id !== run.userMessageId ||
      messages[0].createdBy !== "user" ||
      messages[0].runId !== run.id ||
      turnItems.some((item) => item.status !== "cancelled") ||
      run.delegatedTaskId ||
      run.delegatedCompletion
    )
      return;
    return { runId: run.id, messageId: run.userMessageId };
  }).pipe(Effect.orElseSucceed(() => undefined));
  const turn = yield* readTurn;
  if (!turn) return yield* chromeFailure();
  const invalidated = threads.streamDomainEvents.pipe(
    Stream.filter(
      (event) =>
        event.threadId === threadId &&
        ((event.type === "run.updated" &&
          event.payload.id === turn.runId &&
          event.payload.status !== "running") ||
          (event.type === "turn-item.updated" &&
            event.payload.runId === turn.runId &&
            event.payload.type === "run_interrupt_request") ||
          (event.type === "message.updated" &&
            event.payload.runId === turn.runId &&
            event.payload.role === "user" &&
            event.payload.id !== turn.messageId)),
    ),
    Stream.runHead,
    Effect.ignore,
    Effect.as("failed" as const),
  );
  const outcome = yield* Effect.raceFirst(
    invalidated,
    chrome(scope, {
      threadId,
      ...turn,
      action,
      url,
      stillActive: Effect.map(
        readTurn,
        (current) => current?.runId === turn.runId && current.messageId === turn.messageId,
      ),
    }),
  );
  if (outcome === "failed") return yield* chromeFailure();
  return {
    available: true,
    visible: false,
    tabId: null,
    url: null,
    title: null,
    loading: outcome === "loading",
    notVisibleReason: "Dedicated Chrome background tab. Only loading status is available.",
  } satisfies PreviewAutomationStatus;
});

const handlers = {
  preview_dialog: McpToolAccess.actsAsCaller((input) =>
    invokeTargeted<PreviewAutomationStatus>("dialog", input),
  ),
  preview_status: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      if (input?.browser === "chrome") {
        if (input.tabId !== undefined) return yield* chromeFailure();
        return yield* invokeChrome("status");
      }
      return yield* invokeTargeted<PreviewAutomationStatus>("status", input ?? {});
    }),
  ),
  // Models often pass a dev server as both `url` and `target`; the target knows the environment.
  preview_open: McpToolAccess.actsAsCaller(({ target, url, browser, ...input }) =>
    Effect.gen(function* () {
      if (browser === "chrome") {
        if (
          !url ||
          target ||
          input.tabId ||
          input.open ||
          input.show ||
          input.profileId ||
          input.reuseExistingTab
        )
          return yield* chromeFailure();
        return yield* invokeChrome("open", url);
      }
      const opened = yield* invokeTargeted<PreviewAutomationStatus>(
        "open",
        normalizePreviewOpenInput(
          target === undefined && url !== undefined ? { ...input, url } : input,
        ),
      );
      if (target === undefined || opened.tabId === null) return opened;
      return yield* invokeTargeted<PreviewAutomationStatus>("navigate", {
        target,
        tabId: opened.tabId,
        ...((input.open ?? input.show) === true
          ? { [PreviewAutomationBroker.explicitReveal]: true }
          : {}),
      });
    }),
  ),
  preview_navigate: McpToolAccess.actsAsCaller((input) =>
    invokeTargeted<PreviewAutomationStatus>("navigate", input, input.timeoutMs),
  ),
  preview_resize: McpToolAccess.actsAsCaller((input) =>
    invokeTargeted<PreviewAutomationResizeResult>("resize", input, input.timeoutMs),
  ),
  preview_set_appearance: McpToolAccess.actsAsCaller((input) =>
    invokeTargeted<PreviewAutomationSetColorSchemeResult>("setColorScheme", input),
  ),
  preview_snapshot: McpToolAccess.readsAsCaller((input) => {
    const { includeImage, save, ...operationInput } = input ?? {};
    // The saved file is for people, so it keeps the resolution the agent's image is capped below.
    return invokeTargeted<PreviewAutomationSnapshot | PreviewAutomationSnapshotMetadata>(
      "snapshot",
      {
        ...operationInput,
        ...(save === true ? { fullScreenshot: true } : {}),
        ...(includeImage === true || save === true ? {} : { pixelsRequired: false }),
      },
    );
  }),
  preview_act: McpToolAccess.actsAsCaller(({ action, ...input }) =>
    // The flat schema offers modifiers to every action; decoding would silently drop them.
    (input.modifiers !== undefined && !("modifiers" in PreviewAutomationActInputs[action].fields)
      ? Effect.fail(
          new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `${action} does not take modifiers; only press does.`,
          }),
        )
      : decodeActInput[action](input).pipe(
          Effect.mapError(
            (cause) =>
              new OrchestratorMcpFailure({ code: "invalid_request", message: cause.message }),
          ),
        )
    ).pipe(
      Effect.flatMap((decoded) =>
        invokeTargeted<object>(
          action,
          decoded,
          "timeoutMs" in decoded ? decoded.timeoutMs : undefined,
        ),
      ),
    ),
  ),
  preview_evaluate: McpToolAccess.actsAsCaller(({ tabId, ...input }) =>
    invoke<unknown>("evaluate", input, undefined, tabId).pipe(
      Effect.map(({ result, toolIcon }) => ({
        value: result ?? null,
        ...(toolIcon ? { toolIcon } : {}),
      })),
    ),
  ),
  preview_wait_for: McpToolAccess.readsAsCaller((input) =>
    invokeTargeted<object>("waitFor", input, input.timeoutMs),
  ),
  preview_recording_start: McpToolAccess.actsAsCaller((input) =>
    invokeTargeted<PreviewAutomationRecordingStatus>("recordingStart", input ?? {}).pipe(
      Effect.map((status) => ({ ...status, maxSizeBytes: PROVIDER_SEND_TURN_MAX_FILE_BYTES })),
    ),
  ),
  preview_recording_stop: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.requireThreadMcpCapability("preview");
      const { tabId, ...operationInput } = input;
      const response = yield* invoke<unknown>(
        "recordingStop",
        { ...operationInput, transferToEnvironment: true },
        PREVIEW_RECORDING_STOP_TIMEOUT_MS,
        tabId,
      );
      const artifact = yield* claimPreviewRecording(scope.thread.threadId, response.result);
      return { ...artifact, ...(response.toolIcon ? { toolIcon: response.toolIcon } : {}) };
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof PreviewToolkit.tools>;

const { preview_snapshot, ...standardHandlers } = handlers;

export const layerStandard = McpToolAccess.toLayer(PreviewStandardToolkit, standardHandlers);

export const layerSnapshot = McpToolAccess.toLayer(PreviewSnapshotToolkit, {
  preview_snapshot,
});
