import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type WorklogChangeCursor, WorklogEntryId } from "@t3tools/contracts/worklog";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as Tool from "effect/ai/Tool";

import * as WorklogService from "../../../worklog/WorklogService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as WorklogHandlers from "./handlers.ts";
import { WorklogToolkit } from "./tools.ts";

it("exports provider-compatible object schemas for all Worklog tools", () => {
  for (const tool of Object.values(WorklogToolkit.tools)) {
    const schema = Tool.getJsonSchema(tool) as {
      readonly type?: unknown;
      readonly anyOf?: unknown;
      readonly oneOf?: unknown;
    };
    expect(schema.type, `${tool.name} must export a top-level object schema`).toBe("object");
    expect(schema.anyOf).toBeUndefined();
    expect(schema.oneOf).toBeUndefined();
  }
});

it.effect("worklog_query_local serves only this environment's own entries", () =>
  Effect.gen(function* () {
    const seenQueries: Array<WorklogService.QueryWorklogInput | undefined> = [];
    const seenChanges: Array<{ after: WorklogChangeCursor | null; limit: number }> = [];
    const callerThreadId = ThreadId.make("thread:worklog-caller");
    const cursor = { updatedAt: "2026-12-06T10:00:00.000Z", id: WorklogEntryId.make("wl-1") };

    const mockWorklog = WorklogService.WorklogService.of({
      queryWorklog: (input?: WorklogService.QueryWorklogInput) =>
        Effect.sync(() => {
          seenQueries.push(input);
          return { entries: [], blocks: [], dailySummaries: [], dayLayouts: {} };
        }),
      listLocalChanges: (after: WorklogChangeCursor | null, limit: number) =>
        Effect.sync(() => {
          seenChanges.push({ after, limit });
          return { entries: [], nextCursor: after };
        }),
    } as unknown as WorklogService.WorklogService["Service"]);

    const layer = McpToolAccess.HandlersLayer.layer(WorklogHandlers.layer).pipe(
      Layer.provideMerge(
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("env:worklog"),
          requestNamespace: `provider:${callerThreadId}`,
          thread: {
            threadId: callerThreadId,
            providerSessionId: `provider:${callerThreadId}`,
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 0,
        }),
      ),
      Layer.provideMerge(Layer.succeed(WorklogService.WorklogService, mockWorklog)),
    );

    const filter = { since: "2026-12-01T00:00:00.000Z" };
    const results = yield* Effect.gen(function* () {
      const toolkit = yield* WorklogToolkit;
      const run = (input: Parameters<typeof toolkit.handle<"worklog_query_local">>[1]) =>
        toolkit.handle("worklog_query_local", input).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );
      return [yield* run({ filter }), yield* run({ changes: { after: cursor, limit: 10_000 } })];
    }).pipe(Effect.provide(layer));

    expect(results).toEqual([{ entries: [] }, { entries: [], nextCursor: cursor }]);
    expect(seenQueries).toEqual([{ filter, includePeers: false }]);
    expect(seenChanges).toEqual([{ after: cursor, limit: 500 }]);
  }),
);
