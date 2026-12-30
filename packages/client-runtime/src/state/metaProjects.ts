import type { CommandId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  MetaProject,
  MetaProjectAddMemberInput,
  MetaProjectAddMemberResult,
  MetaProjectCreateInput,
  MetaProjectCreateResult,
  MetaProjectDeleteInput,
  MetaProjectDeleteResult,
  MetaProjectId,
  MetaProjectLinkThreadInput,
  MetaProjectLinkThreadResult,
  MetaProjectListInput,
  MetaProjectListResult,
  MetaProjectMutation,
  MetaProjectRemoveMemberInput,
  MetaProjectRemoveMemberResult,
  MetaProjectUnlinkThreadInput,
  MetaProjectUnlinkThreadResult,
  MetaProjectUpdateInput,
  MetaProjectUpdateResult,
} from "@t3tools/contracts/metaProject";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import type { EnvironmentRpcInput, EnvironmentRpcSuccess } from "../rpc/client.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "./runtime.ts";

export type MetaProjectTreeResult = EnvironmentRpcSuccess<typeof WS_METHODS.metaProjectsGetTree>;
export type MetaProjectContextResult = EnvironmentRpcSuccess<
  typeof WS_METHODS.metaProjectsGetContext
>;
export type MetaProjectRollupData = EnvironmentRpcSuccess<typeof WS_METHODS.metaProjectsGetRollup>;
export type MetaProjectMutationResult = EnvironmentRpcSuccess<typeof WS_METHODS.metaProjectsMutate>;

export interface MetaProjectGetTargetInput {
  readonly metaProjectId: MetaProjectId;
  readonly includeArchived?: boolean | undefined;
}

/** A save the server confirmed, shown until each query has answered after it. */
interface ConfirmedMetaProject {
  readonly revision: number;
  readonly metaProjectId: MetaProjectId;
  /** Null once deleted. */
  readonly metaProject: MetaProject | null;
}

interface QueryAnswer {
  readonly revision: number;
  readonly value: unknown;
}

const unansweredConfirmations = (
  entries: ReadonlyArray<ConfirmedMetaProject>,
  answer: QueryAnswer | null,
  result: AsyncResult.AsyncResult<unknown, unknown>,
): ReadonlyArray<ConfirmedMetaProject> => {
  // An answer counts once the query shows it; `onAnswer` runs before the value lands.
  const answered =
    answer !== null && Option.exists(AsyncResult.value(result), (value) => value === answer.value)
      ? answer.revision
      : -1;
  return entries.filter((entry) => entry.revision > answered);
};

const applyConfirmedMetaProject = (
  metaProjects: ReadonlyArray<MetaProject>,
  entry: ConfirmedMetaProject,
): ReadonlyArray<MetaProject> => {
  const confirmed = entry.metaProject;
  if (confirmed === null) return metaProjects.filter((item) => item.id !== entry.metaProjectId);
  return metaProjects.some((item) => item.id === confirmed.id)
    ? metaProjects.map((item) => (item.id === confirmed.id ? confirmed : item))
    : [confirmed, ...metaProjects];
};

