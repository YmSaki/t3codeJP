import * as IssueTrackerRegistry from "../issue/IssueTrackerRegistry.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthSessionId, GitCommandError, IssueTrackerKind } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";
import { IssueTrackerError } from "@t3tools/source-control-core/server/IssueTracker";
import { ChildProcessSpawner } from "effect/process";

import packageJson from "../../package.json" with { type: "json" };
import { CLI_RELEASE_REPOSITORY } from "@t3tools/shared/cliRelease";
import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as TriageService from "./TriageService.ts";
import { pickSourceRef } from "./TriageService.ts";

const MAIN = "a1dc856ee61278d0199c36d4bcdef5fdea4d21fe\trefs/heads/main";

it("clones the server's release tag, peeling annotated tags to their commit", () => {
  assert.deepEqual(pickSourceRef(`${MAIN}\n7027b1f\trefs/tags/v0.1.1\n`, "0.1.1"), {
    ref: "v0.1.1",
    commit: "7027b1f",
  });
  assert.deepEqual(
    pickSourceRef(`${MAIN}\n1111111\trefs/tags/v0.1.1\n2222222\trefs/tags/v0.1.1^{}\n`, "0.1.1"),
    { ref: "v0.1.1", commit: "2222222" },
  );
});

it("falls back to main when the server's version has no tag", () => {
  assert.deepEqual(pickSourceRef(`${MAIN}\n`, "0.1.2-dev"), {
    ref: "main",
    commit: "a1dc856ee61278d0199c36d4bcdef5fdea4d21fe",
  });
  assert.isUndefined(pickSourceRef("", "0.1.1"));
});

const TestLayer = GitVcsDriver.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-triage-service-" })),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const RELEASE_COMMIT = "7027b1f";

/** The service over a stub git that answers each command with `answer`. */
const makeTriage = (
  answer: (command: string) => Effect.Effect<string, GitCommandError> = (command) =>
    Effect.succeed(
      command === "ls-remote"
        ? `${RELEASE_COMMIT}\trefs/tags/v${packageJson.version}\n`
        : command === "rev-parse"
          ? `${RELEASE_COMMIT}\n`
          : "",
    ),
) =>
  Effect.gen(function* () {
    const git = yield* GitVcsDriver.GitVcsDriver;
    const commands: string[] = [];
    const calls: Array<{ readonly command: string; readonly args: ReadonlyArray<string> }> = [];
    const triage = yield* Layer.build(TriageService.layer).pipe(
      Effect.map(Context.get(TriageService.TriageService)),
      Effect.provideService(
        IssueTrackerRegistry.IssueTrackerRegistry,
        IssueTrackerRegistry.fromTrackers([]),
      ),
      Effect.provideService(GitVcsDriver.GitVcsDriver, {
        ...git,
        execute: (input) => {
          const command = input.args[0] ?? "";
          commands.push(command);
          calls.push({ command, args: input.args });
          return answer(command).pipe(
            Effect.map((stdout) => ({
              exitCode: ChildProcessSpawner.ExitCode(0),
              stdout,
              stderr: "",
              stdoutTruncated: false,
              stderrTruncated: false,
            })),
          );
        },
      }),
    );
    return { triage, commands, calls };
  });

it.effect("resolves and fetches triage source only from the release repository", () =>
  Effect.gen(function* () {
    const fetched = yield* Queue.unbounded<void>();
    const tag = `refs/tags/v${packageJson.version}`;
    const { triage, calls } = yield* makeTriage((command) =>
      command === "fetch"
        ? Queue.offer(fetched, undefined).pipe(Effect.as(""))
        : Effect.succeed(command === "ls-remote" ? `${MAIN}\n${RELEASE_COMMIT}\t${tag}\n` : ""),
    );
    yield* triage.prepare({ client: {} });
    yield* Queue.take(fetched);

    const repositoryUrl = `https://github.com/${CLI_RELEASE_REPOSITORY}`;
    const lsRemote = calls.find(({ command }) => command === "ls-remote");
    const addRemote = calls.find(({ command, args }) => command === "remote" && args[1] === "add");
    const fetch = calls.find(({ command }) => command === "fetch");

    assert.isDefined(lsRemote);
    assert.deepEqual(lsRemote.args, [
      "ls-remote",
      repositoryUrl,
      tag,
      `${tag}^{}`,
      "refs/heads/main",
    ]);
    assert.isDefined(addRemote);
    assert.deepEqual(addRemote.args, ["remote", "add", "origin", repositoryUrl]);
    assert.isDefined(fetch);
    assert.deepEqual(fetch.args, [
      "fetch",
      "--depth",
      "1",
      "--filter=blob:none",
      "origin",
      RELEASE_COMMIT,
    ]);
  }).pipe(Effect.provide(TestLayer)),
);

