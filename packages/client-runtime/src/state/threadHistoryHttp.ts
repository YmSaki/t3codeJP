import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  restoreHistoryBodies,
  restoreHistoryPageBodies,
} from "@t3tools/shared/orchestrationV2DedupedBodies";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { msg } from "gt-i18n";

import type { RemoteEnvironmentAuthorization } from "../authorization/service.ts";
import type { PreparedConnection } from "../connection/model.ts";
import { translatableMessage } from "../errors/translatable.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import { RemoteEnvironmentAuthFetchError } from "../rpc/http.ts";
import {
  executeAuthenticatedEnvironmentHttpRequest,
  withOrchestrationProtocolHeader,
} from "./environmentHttpAuth.ts";

// The deadline covers the body download, and a page of a long thread over a slow
// Tailscale or relay link can take far longer than the server needs to build it.
const DEFAULT_THREAD_HISTORY_TIMEOUT_MS = 60_000;

export const fetchEnvironmentThreadHistoryPage = Effect.fn(
  "clientRuntime.state.fetchEnvironmentThreadHistoryPage",
)(function* (input: {
  readonly prepared: PreparedConnection;
  readonly threadId: ThreadId;
  readonly cursor: string;
  readonly throughEntryId?: string | undefined;
  readonly throughStart?: boolean | undefined;
  readonly view?: "work" | undefined;
  readonly detach?: boolean | undefined;
  readonly deferTurns?: boolean | undefined;
  readonly signer: Option.Option<ManagedRelay.ManagedRelayDpopSigner["Service"]>;
  readonly remoteAuthorization?: Option.Option<RemoteEnvironmentAuthorization["Service"]>;
  readonly timeoutMs?: number;
}) {
  const load = (dedupe: boolean) => {
    const endpoint = {
      params: { threadId: input.threadId },
      query: {
        cursor: input.cursor,
        ...(dedupe ? { dedupeBodies: "1" } : {}),
        compactIds: "1",
        ...(dedupe ? { compactItemBodies: "1" } : {}),
        ...(input.view === undefined
          ? { deferWork: "1", ...(input.deferTurns === false ? {} : { deferTurns: "1" }) }
          : {}),
        ...(input.detach === true ? { detach: "1" } : {}),
        ...(input.view === undefined ? {} : { view: input.view }),
        ...(input.throughEntryId === undefined ? {} : { throughEntryId: input.throughEntryId }),
        ...(input.throughStart === true ? { throughStart: "1" as const } : {}),
      },
    };
    return executeAuthenticatedEnvironmentHttpRequest({
      ...input,
      group: "orchestration",
      method: "GET",
      url: (urls) => urls.threadHistoryPage(endpoint),
      timeoutMs: input.timeoutMs ?? DEFAULT_THREAD_HISTORY_TIMEOUT_MS,
      request: ({ client, headers }) =>
        client.threadHistoryPage({
          ...endpoint,
          headers: withOrchestrationProtocolHeader(headers),
        }),
    });
  };
  for (const dedupe of [true, false]) {
    const page = restoreHistoryBodies(yield* load(dedupe), input.threadId);
    if (!page) continue;
    const restored = restoreHistoryPageBodies(page);
    if (
      !restored.items.some(
        ({ item }) =>
          ((item.type === "assistant_message" || item.type === "user_message") &&
            item.textOmitted) ||
          (item.type === "checkpoint" && item.filesOmitted),
      )
    )
      return restored;
  }
  return yield* new RemoteEnvironmentAuthFetchError({
    ...translatableMessage(msg("Could not load earlier activity.")),
    cause: "Missing history record",
  });
});