export function applyOptimisticMetaProjectMutation(
  metaProjects: ReadonlyArray<MetaProject>,
  mutation: MetaProjectMutation,
  nowIso = "1970-01-01T00:00:00.000Z",
): ReadonlyArray<MetaProject> {
  switch (mutation.type) {
    case "metaProject.create": {
      const candidateId = (mutation.id ?? mutation.commandId) as MetaProjectId | undefined;
      if (candidateId === undefined) return metaProjects;
      if (metaProjects.some((item) => item.id === candidateId)) return metaProjects;
      const created: MetaProject = {
        id: candidateId,
        title: mutation.title.trim(),
        description: mutation.description ?? null,
        appearance: mutation.appearance ?? null,
        instructionsMd: mutation.instructionsMd ?? "",
        members: mutation.members ?? [],
        threadLinks: mutation.threadLinks ?? [],
        pinnedAt: null,
        archivedAt: null,
        createdAt: nowIso,
        updatedAt: nowIso,
        deletedAt: null,
      };
      return [created, ...metaProjects];
    }
    case "metaProject.update":
      return metaProjects.map((item) => {
        if (item.id !== mutation.metaProjectId) return item;
        return {
          ...item,
          title: mutation.title !== undefined ? mutation.title.trim() : item.title,
          description: mutation.description !== undefined ? mutation.description : item.description,
          appearance: mutation.appearance !== undefined ? mutation.appearance : item.appearance,
          instructionsMd:
            mutation.instructionsMd !== undefined ? mutation.instructionsMd : item.instructionsMd,
          pinnedAt:
            mutation.pinned === undefined
              ? item.pinnedAt
              : mutation.pinned
                ? (item.pinnedAt ?? nowIso)
                : null,
          archivedAt:
            mutation.archived === undefined
              ? item.archivedAt
              : mutation.archived
                ? (item.archivedAt ?? nowIso)
                : null,
          updatedAt: nowIso,
        };
      });
    case "metaProject.delete":
      return metaProjects.filter((item) => item.id !== mutation.metaProjectId);
    case "metaProject.addMember":
      return metaProjects.map((item) => {
        if (item.id !== mutation.metaProjectId) return item;
        const alreadyMember = item.members.some(
          (member) =>
            member.environmentId === mutation.member.environmentId &&
            member.projectId === mutation.member.projectId,
        );
        if (alreadyMember) return item;
        return {
          ...item,
          members: [...item.members, mutation.member],
          updatedAt: nowIso,
        };
      });
    case "metaProject.removeMember":
      return metaProjects.map((item) => {
        if (item.id !== mutation.metaProjectId) return item;
        return {
          ...item,
          members: item.members.filter(
            (member) =>
              !(
                member.environmentId === mutation.environmentId &&
                member.projectId === mutation.projectId
              ),
          ),
          updatedAt: nowIso,
        };
      });
    case "metaProject.linkThread":
      return metaProjects.map((item) => {
        if (item.id !== mutation.metaProjectId) return item;
        const filtered = item.threadLinks.filter(
          (link) =>
            !(
              link.environmentId === mutation.threadLink.environmentId &&
              link.threadId === mutation.threadLink.threadId
            ),
        );
        return {
          ...item,
          threadLinks: [mutation.threadLink, ...filtered],
          updatedAt: nowIso,
        };
      });
    case "metaProject.unlinkThread":
      return metaProjects.map((item) => {
        if (item.id !== mutation.metaProjectId) return item;
        return {
          ...item,
          threadLinks: item.threadLinks.filter(
            (link) =>
              !(
                link.environmentId === mutation.environmentId && link.threadId === mutation.threadId
              ),
          ),
          updatedAt: nowIso,
        };
      });
  }
}

