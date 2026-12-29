import type { ThreadId } from "@t3tools/contracts";
import { restoreHistoryBodies } from "@t3tools/shared/orchestrationV2DedupedBodies";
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

const DEFAULT_THREAD_HISTORY_TIMEOUT_MS = 6_000;

export const fetchEnvironmentThreadHistoryPage = Effect.fn(
  "clientRuntime.state.fetchEnvironmentThreadHistoryPage",
)(function* (input: {
  readonly prepared: PreparedConnection;
  readonly threadId: ThreadId;
  readonly cursor: string;
  readonly throughEntryId?: string | undefined;
  readonly view?: "conversation" | "activity" | "work" | undefined;
  readonly signer: Option.Option<ManagedRelay.ManagedRelayDpopSigner["Service"]>;
  readonly remoteAuthorization?: Option.Option<RemoteEnvironmentAuthorization["Service"]>;
  readonly timeoutMs?: number;
}) {
  const load = (dedupe: boolean) => {
    const endpoint = {
      params: { threadId: input.threadId },
      query: {
        cursor: input.cursor,
        compactIds: "1",
        ...(dedupe ? { dedupeBodies: "1" } : {}),
        ...(input.throughEntryId === undefined ? { deferWork: "1" } : {}),
        ...(input.view === undefined ? {} : { view: input.view }),
        ...(input.throughEntryId === undefined ? {} : { throughEntryId: input.throughEntryId }),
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
  const dedupe = input.view === undefined || input.view === "activity";
  const page = restoreHistoryBodies(yield* load(dedupe), input.threadId);
  if (page) return page;
  if (dedupe) {
    const full = restoreHistoryBodies(yield* load(false), input.threadId);
    if (full) return full;
  }
  return yield* new RemoteEnvironmentAuthFetchError({
    ...translatableMessage(msg("Could not load earlier activity.")),
    cause: "Missing subagent history record",
  });
});
