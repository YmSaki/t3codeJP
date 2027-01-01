import { describe, expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ChromeExtensionChannel from "../../../preview/ChromeExtensionChannel.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import * as Queue from "effect/Queue";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import { connectExtension, hello } from "../../../preview/ChromeExtensionChannel.testkit.ts";
import {
  EnvironmentId,
  EventId,
  MessageId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { PreviewTabId } from "@t3tools/contracts/preview";
import type { PreviewAutomationRequest } from "@t3tools/contracts/previewAutomation";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Function from "effect/Function";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import { createPendingAttachmentId } from "../../../attachmentStore.ts";
import * as ServerConfig from "../../../config.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  liveThreadsLayer,
  idleThreadProjection,
  liveThreadShell,
} from "../../McpToolAccess.testkit.ts";
import * as PreviewAutomationBroker from "../../PreviewAutomationBroker.ts";
import { claimPreviewRecording, layerStandard } from "./handlers.ts";
import { PreviewStandardToolkit } from "./tools.ts";

const withPreviewScope = Function.flow(
  Effect.provideService(McpInvocationContext.McpInvocationContext, {
    environmentId: EnvironmentId.make("environment-1"),
    requestNamespace: "provider-session-1",
    thread: {
      threadId: ThreadId.make("thread-1"),
      providerSessionId: "provider-session-1",
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
    client: undefined,
    capabilities: new Set(["preview"] as const),
    issuedAt: 1,
  }),
  Effect.provide(
    Layer.mergeAll(PreviewAutomationBroker.layer, liveThreadsLayer).pipe(
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  ),
);

it.effect("preview_open navigates the opened tab to a dev server in one tool call", () =>
  Effect.gen(function* () {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
    const connected = yield* Deferred.make<void>();
    const tabId = PreviewTabId.make("opened-tab");
    const target = {
      kind: "environment-port" as const,
      port: 3000,
      path: "/settings?tab=account",
    };
    const requests: PreviewAutomationRequest[] = [];
    const status = {
      available: true,
      visible: false,
      tabId,
      url: "http://localhost:3000/settings?tab=account",
      title: "Settings",
      loading: false,
    };
    const events = yield* broker.connect({
      clientId: "client-1",
      environmentId: scope.environmentId,
    });
    yield* Stream.runForEach(events, (event) => {
      if (event.type === "connected") return Deferred.succeed(connected, undefined);
      requests.push(event.request);
      return broker.respond({
        clientId: "client-1",
        connectionId: event.connectionId,
        requestId: event.request.requestId,
        ok: true,
        result: event.request.operation === "open" ? { ...status, url: "about:blank" } : status,
      });
    }).pipe(Effect.forkScoped);
    yield* Deferred.await(connected);
    const toolkit = yield* PreviewStandardToolkit.pipe(
      Effect.provide(McpToolAccess.HandlersLayer.layer(layerStandard)),
    );
    const results = yield* toolkit
      .handle("preview_open", {
        url: "http://localhost:3000",
        target,
        open: false,
        reuseExistingTab: false,
      })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(results.at(-1)?.result).toEqual(status);
    expect(requests.map(({ operation, input }) => ({ operation, input }))).toEqual([
      { operation: "open", input: { open: false, show: false, reuseExistingTab: false } },
      { operation: "navigate", input: { target } },
    ]);
    expect(requests[1]?.tabId).toBe(tabId);
    expect(requests[1]?.tabIdExplicit).toBe(true);
    // A Chrome refusal must never visit the connected preview host.
    const failures = yield* Effect.all([
      toolkit
        .handle("preview_open", { browser: "chrome", url: "https://example.test" })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.flip),
      toolkit
        .handle("preview_open", { browser: "chrome", url: "https://example.test", tabId })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.flip),
      toolkit
        .handle("preview_status", { browser: "chrome" })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.flip),
    ]);
    for (const failure of failures) expect(failure).toMatchObject({ code: "invalid_request" });
    expect(requests).toHaveLength(2);
  }).pipe(withPreviewScope),
);

