import { PmWorkPlanError } from "@t3tools/contracts/pm";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ServerConfig from "../config.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import { withWorkspaceLease } from "../workspace/workspaceLease.ts";
import type { PmServiceOptions } from "./PmService.ts";
import * as PmWorkPlanStore from "./PmWorkPlanStore.ts";

const invalid = () => new PmWorkPlanError({ reason: "invalid" });

const makeCheckout = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const path = yield* Path.Path;
  const { worktreesDir } = yield* ServerConfig.ServerConfig;
  const destination = (branch: string) => path.join(worktreesDir, branch);
  const checkout = Effect.fn("PmPreparation.checkout")(function* (
    root: string,
    branch: string,
    baseCommit: string,
    check: Effect.Effect<void, PmWorkPlanError>,
  ) {
    const worktreePath = destination(branch);
    if (
      !/^t3-wp-[a-f0-9-]{36}$/u.test(branch) ||
      !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(baseCommit)
    )
      return yield* invalid();
    const run = (cwd: string, args: readonly string[], allowNonZeroExit = false) =>
      git
        .execute({
          operation: "PmPreparation.localGit",
          cwd,
          args: ["-c", "core.fsmonitor=false", "-c", "submodule.recurse=false", ...args],
          env: {
            GIT_NO_LAZY_FETCH: "1",
            GIT_NO_REPLACE_OBJECTS: "1",
            GIT_ALLOW_PROTOCOL: "",
            GIT_LFS_SKIP_SMUDGE: "1",
            GIT_TERMINAL_PROMPT: "0",
          },
          allowNonZeroExit,
        })
        .pipe(Effect.provideService(GitVcsDriver.RepositoryHooks, { _tag: "none" }));
    const top = (yield* run(root, ["rev-parse", "--show-toplevel"])).stdout.trim();
    const physical = yield* fs.realPath(root);
    if (
      !top ||
      path.relative(physical, yield* fs.realPath(top)) !== "" ||
      (yield* run(root, ["cat-file", "-t", baseCommit])).stdout.trim() !== "commit"
    )
      return yield* invalid();

    // Checkout must not start repository-defined filters, hooks, submodules or lazy fetches.
    const filters = yield* run(
      root,
      [
        "config",
        "--null",
        "--name-only",
        "--get-regexp",
        "^filter[.].*[.](smudge|process|required)$",
      ],
      true,
    );
    if (filters.exitCode > 1 || filters.stdoutTruncated) return yield* invalid();
    const off = filters.stdout
      .split("\0")
      .filter(Boolean)
      .flatMap((key) => ["-c", key + "=" + (key.endsWith(".required") ? "false" : "")]);
    yield* check;
    if (isWithinRoot(path, worktreesDir, root)) return yield* invalid();
    yield* fs.makeDirectory(worktreesDir, { recursive: true });
    if (isWithinRoot(path, yield* fs.realPath(worktreesDir), physical)) return yield* invalid();
    // Git itself accepts an existing empty directory. Claim a fresh one exclusively.
    yield* fs.makeDirectory(worktreePath);
    yield* run(root, [
      ...off,
      "worktree",
      "add",
      "--no-track",
      "-b",
      branch,
      "--",
      worktreePath,
      baseCommit,
    ]);
    const head = (yield* run(worktreePath, ["rev-parse", "--verify", "HEAD"])).stdout.trim();
    const ref = (yield* run(worktreePath, ["symbolic-ref", "HEAD"])).stdout.trim();
    const created = (yield* run(worktreePath, ["rev-parse", "--show-toplevel"])).stdout.trim();
    if (
      head !== baseCommit ||
      ref !== "refs/heads/" + branch ||
      path.relative(yield* fs.realPath(created), yield* fs.realPath(worktreePath)) !== ""
    )
      return yield* invalid();
    return worktreePath;
  });
  return { destination, checkout };
});

export const make = Effect.gen(function* () {
  const { destination, checkout } = yield* makeCheckout;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const clones = yield* ProjectCloneTracker.ProjectCloneTracker;
  const create: NonNullable<PmServiceOptions["preparation"]>["create"] = Effect.fn(
    "PmPreparation.create",
  )(function* (input, claim, check) {
    const { projectId, pmThreadId, baseCommit } = input;
    if (yield* folders.isScratchProject(projectId)) return yield* invalid();
    yield* ProjectCloneTracker.rejectCommandsDuringClone(clones, {
      type: "thread.create",
      projectId,
    });
    const { target, root, launchId } = claim;
    return yield* withWorkspaceLease(
      claim.worktreePath,
      Effect.gen(function* () {
        const worktreePath = yield* checkout(root, target.branch, baseCommit, check);
        const { thread } = yield* threads.getThreadRecords(pmThreadId, []);
        if (
          thread.projectId !== projectId ||
          thread.archivedAt ||
          thread.deletedAt ||
          worktreePath !== claim.worktreePath
        )
          return yield* invalid();
        yield* threads.assertProviderInstanceEnabled({
          commandId: launchId,
          projectId,
          instanceId: thread.modelSelection.instanceId,
        });
        yield* check;
        // A normal launch can run setup and resume preparation. This records only an empty thread.
        yield* threads.dispatch({
          type: "thread.create",
          commandId: launchId,
          threadId: target.parentThreadId,
          projectId,
          title: claim.title,
          modelSelection: thread.modelSelection,
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
          branch: target.branch,
          worktreePath,
          createdBy: "user",
          creationSource: "web",
        });
      }),
    );
  }, Effect.mapError(PmWorkPlanStore.failure));
  return { destination, create };
});