export function createMetaProjectEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const commandScheduler = createAtomCommandScheduler();
  // Kept alive so confirmations and answers stay ordered against one revision count.
  const revision = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(0).pipe(
      Atom.keepAlive,
      Atom.withLabel(`environment-data:meta-projects:revision:${environmentId}`),
    ),
  );
  const pendingOptimistic = Atom.family((environmentId: EnvironmentId) =>
    Atom.make<ReadonlyArray<MetaProjectMutation>>([]).pipe(
      Atom.withLabel(`environment-data:meta-projects:optimistic:${environmentId}`),
    ),
  );
  const confirmedSaves = Atom.family((environmentId: EnvironmentId) =>
    Atom.make<ReadonlyArray<ConfirmedMetaProject>>([]).pipe(
      Atom.keepAlive,
      Atom.withLabel(`environment-data:meta-projects:confirmed:${environmentId}`),
    ),
  );
  const answers = Atom.family((key: string) =>
    Atom.make<QueryAnswer | null>(null).pipe(
      Atom.keepAlive,
      Atom.withLabel(`environment-data:meta-projects:answer:${key}`),
    ),
  );
  const answerKey = (
    query: "list" | "tree",
    target: { readonly environmentId: EnvironmentId; readonly input: unknown },
  ) => JSON.stringify([query, target.environmentId, target.input]);
  const recordAnswer =
    (query: "list" | "tree") =>
    (
      target: { readonly environmentId: EnvironmentId; readonly input: unknown },
      value: unknown,
      registry: AtomRegistry.AtomRegistry,
    ) =>
      Effect.sync(() =>
        registry.set(answers(answerKey(query, target)), {
          revision: registry.get(revision(target.environmentId)),
          value,
        }),
      );

  const rawList = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:meta-projects:list",
    tag: WS_METHODS.metaProjectsList,
    staleTimeMs: 10_000,
    refreshTrigger: ({ environmentId }) => revision(environmentId),
    onAnswer: recordAnswer("list"),
  });

  const listAtomFamily = Atom.family((key: string) => {
    const [environmentId, input] = JSON.parse(key) as readonly [
      EnvironmentId,
      MetaProjectListInput,
    ];
    const base = rawList({ environmentId, input });
    const pendingAtom = pendingOptimistic(environmentId);
    const confirmedAtom = confirmedSaves(environmentId);
    const answerAtom = answers(answerKey("list", { environmentId, input }));
    return Atom.make((get) => {
      const result = get(base);
      const pending = get(pendingAtom);
      const confirmed = unansweredConfirmations(get(confirmedAtom), get(answerAtom), result);
      if (pending.length === 0 && confirmed.length === 0) return result;
      return AsyncResult.map(result, (data) => {
        let metaProjects: ReadonlyArray<MetaProject> = data.metaProjects;
        for (const entry of confirmed) {
          metaProjects = applyConfirmedMetaProject(metaProjects, entry);
        }
        for (const mutation of pending) {
          metaProjects = applyOptimisticMetaProjectMutation(
            metaProjects,
            mutation,
            data.updatedAt ?? "1970-01-01T00:00:00.000Z",
          );
        }
        if (!input.includeArchived) {
          metaProjects = metaProjects.filter((item) => item.archivedAt == null);
        }
        return { ...data, metaProjects };
      });
    }).pipe(Atom.withLabel(`environment-data:meta-projects:list-view:${key}`));
  });

  const list = (target: {
    readonly environmentId: EnvironmentId;
    readonly input: MetaProjectListInput;
  }): Atom.Atom<AsyncResult.AsyncResult<MetaProjectListResult, unknown>> =>
    listAtomFamily(JSON.stringify([target.environmentId, target.input]));

  const getAtomFamily = Atom.family((key: string) => {
    const [environmentId, input] = JSON.parse(key) as readonly [
      EnvironmentId,
      MetaProjectGetTargetInput,
    ];
    const listAtom = list({
      environmentId,
      input: input.includeArchived === undefined ? {} : { includeArchived: input.includeArchived },
    });
    return Atom.make((get) =>
      AsyncResult.map(
        get(listAtom),
        (data) => data.metaProjects.find((item) => item.id === input.metaProjectId) ?? null,
      ),
    ).pipe(Atom.withLabel(`environment-data:meta-projects:get:${key}`));
  });

  const get = (target: {
    readonly environmentId: EnvironmentId;
    readonly input: MetaProjectGetTargetInput;
  }): Atom.Atom<AsyncResult.AsyncResult<MetaProject | null, unknown>> =>
    getAtomFamily(JSON.stringify([target.environmentId, target.input]));

  const rawTree = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:meta-projects:tree",
    tag: WS_METHODS.metaProjectsGetTree,
    staleTimeMs: 10_000,
    refreshTrigger: ({ environmentId }) => revision(environmentId),
    onAnswer: recordAnswer("tree"),
  });

  // Only the node's own fields are copied; membership, order and visibility wait for the refetch.
  const treeAtomFamily = Atom.family((key: string) => {
    const [environmentId, input, mountScope] = JSON.parse(key) as readonly [
      EnvironmentId,
      EnvironmentRpcInput<typeof WS_METHODS.metaProjectsGetTree>,
      string | null,
    ];
    const base = rawTree({ environmentId, input }, mountScope ?? undefined);
    const confirmedAtom = confirmedSaves(environmentId);
    const answerAtom = answers(answerKey("tree", { environmentId, input }));
    return Atom.transform(
      base,
      (get) => {
        const result = get(base);
        const confirmed = unansweredConfirmations(get(confirmedAtom), get(answerAtom), result);
        if (confirmed.length === 0) return result;
        return AsyncResult.map(result, (data) => ({
          ...data,
          metaProjects: data.metaProjects.map((node) => {
            const saved = confirmed.find((entry) => entry.metaProjectId === node.metaProjectId);
            if (saved?.metaProject == null) return node;
            return {
              ...node,
              title: saved.metaProject.title,
              description: saved.metaProject.description ?? null,
              appearance: saved.metaProject.appearance ?? null,
            };
          }),
        }));
      },
      { initialValueTarget: base },
    ).pipe(Atom.withLabel(`environment-data:meta-projects:tree-view:${key}`));
  });

  const tree = (
    target: {
      readonly environmentId: EnvironmentId;
      readonly input: EnvironmentRpcInput<typeof WS_METHODS.metaProjectsGetTree>;
    },
    mountScope?: string,
  ) => treeAtomFamily(JSON.stringify([target.environmentId, target.input, mountScope ?? null]));

  const context = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:meta-projects:context",
    tag: WS_METHODS.metaProjectsGetContext,
    staleTimeMs: 10_000,
    refreshTrigger: ({ environmentId }) => revision(environmentId),
  });

  const rollup = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:meta-projects:rollup",
    tag: WS_METHODS.metaProjectsGetRollup,
    staleTimeMs: 10_000,
    refreshTrigger: ({ environmentId }) => revision(environmentId),
  });

  const mutate = createEnvironmentRpcCommand(runtime, {
    label: "environment-command:meta-projects:mutate",
    tag: WS_METHODS.metaProjectsMutate,
    scheduler: commandScheduler,
    concurrency: {
      mode: "serial",
      key: ({ environmentId }) => environmentId,
    },
    onStart: ({ environmentId, input }, registry) => {
      registry.update(pendingOptimistic(environmentId), (items) => [...items, input]);
    },
    onSuccess: ({ environmentId, input }, registry, result) =>
      Effect.sync(() =>
        Atom.batch(() => {
          const next = registry.get(revision(environmentId)) + 1;
          const confirmed =
            "metaProject" in result
              ? { metaProjectId: result.metaProject.id, metaProject: result.metaProject }
              : result.deleted
                ? { metaProjectId: result.metaProjectId, metaProject: null }
                : null;
          if (confirmed !== null) {
            registry.update(confirmedSaves(environmentId), (entries) => [
              ...entries.filter((entry) => entry.metaProjectId !== confirmed.metaProjectId),
              { revision: next, ...confirmed },
            ]);
          }
          registry.update(pendingOptimistic(environmentId), (items) =>
            items.filter((item) => item !== input),
          );
          registry.set(revision(environmentId), next);
        }),
      ),
    onSettled: ({ environmentId, input }, registry) =>
      Effect.sync(() => {
        registry.update(pendingOptimistic(environmentId), (items) =>
          items.filter((item) => item !== input),
        );
      }),
  });

  const createCommand = <Input, Result extends MetaProjectMutationResult>(
    label: string,
    toMutation: (input: Input) => EnvironmentRpcInput<typeof WS_METHODS.metaProjectsMutate>,
  ) => ({
    label,
    requiredScopes: mutate.requiredScopes,
    permissionAtom: mutate.permissionAtom,
    run: (
      registry: AtomRegistry.AtomRegistry,
      target: { readonly environmentId: EnvironmentId; readonly input: Input },
    ) =>
      mutate
        .run(registry, {
          environmentId: target.environmentId,
          input: toMutation(target.input),
        })
        .pipe(Effect.map((value) => value as Result)),
  });

  return {
    readList: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:meta-projects:read-list",
      tag: WS_METHODS.metaProjectsList,
    }),
    list,
    get,
    tree,
    /** Re-reads the queries after a change they do not observe, such as a project removal. */
    refresh: (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) =>
      registry.update(revision(environmentId), (count) => count + 1),
    context,
    rollup,
    mutate,
    create: createCommand<
      MetaProjectCreateInput & { readonly commandId?: CommandId | undefined },
      MetaProjectCreateResult
    >("environment-command:meta-projects:create", (input) => ({
      type: "metaProject.create",
      ...input,
    })),
    update: createCommand<MetaProjectUpdateInput, MetaProjectUpdateResult>(
      "environment-command:meta-projects:update",
      (input) => ({
        type: "metaProject.update",
        ...input,
      }),
    ),
    delete: createCommand<MetaProjectDeleteInput, MetaProjectDeleteResult>(
      "environment-command:meta-projects:delete",
      (input) => ({
        type: "metaProject.delete",
        ...input,
      }),
    ),
    addMember: createCommand<MetaProjectAddMemberInput, MetaProjectAddMemberResult>(
      "environment-command:meta-projects:add-member",
      (input) => ({
        type: "metaProject.addMember",
        ...input,
      }),
    ),
    removeMember: createCommand<MetaProjectRemoveMemberInput, MetaProjectRemoveMemberResult>(
      "environment-command:meta-projects:remove-member",
      (input) => ({
        type: "metaProject.removeMember",
        ...input,
      }),
    ),
    linkThread: createCommand<MetaProjectLinkThreadInput, MetaProjectLinkThreadResult>(
      "environment-command:meta-projects:link-thread",
      (input) => ({
        type: "metaProject.linkThread",
        ...input,
      }),
    ),
    unlinkThread: createCommand<MetaProjectUnlinkThreadInput, MetaProjectUnlinkThreadResult>(
      "environment-command:meta-projects:unlink-thread",
      (input) => ({
        type: "metaProject.unlinkThread",
        ...input,
      }),
    ),
  };
}