it.effect("only a live local turn can obtain Chrome loading state, including after consent", () =>
  Effect.gen(function* () {
    const scope = yield* McpInvocationContext.requireThreadMcpCapability("preview");
    const { threadId, providerInstanceId } = scope.thread;
    const shell = liveThreadShell(threadId);
    const runId = shell.activeRunId!;
    const messageId = MessageId.make("chrome-user");
    const threads = yield* ThreadManagement.ThreadManagementService;
    const sessions = yield* McpProviderSessions.McpProviderSessions;
    yield* sessions.set({
      ...scope.thread,
      environmentId: scope.environmentId,
      browserToolsAvailable: true,
      endpoint: "http://localhost",
      authorizationHeader: "test",
    });
    const channel = yield* ChromeExtensionChannel.ChromeExtensionChannel;
    const broker = yield* PreviewAutomationBroker.make;
    const extension = yield* connectExtension(channel);
    yield* extension.send(hello());
    yield* extension.nextJson;
    const local = channel.localClient();
    const status = yield* local.status.pipe(Stream.runHead, Effect.map(Option.getOrThrow));
    if (status.state !== "connected" || !status.control) throw new Error("missing local control");
    const { connectionId } = status.control;
    yield* local.control({ action: "enable", connectionId });
    yield* local.sent(threadId, messageId, runId);
    const prompt = local.status.pipe(
      Stream.map((s) => (s.state === "connected" ? s.control?.pending : undefined)),
      Stream.filter((x) => x !== undefined),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );
    const message = {
      id: messageId,
      threadId,
      runId,
      nodeId: null,
      role: "user",
      createdBy: "user",
      creationSource: "web",
      text: "Open https://example.test/ in Chrome on this PC.",
      attachments: [],
      streaming: false,
      createdAt: shell.createdAt,
      updatedAt: shell.createdAt,
    } as const;
    const stop = {
      id: TurnItemId.make("stop"),
      type: "run_interrupt_request",
      threadId,
      runId,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed",
      title: null,
      message: "stop",
      startedAt: shell.createdAt,
      completedAt: shell.createdAt,
      updatedAt: shell.createdAt,
    } as const;
    const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    let phase: "live" | "stopped" | "steered" = "live";
    const toolkit = yield* PreviewStandardToolkit.pipe(
      Effect.provide(McpToolAccess.HandlersLayer.layer(layerStandard)),
    );
    const result = yield* Effect.gen(function* () {
      const opened = yield* toolkit
        .handle("preview_open", { browser: "chrome", url: "https://example.test/" })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.forkChild);
      const allow = Effect.gen(function* () {
        const pending = yield* prompt;
        expect(yield* extension.queued).toBe(0);
        expect(
          yield* local.control({ action: "allow", connectionId, requestId: pending.requestId }),
        ).toBe(true);
      });
      yield* allow;
      const action = yield* extension.nextAction;
      expect(action).toMatchObject({ type: "open", url: "https://example.test/" });
      yield* extension.send(
        JSON.stringify({ type: "result", requestId: action.requestId, outcome: "loading" }),
      );
      const response = yield* Fiber.join(opened);
      const check = toolkit
        .handle("preview_status", { browser: "chrome" })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.flip);
      for (const change of ["stopped", "steered"] as const) {
        phase = change;
        expect(yield* Effect.raceFirst(check, prompt)).toMatchObject({ code: "invalid_request" });
      }
      phase = "live";
      const base = { threadId, runId, occurredAt: shell.createdAt };
      for (const event of [
        { ...base, id: EventId.make("stop"), type: "turn-item.updated", payload: stop },
        {
          ...base,
          id: EventId.make("steer"),
          type: "message.updated",
          payload: { ...message, id: MessageId.make("remote") },
        },
      ] as const) {
        const waiting = yield* check.pipe(Effect.forkChild);
        const { requestId } = yield* prompt;
        yield* Queue.offer(events, event);
        expect(yield* Fiber.join(waiting)).toMatchObject({ code: "invalid_request" });
        expect(yield* local.control({ action: "allow", connectionId, requestId })).toBe(false);
        const current = yield* local.status.pipe(Stream.runHead, Effect.map(Option.getOrThrow));
        expect(current.state === "connected" && current.control?.pending).toBeUndefined();
        expect(yield* extension.queued).toBe(0);
      }
      const checking = yield* check.pipe(Effect.forkChild);
      yield* prompt;
      yield* sessions.clear(threadId);
      yield* allow;
      expect(yield* Fiber.join(checking)).toMatchObject({ code: "invalid_request" });
      expect(yield* extension.queued).toBe(0);
      return response;
    }).pipe(
      Effect.provideService(PreviewAutomationBroker.PreviewAutomationBroker, broker),
      Effect.provideService(ThreadManagement.ThreadManagementService, {
        ...threads,
        streamDomainEvents: Stream.fromQueue(events),
        getThreadRecords: () =>
          Effect.succeed({
            ...idleThreadProjection(shell),
            messages:
              phase === "steered"
                ? [message, { ...message, id: MessageId.make("additional") }]
                : [message],
            turnItems: phase === "stopped" ? [stop] : [],
            runs: [
              {
                id: runId,
                threadId,
                ordinal: 1,
                providerInstanceId,
                modelSelection: shell.modelSelection,
                providerThreadId: null,
                userMessageId: messageId,
                rootNodeId: null,
                activeAttemptId: null,
                status: "running" as const,
                requestedAt: shell.createdAt,
                startedAt: shell.createdAt,
                completedAt: null,
                checkpointId: null,
                contextHandoffId: null,
              },
            ],
          }),
      }),
    );
    expect(result.at(-1)?.result).toMatchObject({
      loading: true,
      url: null,
      title: null,
      tabId: null,
    });
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        ChromeExtensionChannel.layer.pipe(Layer.provide(NodeCrypto.layer)),
        McpProviderSessions.layer,
        NodeServices.layer,
        NodeCrypto.layer,
      ),
    ),
    withPreviewScope,
  ),
);

