import { resolveLinkedThreadOpen } from "@t3tools/client-runtime/linked-thread";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  countActivePmWorkers,
  pmBoardDelegations,
  pmQuestionWorkers,
} from "@t3tools/client-runtime/state/pmBoard";
import type { ChildThreadApproval } from "@t3tools/client-runtime/state/thread-requests";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PmBoardDelegatedTask, PmWorkerStatus } from "@t3tools/contracts/pm";
import type { ProviderApprovalDecision } from "@t3tools/contracts/providerPolicy";
import { msg, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ErrorBanner } from "../../components/ui/ErrorBanner";
import { ListRow } from "../../components/ui/ListRow";
import { ListSection } from "../../components/ui/ListSection";
import { Notice } from "../../components/ui/Notice";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { useEnvironmentServerConfig } from "../../state/entities";
import { pmBoardEnvironment, usePmWorkerApprovals } from "../../state/pmBoard";
import { useRemoteThreadReach } from "../../state/linkedThread";
import { useEnvironmentQuery } from "../../state/query";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { DelegatedDecision } from "./DelegatedDecision";
import { PmThreadLinks } from "./PmReferences";
import { PmWorkPlans } from "./PmWorkPlans";
import { PendingApprovalCard } from "./PendingApprovalCard";
import { useOpenLinkedThreadRead } from "./useOpenLinkedThread";

const STATUS_LABELS = {
  queued: msg("Queued"),
  running: msg("Running"),
  waiting_approval: msg("Waiting for approval"),
  waiting_input: msg("Waiting for input"),
  completed: msg("Completed"),
  failed: msg("Failed"),
  interrupted: msg("Interrupted"),
  cancelled: msg("Cancelled"),
} satisfies Record<PmWorkerStatus, string>;

const TASK_STATUS_LABELS = {
  idle: msg("Paused"),
  pending: msg("Queued"),
  running: msg("Running"),
  waiting: msg("Waiting"),
  completed: msg("Completed"),
  failed: msg("Failed"),
  interrupted: msg("Interrupted"),
  cancelled: msg("Cancelled"),
} satisfies Record<PmBoardDelegatedTask["status"], string>;

function Stat(props: { readonly label: string; readonly value: string }) {
  return (
    <View className="flex-1 gap-0.5 rounded-2xl bg-card px-4 py-3">
      <Text className="text-xs text-foreground-muted">{props.label}</Text>
      <Text className="font-t3-bold text-lg text-foreground">{props.value}</Text>
    </View>
  );
}

function WorkerApproval(props: {
  readonly entry: ChildThreadApproval;
  readonly locked: boolean;
  readonly responding: boolean;
  readonly onRespond: (decision: ProviderApprovalDecision) => Promise<unknown>;
}) {
  const { entry } = props;
  const canOperate = useEnvironmentScope(entry.thread.environmentId, AuthOrchestrationOperateScope);
  return (
    <View className="gap-1.5">
      <Text className="font-t3-medium text-xs text-foreground-muted">{entry.title}</Text>
      <PendingApprovalCard
        environmentId={entry.thread.environmentId}
        canOperateThread={canOperate && !props.locked}
        approval={entry.approval}
        respondingApprovalId={props.responding ? entry.approval.requestId : null}
        onRespond={(_requestId, decision) => props.onRespond(decision)}
      />
    </View>
  );
}

const approvalKey = (entry: ChildThreadApproval) =>
  `${entry.thread.environmentId}:${entry.thread.threadId}:${entry.approval.requestId}`;

const isLive = (entry: ChildThreadApproval) => entry.approval.responseCapability === "live";

