/// <reference lib="dom" />
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { PmBoardWorkerSummary } from "@t3tools/contracts/pm";
import { expect } from "e2e";
import * as Effect from "effect/Effect";

import { T3_HOME } from "../e2e.config.ts";
import { environmentId, rpcClient, runPromise, test, WEB } from "./t3.ts";

// Run with T3_SCENARIO_TIMEZONE=Asia/Tokyo.
test(
  "PM Board shows the worker's UTC elapsed time in JST",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("Elapsed time example");
    const thread = await t3.thread({ project, title: "PM example", messages: ["Prepare a plan"] });
    const origin = app.baseUrl ?? "";
    const threadId = ThreadId.make(thread.threadId);
    const [snapshot, projectId] = await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T3_HOME, origin);
        const board = yield* client[WS_METHODS.pmGetBoard]({ pmThreadId: threadId });
        const { thread } = yield* client["orchestration.getThreadProjection"]({ threadId });
        return [board, thread.projectId] as const;
      }).pipe(Effect.scoped),
    );
    const worker: PmBoardWorkerSummary = {
      threadId: ThreadId.make("elapsed-time-worker"),
      environmentId: EnvironmentId.make(await runPromise(environmentId(origin))),
      projectId,
      title: "Elapsed time worker",
      status: "running",
      targetRepoRole: null,
      providerInstanceId: null,
      turnCount: 1,
      lastMessagePreview: null,
      startedAt: "2026-12-03T13:40:30.000Z",
      updatedAt: "2026-12-03T13:40:30.000Z",
    };
    await t3.open(thread);
    await browser.addInitScript(
      ({ board, method, now }) => {
        const NativeDate = Date;
        window.Date = new Proxy(NativeDate, {
          construct: (target, args) => Reflect.construct(target, args.length === 0 ? [now] : args),
          get: (target, key) => (key === "now" ? () => now : Reflect.get(target, key)),
        });

        const send = WebSocket.prototype.send;
        WebSocket.prototype.send = function (data) {
          const request: { _tag: string; tag: string; id: string } | null =
            typeof data === "string" ? JSON.parse(data) : null;
          if (request?._tag !== "Request" || request.tag !== method) return send.call(this, data);
          queueMicrotask(() => {
            this.dispatchEvent(
              new MessageEvent("message", {
                data: JSON.stringify({
                  _tag: "Exit",
                  requestId: request.id,
                  exit: { _tag: "Success", value: board },
                }),
              }),
            );
          });
        };
      },
      {
        board: {
          ...snapshot,
          role: "pm",
          workers: [worker],
          delegatedTasks: [],
          delegatedTaskCount: 0,
        },
        method: WS_METHODS.pmGetBoard,
        now: Date.parse("2026-12-03T13:42:00.000Z"),
      },
    );

    await browser.reload();
    const timezone = await browser.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
    if (timezone !== "Asia/Tokyo") throw new Error(`Expected Asia/Tokyo, got ${timezone}`);
    await screen.getByRole("button", "PM Board", { exact: true }).tap();
    const row = screen.getByRole("button", /Elapsed time worker/);
    await row.waitFor();
    await app.screenshot("worker-elapsed-time");
    await expect(row).toContainText("1m 30s");
  },
);
