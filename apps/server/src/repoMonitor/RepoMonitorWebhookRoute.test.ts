// oxlint-disable-next-line effecttsgo/node-builtin-import -- The webhook fixture signs the request with Node crypto.
import * as NodeCrypto from "node:crypto";
import { expect, it } from "@effect/vitest";
import { NonNegativeInt, ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { RepoMonitorError } from "@t3tools/contracts/repoMonitor";
import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";

import { RepoMonitorSnapshotSource, runRepoMonitorPollCycle } from "./RepoMonitorRuntimeWiring.ts";
import { RepoMonitorService, make as makeService } from "./RepoMonitorService.ts";
import { makeRepoMonitorWebhookHandler } from "./RepoMonitorWebhookRoute.ts";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";

import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as SqlClient from "effect/sql/SqlClient";
import Migration0109 from "../persistence/Migrations/109_RepoMonitors.ts";
import Migration0117 from "../persistence/Migrations/117_RepoMonitorRuleModelSelection.ts";
import Migration0118 from "../persistence/Migrations/118_RepoMonitorPendingActions.ts";
import { RepoMonitorStore, layer as repoMonitorStoreLayer } from "./RepoMonitorStore.ts";

const repositoryLayer = Layer.mergeAll(
  Layer.mock(ProjectStore.ProjectStoreV2)({
    get: () => Effect.succeedSome({ workspaceRoot: "/work/repo" } as ProjectStore.ProjectRow),
  }),
  Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
    resolve: () =>
      Effect.succeed({
        canonicalKey: TrimmedNonEmptyString.make("github.com/o/r"),
        locator: {
          source: "git-remote",
          remoteName: TrimmedNonEmptyString.make("origin"),
          remoteUrl: TrimmedNonEmptyString.make("https://github.com/o/r"),
        },
      }),
  }),
);
const repository = { full_name: "O/R", html_url: "https://github.com/O/R" };

const SECRET = "test-repo-monitor-secret";

function signGitHub(body: string, secret: string): string {
  return `sha256=${NodeCrypto.createHmac("sha256", secret).update(body).digest("hex")}`;
}

function makeTestHandler(ingested: Array<unknown>) {
  const routeLayer = HttpRouter.add(
    "POST",
    "/api/repo-monitor/webhook/:projectId",
    makeRepoMonitorWebhookHandler(() => SECRET).pipe(Effect.orDie),
  );
  const serviceLayer = Layer.mock(RepoMonitorService)({
    ingestWebhookEvent: (input) =>
      Effect.sync(() => {
        ingested.push(input);
        return [];
      }),
  });
  const sourceLayer = Layer.mock(RepoMonitorSnapshotSource)({
    lastSelfAccountLogins: () => Effect.succeed([]),
  });
  const runtimeLayer = Layer.mergeAll(
    serviceLayer,
    sourceLayer,
    PlatformNodeCrypto.layer,
    repositoryLayer,
  );
  return {
    webHandler: HttpRouter.toWebHandler(routeLayer.pipe(Layer.provide(runtimeLayer))),
    runtimeLayer,
  };
}

it.effect("returns 401 on invalid signature, 202 on ignored event, and 200 on valid push", () =>
  Effect.gen(function* () {
    const ingested: Array<unknown> = [];
    const {
      webHandler: { handler, dispose },
      runtimeLayer,
    } = makeTestHandler(ingested);
    const ctx = yield* Layer.build(runtimeLayer);
    try {
      const payload = JSON.stringify({
        repository,
        ref: "refs/heads/main",
        after: "abc123",
        sender: { login: "alice", type: "User" },
      });

      const badRes = yield* Effect.promise(() =>
        handler(
          new Request(`http://localhost/api/repo-monitor/webhook/${ProjectId.make("proj:1")}`, {
            method: "POST",
            headers: {
              "x-github-event": "push",
              "x-hub-signature-256": "sha256=deadbeef",
            },
            body: payload,
          }),
          ctx,
        ),
      );
      expect(badRes.status).toBe(401);

      const ignoredRes = yield* Effect.promise(() =>
        handler(
          new Request(`http://localhost/api/repo-monitor/webhook/${ProjectId.make("proj:1")}`, {
            method: "POST",
            headers: {
              "x-github-event": "ping",
              "x-hub-signature-256": signGitHub("{}", SECRET),
            },
            body: "{}",
          }),
          ctx,
        ),
      );
      expect(ignoredRes.status).toBe(202);

      for (const badRepository of [
        null,
        { full_name: "o/other", html_url: "https://github.com/o/other" },
        { full_name: "o/r", html_url: "https://other.example/o/r" },
      ]) {
        const replay = JSON.stringify({ ...JSON.parse(payload), repository: badRepository });
        const rejected = yield* Effect.promise(() =>
          handler(
            new Request("http://localhost/api/repo-monitor/webhook/proj:1", {
              method: "POST",
              headers: {
                "x-github-event": "push",
                "x-hub-signature-256": signGitHub(replay, SECRET),
              },
              body: replay,
            }),
            ctx,
          ),
        );
        expect(rejected.status).toBe(403);
        expect(ingested).toHaveLength(0);
      }
      const okRes = yield* Effect.promise(() =>
        handler(
          new Request(`http://localhost/api/repo-monitor/webhook/${ProjectId.make("proj:1")}`, {
            method: "POST",
            headers: {
              "x-github-event": "push",
              "x-hub-signature-256": signGitHub(payload, SECRET),
            },
            body: payload,
          }),
          ctx,
        ),
      );
      expect(okRes.status).toBe(200);
      expect(ingested).toHaveLength(1);
    } finally {
      yield* Effect.promise(() => dispose());
    }
  }),
);