const readContext = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const config = yield* ServerConfig.ServerConfig;
  const sessions = `${config.stateDir}/triage`;
  const [session] = yield* fs.readDirectory(sessions);
  return yield* fs.readFileString(`${sessions}/${session}/context.md`);
});

it.effect("identifies main as an approximation when the release tag is missing", () =>
  Effect.gen(function* () {
    const { triage } = yield* makeTriage((command) =>
      Effect.succeed(command === "ls-remote" ? MAIN : ""),
    );
    yield* triage.prepare({ client: {} });
    const context = yield* readContext;
    assert.include(context, `main, since its version (${packageJson.version}) has no release tag`);
    assert.include(context, "(main, commit a1dc856ee61278d0199c36d4bcdef5fdea4d21fe)");
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("sessions started during a clone share it, and a release tag is looked up once", () =>
  Effect.gen(function* () {
    const fetches = yield* Queue.unbounded<void>();
    const { triage, commands } = yield* makeTriage((command) =>
      command === "fetch"
        ? Queue.offer(fetches, undefined).pipe(Effect.andThen(Effect.never))
        : Effect.succeed(
            command === "ls-remote" ? `${RELEASE_COMMIT}\trefs/tags/v${packageJson.version}\n` : "",
          ),
    );

    yield* triage.prepare({ client: {} });
    yield* triage.prepare({ client: {} });
    yield* Queue.take(fetches);

    assert.deepEqual(
      commands.filter((command) => command === "ls-remote" || command === "init"),
      ["ls-remote", "init"],
    );
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("reuses a finished clone without fetching", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const config = yield* ServerConfig.ServerConfig;
    yield* fs.makeDirectory(`${config.baseDir}/source/${RELEASE_COMMIT}/.git`, {
      recursive: true,
    });
    const { triage, commands } = yield* makeTriage();

    yield* triage.prepare({ client: {} });

    assert.deepEqual(commands, ["ls-remote", "rev-parse", "status"]);
    assert.include(yield* readContext, "The server cloned the source for its own version");
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("rejects local changes even when the cached HEAD matches the release", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const config = yield* ServerConfig.ServerConfig;
    yield* fs.makeDirectory(`${config.baseDir}/source/${RELEASE_COMMIT}/.git`, {
      recursive: true,
    });
    const { triage } = yield* makeTriage((command) =>
      Effect.succeed(
        command === "ls-remote"
          ? `${RELEASE_COMMIT}\trefs/tags/v${packageJson.version}\n`
          : command === "status"
            ? " M apps/server/src/server.ts\n"
            : RELEASE_COMMIT,
      ),
    );
    yield* triage.prepare({ client: {} });
    assert.include(yield* readContext, "local changes");
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("still starts triage when the source lookup fails", () =>
  Effect.gen(function* () {
    const { triage } = yield* makeTriage(() =>
      Effect.fail(
        new GitCommandError({
          operation: "TriageService.resolveSourceRef",
          command: "git ls-remote",
          cwd: "/",
          detail: "Could not resolve host: github.com",
        }),
      ),
    );

    const { prompt } = yield* triage.prepare({ client: {} });

    assert.include(prompt, "triage-playbook.md");
    assert.include(yield* readContext, "Could not resolve host: github.com");
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("does not trust a folder without its own .git, even inside a repo at that commit", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const config = yield* ServerConfig.ServerConfig;
    yield* fs.makeDirectory(`${config.baseDir}/source/${RELEASE_COMMIT}`, { recursive: true });
    // The stub answers rev-parse with the commit, as a parent repository could.
    const { triage, commands } = yield* makeTriage();

    yield* triage.prepare({ client: {} });

    assert.notInclude(commands, "rev-parse");
    assert.include(yield* readContext, "is not a complete checkout");
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("only the reviewing session can publish an unchanged report once", () =>
  Effect.gen(function* () {
    const writes: unknown[] = [];
    let loads = 0;
    const report = TriageService.makeReport(
      "/fixture",
      Effect.sync(() => {
        loads++;
        return {
          getRepositoryIdentity: ({ scope }) => Effect.succeed({ scope, id: "repo" }),
          create: (input) =>
            Effect.sync(() => {
              writes.push(input);
              return {
                key: "1",
                displayKey: "#1",
                url: "https://github.com/YmSaki/t3codeJP/issues/1",
              };
            }),
          comment: (input) =>
            Effect.sync(() => {
              writes.push(input);
            }),
        };
      }),
    );
    const session = AuthSessionId.make("owner");
    const body = "exact\n  text\n";
    const preview = (title: string) =>
      report(session, { action: "review", draft: { kind: "issue", title, body } }).pipe(
        Effect.map((result) => {
          assert.equal(result.status, "review");
          if (result.status !== "review") throw new Error("missing review");
          return result;
        }),
      );
    const first = yield* preview("old");
    const second = yield* preview("new");
    assert.deepEqual(second.draft, { kind: "issue", title: "new", body });
    const approve = { action: "approve", id: second.id } as const;
    assert.isTrue(yield* Effect.isFailure(report(session, { ...approve, id: first.id })));
    assert.isTrue(yield* Effect.isFailure(report(AuthSessionId.make("other"), approve)));
    assert.deepEqual(writes, []);
    assert.equal(loads, 0);
    const results = yield* Effect.all([report(session, approve), report(session, approve)], {
      concurrency: "unbounded",
      mode: "result",
    });
    assert.equal(results.filter((r) => r._tag === "Success").length, 1);
    assert.equal(second.destination, "https://github.com/YmSaki/t3codeJP");
    assert.deepEqual(writes, [
      {
        cwd: "/fixture",
        host: "github.com",
        scope: CLI_RELEASE_REPOSITORY,
        title: "new",
        body,
        labels: ["via-triage"],
        assignees: [],
      },
    ]);
    const cancelled = yield* preview("cancel");
    yield* report(session, { action: "cancel", id: cancelled.id });
    assert.isTrue(yield* Effect.isFailure(report(session, { ...approve, id: cancelled.id })));
    const expired = yield* preview("expired");
    yield* TestClock.adjust("10 minutes");
    assert.isTrue(yield* Effect.isFailure(report(session, { ...approve, id: expired.id })));
    assert.equal(loads, 1);
    const comment = yield* report(session, {
      action: "review",
      draft: { kind: "comment", number: 71, body },
    });
    if (comment.status !== "review") throw new Error("missing comment");
    assert.equal(comment.destination, "https://github.com/YmSaki/t3codeJP/issues/71");
    assert.deepEqual(comment.draft, { kind: "comment", number: 71, body });
    assert.equal(writes.length, 1);
    yield* report(session, { ...approve, id: comment.id });
    assert.equal(writes.length, 2);
    assert.deepEqual(writes[1], {
      cwd: "/fixture",
      host: "github.com",
      scope: CLI_RELEASE_REPOSITORY,
      key: "71",
      body,
    });
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("rejects a renamed destination and never retries an uncertain write", () =>
  Effect.gen(function* () {
    const session = AuthSessionId.make("owner");
    const attempts: string[] = [];
    for (const scope of ["acme/other", CLI_RELEASE_REPOSITORY]) {
      const report = TriageService.makeReport(
        "/fixture",
        Effect.succeed({
          getRepositoryIdentity: () => Effect.succeed({ scope, id: "repo" }),
          comment: ({ body }) => {
            attempts.push(body);
            return Effect.fail(
              new IssueTrackerError({
                tracker: IssueTrackerKind.make("github"),
                operation: "comment",
                reason: "failed",
                detail: "connection lost",
              }),
            );
          },
        }),
      );
      const review = yield* report(session, {
        action: "review",
        draft: { kind: "comment", number: 71, body: scope },
      });
      if (review.status !== "review") throw new Error("missing review");
      const approve = { action: "approve", id: review.id } as const;
      assert.equal(
        (yield* report(session, approve).pipe(Effect.flip)).reason,
        scope === CLI_RELEASE_REPOSITORY ? "unknown" : "unavailable",
      );
      assert.equal((yield* report(session, approve).pipe(Effect.flip)).reason, "expired");
    }
    assert.deepEqual(attempts, [CLI_RELEASE_REPOSITORY]);
  }).pipe(Effect.provide(TestLayer)),
);