export function PmBoardSheet({
  route,
}: StaticScreenProps<{ readonly environmentId: EnvironmentId; readonly pmThreadId: ThreadId }>) {
  const { environmentId, pmThreadId } = route.params;
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const openLinkedRead = useOpenLinkedThreadRead();
  const insets = useSafeAreaInsets();
  const board = useEnvironmentQuery(
    pmBoardEnvironment.board({ environmentId, input: { pmThreadId } }),
  );
  const canReadPlans = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const workers = board.data?.workers ?? [];
  const questionWorkers = pmQuestionWorkers(workers);
  const canOpen = canReadPlans && board.error === null && board.data?.pmThreadId === pmThreadId;
  const capabilities = useEnvironmentServerConfig(environmentId)?.environment.capabilities;
  const delegations = board.data ? pmBoardDelegations(board.data, capabilities) : null;
  const reach = useRemoteThreadReach(
    environmentId,
    canOpen
      ? [...workers, ...(delegations?.tasks ?? [])].flatMap((row) =>
          row.threadId !== null && row.environmentId !== environmentId ? [row.environmentId] : [],
        )
      : [],
  );
  const routeTo = (id: EnvironmentId) =>
    resolveLinkedThreadOpen({
      viaEnvironmentId: environmentId,
      environmentId: id,
      own: reach.ownConnection(id),
      linked: reach.isLinked(id),
    });
  const approvals = usePmWorkerApprovals(
    workers
      .filter((worker) => worker.status === "waiting_approval")
      .map((worker) => ({
        environmentId: worker.environmentId,
        threadId: worker.threadId,
        title: worker.title,
      })),
  );
  const respond = useAtomCommand(threadEnvironment.respondToApproval, { reportFailure: false });
  const [responding, setResponding] = useState<ReadonlySet<string>>(() => new Set());
  const [error, setError] = useState<string | null>(null);
  const [batchRunning, setBatchRunning] = useState(false);

  const answer = async (entry: ChildThreadApproval, decision: ProviderApprovalDecision) => {
    const key = approvalKey(entry);
    setResponding((current) => new Set(current).add(key));
    const result = await respond({
      environmentId: entry.thread.environmentId,
      input: { threadId: entry.thread.threadId, requestId: entry.approval.requestId, decision },
    });
    setResponding((current) => {
      const next = new Set(current);
      next.delete(key);
      return next;
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error ? failure.message : gt`Failed to submit approval decision.`,
      );
    }
    return result;
  };

  const answerable = approvals.filter(isLive);
  const canOperate = (entry: ChildThreadApproval) =>
    readEnvironmentScope(entry.thread.environmentId, AuthOrchestrationOperateScope);
  const approveAll = () => {
    const allowed = answerable.filter(canOperate);
    if (allowed.length === 0) return;
    Dialog.alert(
      gt`Allow ${{ count: allowed.length }} requests?`,
      allowed.map((entry) => entry.title).join("\n"),
      [
        { text: gt`Cancel`, style: "cancel" },
        {
          text: gt`Allow all`,
          onPress: () => {
            setError(null);
            setBatchRunning(true);
            // One at a time; rights are re-read as each starts in case they changed meanwhile.
            void allowed
              .reduce<Promise<unknown>>(
                (previous, entry) =>
                  previous.then(() => (canOperate(entry) ? answer(entry, "accept") : undefined)),
                Promise.resolve(),
              )
              .finally(() => setBatchRunning(false));
          },
        },
      ],
    );
  };

  const openThread = (
    target: {
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly title: string | null;
    },
    label?: string | null,
  ) => {
    if (!canOpen) return;
    const child = { environmentId: target.environmentId, threadId: target.threadId };
    const destination = routeTo(child.environmentId);
    if (destination === "unavailable") return;
    if (destination === "linked") {
      openLinkedRead(
        child,
        { viaEnvironmentId: environmentId, label: label ?? child.environmentId },
        target.title,
        {
          source: { environmentId, threadId: pmThreadId },
          replace: true,
        },
      );
      return;
    }
    navigation.dispatch(StackActions.replace("Thread", child));
  };

  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader title={gt`PM board`} onClose={() => navigation.goBack()} />
      <ScreenContent>
        <ScrollView
          nestedScrollEnabled
          className="flex-1"
          contentInsetAdjustmentBehavior="automatic"
          contentContainerClassName="gap-4 px-5 pt-2"
          contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}
        >
          {board.error ? <ErrorBanner message={board.error} /> : null}
          {error ? <ErrorBanner message={error} /> : null}
          {board.data === null ? (
            board.isPending ? (
              <View className="items-center py-8">
                <AppActivityIndicator />
              </View>
            ) : null
          ) : (
            <>
              {board.data.killSwitchActive ? (
                <Notice
                  tone="danger"
                  icon="exclamationmark.triangle"
                  message={gt`The kill switch is on. No new workers start.`}
                />
              ) : null}
              <View className="flex-row gap-3">
                <Stat
                  label={gt`Active workers`}
                  value={`${countActivePmWorkers(workers)} / ${board.data.policy.maxConcurrentWorkers}`}
                />
                <Stat
                  label={gt`Delegated turns`}
                  value={`${board.data.delegatedTurnCount} / ${board.data.policy.maxDelegatedTurns}`}
                />
              </View>
              {delegations !== null ? (
                <Stat label={gt`Active delegated tasks`} value={String(delegations.activeCount)} />
              ) : null}
              {canOpen && board.data.role === "pm" ? (
                <PmThreadLinks environmentId={environmentId} threadId={pmThreadId} />
              ) : null}
              {canOpen && board.data.role === "pm" && capabilities?.pmWorkPlans ? (
                <PmWorkPlans
                  key={JSON.stringify([environmentId, pmThreadId])}
                  environmentId={environmentId}
                  pmThreadId={pmThreadId}
                />
              ) : null}
              {approvals.length > 0 ? (
                <View className="gap-3">
                  <View className="flex-row items-center justify-between">
                    <Text className="font-t3-bold text-sm text-foreground">{gt`Approvals`}</Text>
                    <Button
                      label={gt`Allow all`}
                      size="compact"
                      loading={batchRunning}
                      disabled={answerable.length === 0 || responding.size > 0}
                      onPress={approveAll}
                    />
                  </View>
                  {approvals.map((entry) => (
                    <WorkerApproval
                      key={approvalKey(entry)}
                      entry={entry}
                      locked={batchRunning}
                      responding={responding.has(approvalKey(entry))}
                      onRespond={(decision) => {
                        setError(null);
                        return answer(entry, decision);
                      }}
                    />
                  ))}
                </View>
              ) : null}
              {board.data.pendingQuestions.length > 0 ? (
                <ListSection title={gt`Questions`}>
                  {board.data.pendingQuestions.map((question) => {
                    const worker = questionWorkers.get(question.workerThreadId);
                    return (
                      <ListRow
                        key={question.workerThreadId}
                        icon="questionmark.bubble"
                        label={question.title}
                        description={question.questions.join("\n")}
                        disabled={
                          !canOpen || !worker || routeTo(worker.environmentId) === "unavailable"
                        }
                        onPress={() => worker && openThread(worker)}
                      />
                    );
                  })}
                </ListSection>
              ) : null}
              <ListSection title={gt`Workers`}>
                {workers.length === 0 ? (
                  <Text className="px-4 py-3 text-sm text-foreground-muted">
                    {gt`No workers yet.`}
                  </Text>
                ) : (
                  workers.map((worker) => (
                    <View key={JSON.stringify([worker.environmentId, worker.threadId])}>
                      <ListRow
                        icon="text.bubble"
                        label={worker.title}
                        description={worker.lastMessagePreview ?? undefined}
                        detail={worker.preparing ? gt`Preparing` : m(STATUS_LABELS[worker.status])}
                        disabled={!canOpen || routeTo(worker.environmentId) === "unavailable"}
                        onPress={() => openThread(worker)}
                      />
                      {worker.stopPending ? (
                        <Text className="px-3 text-xs">{gt`A remote stop is unconfirmed for this thread, possibly for an earlier run.`}</Text>
                      ) : null}
                      {canOpen && worker.environmentId !== environmentId ? (
                        <Text className="px-3 text-xs">{gt`Open the remote thread for questions. PM decision tracking is local only.`}</Text>
                      ) : null}
                      {canOpen ? (
                        <PmThreadLinks
                          environmentId={worker.environmentId}
                          threadId={worker.threadId}
                        />
                      ) : null}
                    </View>
                  ))
                )}
              </ListSection>
              {delegations !== null && delegations.tasks.length > 0 ? (
                <ListSection
                  title={gt`Delegated tasks (${{ count: delegations.tasks.length + delegations.omittedCount }})`}
                >
                  {delegations.tasks.map((task) => {
                    const threadId = task.threadId;
                    return (
                      <View key={task.taskId}>
                        <ListRow
                          icon="arrow.triangle.branch"
                          label={task.title ?? threadId ?? task.taskId}
                          description={task.label ?? undefined}
                          detail={
                            task.stopPending
                              ? gt`Remote stop unconfirmed`
                              : task.preparing
                                ? gt`Preparing`
                                : m(TASK_STATUS_LABELS[task.status])
                          }
                          disabled={
                            !canOpen ||
                            threadId === null ||
                            routeTo(task.environmentId) === "unavailable"
                          }
                          onPress={() =>
                            threadId &&
                            openThread(
                              { environmentId: task.environmentId, threadId, title: task.title },
                              task.label,
                            )
                          }
                        />
                        {canOpen && task.environmentId !== environmentId ? (
                          <Text className="px-3 text-xs">{gt`Open the remote thread for questions. PM decision tracking is local only.`}</Text>
                        ) : canOpen && task.question ? (
                          <DelegatedDecision question={task.question} />
                        ) : null}
                        {threadId !== null && canOpen ? (
                          <PmThreadLinks environmentId={task.environmentId} threadId={threadId} />
                        ) : null}
                      </View>
                    );
                  })}
                </ListSection>
              ) : null}
              {delegations !== null ? (
                <Text className="px-1 text-xs text-foreground-muted">
                  {delegations.omittedCount > 0
                    ? gt`${{ count: delegations.omittedCount }} older finished tasks, nested delegations, and provider subagents are not listed; see them in each thread's chat.`
                    : gt`Nested delegations and provider subagents are not listed; see them in each thread's chat.`}
                </Text>
              ) : null}
            </>
          )}
        </ScrollView>
      </ScreenContent>
    </View>
  );
}