it.effect(
  "acknowledges durable admission without waiting for delivery, and rejects failed admission",
  () =>
    Effect.gen(function* () {
      yield* Migration0109.pipe(Effect.andThen(Migration0117), Effect.andThen(Migration0118));
      const store = yield* RepoMonitorStore;
      const sql = yield* SqlClient.SqlClient;
      let deliveries = 0;
      const attempted = yield* Deferred.make<void>();
      const releaseDelivery = yield* Deferred.make<void>();
      const service = yield* makeService({
        onActionTriggered: () =>
          Effect.sync(() => {
            deliveries++;
          }).pipe(
            Effect.andThen(Deferred.succeed(attempted, undefined)),
            Effect.andThen(Deferred.await(releaseDelivery)),
            Effect.as({ dispatchedThreadId: null }),
          ),
      });
      yield* service.upsertRule({
        projectId: ProjectId.make("proj:1"),
        name: TrimmedNonEmptyString.make("HTTP admission"),
        enabled: true,
        eventKinds: ["branch_push"],
        filter: {},
        actionKind: "notify_pm",
        cooldownSec: NonNegativeInt.make(0),
        promptTemplate: TrimmedNonEmptyString.make("Finding"),
      });
      const runtimeLayer = Layer.mergeAll(
        Layer.succeed(RepoMonitorService, service),
        Layer.mock(RepoMonitorSnapshotSource)({
          lastSelfAccountLogins: () => Effect.succeed([]),
          observe: () =>
            Effect.fail(new RepoMonitorError({ message: "Fixture observation failure" })),
        }),
        PlatformNodeCrypto.layer,
        repositoryLayer,
      );
      const ctx = yield* Layer.build(runtimeLayer);
      const { handler, dispose } = HttpRouter.toWebHandler(
        HttpRouter.add(
          "POST",
          "/api/repo-monitor/webhook/:projectId",
          makeRepoMonitorWebhookHandler(() => SECRET).pipe(Effect.orDie),
        ).pipe(Layer.provide(runtimeLayer)),
      );
      const request = (sha: string) => {
        const payload = JSON.stringify({
          repository,
          ref: "refs/heads/main",
          after: sha,
          sender: { login: "alice", type: "User" },
        });
        return new Request("http://localhost/api/repo-monitor/webhook/proj:1", {
          method: "POST",
          headers: { "x-github-event": "push", "x-hub-signature-256": signGitHub(payload, SECRET) },
          body: payload,
        });
      };
      try {
        const response = yield* Effect.raceFirst(
          Effect.promise(() => handler(request("accepted"), ctx)),
          Deferred.await(attempted).pipe(Effect.as(null)),
        );
        expect(response?.status).toBe(200);
        expect(yield* store.listPendingActions(ProjectId.make("proj:1"))).toHaveLength(1);
        expect(deliveries).toBe(0);
        yield* runRepoMonitorPollCycle().pipe(Effect.provide(ctx), Effect.forkChild);
        yield* Deferred.await(attempted);
        const concurrent = yield* Effect.promise(() => handler(request("while-delivering"), ctx));
        expect(concurrent.status).toBe(200);
        expect(yield* store.listPendingActions(ProjectId.make("proj:1"))).toHaveLength(2);
        expect(deliveries).toBe(1);
        yield* sql`CREATE TEMP TRIGGER fail_admission BEFORE INSERT ON repo_monitor_pending_actions BEGIN SELECT RAISE(ABORT, 'fixture admission failure'); END`;
        const failure = yield* Effect.promise(() => handler(request("failed"), ctx));
        expect(failure.status).toBe(500);
        expect(yield* store.listPendingActions(ProjectId.make("proj:1"))).toHaveLength(2);
        expect(deliveries).toBe(1);
      } finally {
        yield* Deferred.succeed(releaseDelivery, undefined);
        yield* Effect.promise(() => dispose());
      }
    }).pipe(
      Effect.provide(
        repoMonitorStoreLayer.pipe(
          Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
          Layer.provideMerge(PlatformNodeCrypto.layer),
        ),
      ),
    ),
);