describe("claimPreviewRecording", () => {
  it.effect("overlapping and repeated claims return the same retained recording", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const uploadedAttachmentId = createPendingAttachmentId(".webm");
      const pendingPath = path.join(config.attachmentsDir, `${uploadedAttachmentId}.webm`);
      yield* fileSystem.makeDirectory(config.attachmentsDir, { recursive: true });
      yield* fileSystem.writeFileString(pendingPath, "video!");
      const response = {
        id: "desktop-recording",
        tabId: "tab-1",
        path: "/desktop/recording.webm",
        mimeType: "video/webm",
        sizeBytes: 6,
        createdAt: "2026-09-07T00:00:00.000Z",
        uploadedAttachmentId,
      };
      const claim = claimPreviewRecording(ThreadId.make("thread-1"), response);
      const [first, second] = yield* Effect.all([claim, claim], { concurrency: "unbounded" });
      expect(first).toEqual(second);
      expect(yield* claim).toEqual(first);
      expect(yield* fileSystem.readFileString(first.path)).toBe("video!");
      expect(yield* fileSystem.exists(pendingPath)).toBe(false);
      const wrongThread = yield* claimPreviewRecording(ThreadId.make("thread-2"), response).pipe(
        Effect.result,
      );
      expect(wrongThread._tag).toBe("Failure");
      const wrongPath = yield* claimPreviewRecording(ThreadId.make("thread-1"), {
        ...response,
        uploadedAttachmentId: `../${uploadedAttachmentId}`,
      }).pipe(Effect.result);
      expect(wrongPath._tag).toBe("Failure");
    }).pipe(
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-preview-recording-" }).pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
  );

  it.effect("rejects an incomplete uploaded recording and keeps the pending file", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const uploadedAttachmentId = createPendingAttachmentId(".webm");
      const pendingPath = path.join(config.attachmentsDir, `${uploadedAttachmentId}.webm`);
      yield* fileSystem.makeDirectory(config.attachmentsDir, { recursive: true });
      yield* fileSystem.writeFileString(pendingPath, "video!");
      const response = {
        id: "desktop-recording",
        tabId: "tab-1",
        path: "/desktop/recording.webm",
        mimeType: "video/webm",
        sizeBytes: 5,
        createdAt: "2026-09-07T00:00:00.000Z",
        uploadedAttachmentId,
      };
      const failure = yield* claimPreviewRecording(ThreadId.make("thread-1"), response).pipe(
        Effect.flip,
      );
      expect(failure._tag).toBe("PreviewAutomationRecordingTransferError");
      expect(yield* fileSystem.exists(pendingPath)).toBe(true);
    }).pipe(
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-preview-recording-" }).pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
  );
});
