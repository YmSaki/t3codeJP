import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { IcalFeedId } from "@t3tools/contracts/worklog";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { type ThreadIssueLink, threadIssueKeyOf } from "@t3tools/contracts/issue";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import {
  threadPullRequestKeyOf,
  threadPullRequestsOf,
} from "@t3tools/client-runtime/thread-pull-requests";
import { partitionWorklogThreadLinks } from "@t3tools/client-runtime/worklog-thread-links";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { formatWorklogDurationLabel } from "@t3tools/shared/icalGenerator.core";
import {
  getWorklogBlockEntries,
  type MergedWorklogCoreBlock,
  type WorklogCoreEntry,
  type WorklogCoreEntryStatus,
  type WorklogDaySlice,
} from "@t3tools/shared/worklogGrouping.core";
import { getAgentShortCode } from "@t3tools/shared/worklogLayout.core";
import { type WorklogRangeStatsSummary } from "@t3tools/shared/worklogStats.core";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useLocale, useMessages } from "gt-react";
import {
  CalendarIcon,
  CheckIcon,
  CopyIcon,
  DownloadIcon,
  ExternalLinkIcon,
  RefreshCwIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { type ComponentProps, type ReactNode, type Ref, useState } from "react";

import { IssueGlyph, IssueStateGlyph } from "~/components/issue/issuePresentation";
import { PullRequestGlyph } from "~/components/pullRequest/pullRequestIcons";
import { PullRequestStateGlyph } from "~/components/pullRequest/pullRequestPresentation";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Separator } from "~/components/ui/separator";
import { tickTextContent } from "~/lib/tickTextContent";
import { useQuietThreadShell } from "~/state/entities";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { useLinkedIssueDetail } from "~/state/issues";
import { orchestrationEnvironment } from "~/state/orchestration";
import { useEnvironmentQuery } from "~/state/query";
import {
  buildIcalSubscriptionUrl,
  type EnvironmentWorklogStatus,
  useWorklogIcalFeeds,
} from "~/state/worklog";

import {
  resolveThreadListStatus,
  type ThreadListStatus,
} from "@t3tools/client-runtime/state/thread-status";
import { WorklogEstimates } from "./WorklogEstimates";
import { worklogRoleMessages, worklogStatusMessages } from "./worklogCopy";
import { resolveWorklogLiveRunStartedAtMs } from "./worklogDetail.core";
import { generateWorklogDownload } from "./worklogDownload.core";

type BadgeVariant = ComponentProps<typeof Badge>["variant"];

function formatLocalTimestamp(isoOrMs: string | number, timeZone: string, locale: string): string {
  const date = typeof isoOrMs === "number" ? new Date(isoOrMs) : new Date(Date.parse(isoOrMs));
  if (Number.isNaN(date.getTime())) return String(isoOrMs);
  return new Intl.DateTimeFormat(locale, {
    timeZone,
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(date);
}

function formatUsd(amount: number): string {
  return `$${amount.toFixed(2)}`;
}

function formatHoursFromMs(durationMs: number): string {
  return `${(durationMs / 3_600_000).toFixed(1)}h`;
}

function triggerIcsDownload(filename: string, content: string): void {
  if (typeof document === "undefined") return;
  const blob = new Blob([content], { type: "text/calendar;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.style.display = "none";
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

const RUN_STATUS_BADGE_VARIANT = {
  running: "info",
  completed: "success",
  failed: "error",
  interrupted: "warning",
  cancelled: "warning",
} as const satisfies Record<WorklogCoreEntryStatus, BadgeVariant>;

// The sidebar's status, plus settled for a finished conversation and unknown when no shell is loaded.
type WorklogThreadState = ThreadListStatus | "settled" | "unknown";

const THREAD_STATE_BADGE_VARIANT = {
  approval: "warning",
  action: "warning",
  connecting: "secondary",
  reconnecting: "warning",
  offline: "secondary",
  input: "warning",
  request: "warning",
  preparing: "info",
  working: "info",
  waiting: "secondary",
  failed: "error",
  limited: "warning",
  ready: "secondary",
  settled: "success",
  unknown: "outline",
} as const satisfies Record<WorklogThreadState, BadgeVariant>;

export interface WorklogBlockDetailProps {
  readonly ref?: Ref<HTMLElement>;
  readonly direct: boolean;
  readonly slice: WorklogDaySlice | null;
  readonly block: MergedWorklogCoreBlock | null;
  readonly entries: ReadonlyArray<WorklogCoreEntry>;
  readonly timeZone: string;
  readonly environmentLabels: ReadonlyMap<string, string>;
  readonly onClose: () => void;
}

export function WorklogBlockDetail({ ref, ...props }: WorklogBlockDetailProps) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale() || "en-US";
  const navigate = useNavigate();

  const target = props.block ?? props.slice;
  const shortCode = target ? getAgentShortCode(target.provider) : "";
  const environmentId = target?.queriedEnvironmentId ?? target?.environmentId ?? "";
  const environmentLabel = props.environmentLabels.get(environmentId) ?? environmentId;
  const threadRef: ScopedThreadRef | null =
    target?.threadId != null && environmentId.length > 0
      ? {
          environmentId: EnvironmentId.make(environmentId),
          threadId: ThreadId.make(target.threadId),
        }
      : null;
  const durationMs = props.block?.durationMs ?? props.slice?.durationMs ?? 0;
  const threadShell = useQuietThreadShell(threadRef);
  const liveRunStartedAtMs = props.block
    ? resolveWorklogLiveRunStartedAtMs(props.block, props.entries)
    : null;

  if (!target) return null;

  const threadStateLabels: Record<WorklogThreadState, string> = {
    action: gt`Needs you`,
    connecting: gt`Connecting`,
    reconnecting: gt`Reconnecting`,
    offline: gt`Offline`,
    approval: gt({ context: "thread status: needs approval" })`Approval`,
    input: gt({ context: "thread status: needs user input" })`Input`,
    request: gt({ context: "thread status: guest request" })`Request`,
    preparing: gt`Setting up`,
    working: gt({ context: "thread status" })`Working`,
    waiting: gt({ context: "thread status" })`Waiting`,
    failed: gt({ context: "thread status" })`Failed`,
    limited: gt({ context: "thread status: usage limited" })`Limited`,
    ready: gt({ context: "worklog thread state" })`Active`,
    settled: gt({ context: "worklog thread state" })`Settled`,
    unknown: gt({ context: "worklog thread state" })`Unknown`,
  };
  const sidebarStatus = threadShell === null ? null : resolveThreadListStatus(threadShell);
  const threadState: WorklogThreadState =
    sidebarStatus === null
      ? "unknown"
      : sidebarStatus === "ready" && threadShell?.settledOverride === "settled"
        ? "settled"
        : sidebarStatus;

  return (
    <section
      ref={ref}
      tabIndex={-1}
      className="min-h-0 flex-1 overflow-y-auto border-t border-border"
      aria-label={target.title}
    >
      <header className="space-y-2 p-4">
        <div className="flex items-start justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="outline">{`[${shortCode}] ${target.provider}`}</Badge>
            <Badge variant="secondary">{m(worklogRoleMessages[target.threadRole])}</Badge>
          </div>
          <Button aria-label={gt`Close`} size="icon-xs" variant="ghost" onClick={props.onClose}>
            <XIcon className="size-4" />
          </Button>
        </div>
        <h2 className="text-sm font-semibold break-words">{target.title}</h2>
        <p className="text-xs break-words text-muted-foreground">
          {target.projectTitle ?? target.projectId ?? gt`Unassigned workspace`}
        </p>
      </header>
      <div className="space-y-4 px-4 pb-4">
        <div className="grid grid-cols-2 gap-3 rounded-lg border border-border bg-muted/30 p-3 text-sm">
          <div>
            <div className="text-xs text-muted-foreground">{gt`Run status`}</div>
            <Badge variant={RUN_STATUS_BADGE_VARIANT[target.status]}>
              {m(worklogStatusMessages[target.status])}
            </Badge>
          </div>
          {threadRef !== null ? (
            <div>
              <div className="text-xs text-muted-foreground">{gt`Thread status`}</div>
              <Badge variant={THREAD_STATE_BADGE_VARIANT[threadState]}>
                {threadStateLabels[threadState]}
              </Badge>
            </div>
          ) : null}
          <div>
            <div className="text-xs text-muted-foreground">
              {liveRunStartedAtMs !== null ? gt`Elapsed` : gt`Duration`}
            </div>
            {liveRunStartedAtMs !== null ? (
              <div
                className="font-semibold tabular-nums"
                ref={tickTextContent(
                  (nowMs) =>
                    formatWorklogDurationLabel(
                      toServerClock(EnvironmentId.make(environmentId), nowMs) - liveRunStartedAtMs,
                    ),
                  true,
                )}
              />
            ) : (
              <div className="font-semibold tabular-nums">
                {formatWorklogDurationLabel(durationMs)}
              </div>
            )}
          </div>
          <div>
            <div className="text-xs text-muted-foreground">{gt`Turns`}</div>
            <div className="font-semibold tabular-nums">{target.turnCount}</div>
          </div>
          <div>
            <div className="text-xs text-muted-foreground">{gt`Started`}</div>
            <div className="font-medium tabular-nums">
              {formatLocalTimestamp(
                props.block ? props.block.startedAtMs : props.slice!.sliceStartMs,
                props.timeZone,
                locale,
              )}
            </div>
          </div>
          {target.status === "running" ? null : (
            <div>
              <div className="text-xs text-muted-foreground">{gt`Ended`}</div>
              <div className="font-medium tabular-nums">
                {formatLocalTimestamp(
                  props.block ? props.block.endedAtMs : props.slice!.sliceEndMs,
                  props.timeZone,
                  locale,
                )}
              </div>
            </div>
          )}
          <div>
            <div className="text-xs text-muted-foreground">{gt`Environment`}</div>
            <div className="truncate font-medium">{environmentLabel}</div>
          </div>
          <div>
            <div className="text-xs text-muted-foreground">{gt`Source`}</div>
            <div className="font-medium">
              {target.source === "t3_run" ? gt`T3 Code Run` : gt`Imported CLI`}
            </div>
          </div>
        </div>

        {props.block ? (
          <WorklogEstimates
            environmentId={EnvironmentId.make(environmentId)}
            direct={props.direct}
            entries={getWorklogBlockEntries(props.entries, props.block)}
            timeZone={props.timeZone}
          />
        ) : null}

        {target.model ? (
          <div className="flex items-center justify-between text-sm">
            <span className="text-muted-foreground">{gt`Model`}</span>
            <span className="font-mono text-xs">{target.model}</span>
          </div>
        ) : null}

        <Separator />

        <div className="space-y-2">
          <div className="text-xs font-medium text-muted-foreground">{gt`Execution Metrics`}</div>
          <div className="grid grid-cols-2 gap-2 text-sm">
            <div className="rounded-md border border-border px-3 py-2">
              <div className="text-xs text-muted-foreground">{gt`Changed Files`}</div>
              <div className="font-semibold tabular-nums">{target.stats.changedFilesCount}</div>
            </div>
            <div className="rounded-md border border-border px-3 py-2">
              <div className="text-xs text-muted-foreground">{gt`Commands`}</div>
              <div className="font-semibold tabular-nums">{target.stats.commandsCount}</div>
            </div>
            <div className="rounded-md border border-border px-3 py-2">
              <div className="text-xs text-muted-foreground">{gt`Tokens (In / Out)`}</div>
              <div className="font-semibold tabular-nums">
                {`${target.stats.inputTokens.toLocaleString(locale)} / ${target.stats.outputTokens.toLocaleString(locale)}`}
              </div>
            </div>
            <div className="rounded-md border border-border px-3 py-2">
              <div className="text-xs text-muted-foreground">{gt`Estimated Cost`}</div>
              <div className="font-semibold tabular-nums">
                {formatUsd(target.stats.estimatedCostUsd)}
              </div>
            </div>
          </div>
        </div>

        {target.summary ? (
          <div className="space-y-1.5">
            <div className="text-xs font-medium text-muted-foreground">{gt`Summary`}</div>
            <p className="rounded-md border border-border bg-muted/20 p-3 text-sm whitespace-pre-wrap">
              {target.summary}
            </p>
          </div>
        ) : null}

        {threadRef ? (
          <>
            <WorklogThreadLinks
              threadRef={threadRef}
              window={
                props.block
                  ? { startMs: props.block.startedAtMs, endMs: props.block.endedAtMs }
                  : { startMs: props.slice!.sliceStartMs, endMs: props.slice!.sliceEndMs }
              }
            />
            <div className="pt-2">
              <Button
                className="w-full"
                variant="default"
                onClick={() => {
                  props.onClose();
                  void navigate({ to: "/$environmentId/$threadId", params: threadRef });
                }}
              >
                <ExternalLinkIcon className="size-4" />
                {gt`Open Thread`}
              </Button>
            </div>
          </>
        ) : null}
      </div>
    </section>
  );
}

function WorklogThreadLinks(props: {
  readonly threadRef: ScopedThreadRef;
  readonly window: { readonly startMs: number; readonly endMs: number };
}) {
  const gt = useGT();
  const liveShell = useQuietThreadShell(props.threadRef);
  // The live shell list leaves out older settled threads, which most worklog history is.
  const family = useEnvironmentQuery(
    liveShell === null
      ? orchestrationEnvironment.threadFamily({
          environmentId: props.threadRef.environmentId,
          input: { threadId: props.threadRef.threadId },
        })
      : null,
  ).data;
  const storedShell = family?.threads.find((thread) => thread.id === props.threadRef.threadId);
  const links = partitionWorklogThreadLinks(
    liveShell ??
      (storedShell
        ? { pullRequests: threadPullRequestsOf(storedShell), issues: storedShell.issues }
        : null),
    props.window,
  );
  const pullRequestRow = (link: ThreadPullRequestLink) => (
    <WorklogLinkRow
      key={threadPullRequestKeyOf(link)}
      url={link.url}
      glyph={
        link.snapshot ? (
          <PullRequestStateGlyph state={link.snapshot.state} isDraft={link.snapshot.isDraft} />
        ) : (
          <PullRequestGlyph.pullRequest
            aria-hidden
            className="size-4 shrink-0 text-muted-foreground"
          />
        )
      }
      reference={`${link.repository} #${link.number}`}
      title={link.snapshot?.title}
    />
  );
  return (
    <>
      {links.runPullRequests.length > 0 ? (
        <WorklogLinkGroup title={gt`From this run`}>
          {links.runPullRequests.map(pullRequestRow)}
        </WorklogLinkGroup>
      ) : null}
      {links.issues.length + links.threadPullRequests.length > 0 ? (
        <WorklogLinkGroup title={gt`Linked to this thread`}>
          {links.issues.map((link) => (
            <WorklogIssueLinkRow
              key={threadIssueKeyOf(link)}
              environmentId={props.threadRef.environmentId}
              link={link}
            />
          ))}
          {links.threadPullRequests.map(pullRequestRow)}
        </WorklogLinkGroup>
      ) : null}
    </>
  );
}

function WorklogLinkGroup(props: { readonly title: string; readonly children: ReactNode }) {
  return (
    <div className="space-y-1.5">
      <div className="text-xs font-medium text-muted-foreground">{props.title}</div>
      <div className="space-y-1.5">{props.children}</div>
    </div>
  );
}

function WorklogIssueLinkRow(props: {
  readonly environmentId: EnvironmentId;
  readonly link: ThreadIssueLink;
}) {
  const detail = useLinkedIssueDetail(props.environmentId, props.link);
  return (
    <WorklogLinkRow
      url={props.link.url}
      glyph={
        detail ? (
          <IssueStateGlyph state={detail.state} tracker={detail.tracker} />
        ) : (
          <IssueGlyph.issue aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        )
      }
      reference={`${props.link.scope} ${props.link.displayKey}`}
      title={detail?.title ?? props.link.title}
    />
  );
}

function WorklogLinkRow(props: {
  readonly url: string;
  readonly glyph: ReactNode;
  readonly reference: string;
  readonly title: string | undefined;
}) {
  return (
    <a
      href={props.url}
      target="_blank"
      rel="noopener noreferrer"
      className="flex min-w-0 items-center gap-2 rounded-md border border-border px-3 py-2 text-sm hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
    >
      {props.glyph}
      <span className="min-w-0 flex-1">
        <span className="block truncate font-mono text-xs text-muted-foreground">
          {props.reference}
        </span>
        {props.title ? <span className="block truncate">{props.title}</span> : null}
      </span>
      <ExternalLinkIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
    </a>
  );
}

export interface WorklogStatsDialogProps {
  readonly open: boolean;
  readonly stats: WorklogRangeStatsSummary;
  readonly onOpenChange: (open: boolean) => void;
}

export function WorklogStatsDialog(props: WorklogStatsDialogProps) {
  const gt = useGT();
  const locale = useLocale() || "en-US";
  const { stats } = props;

  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{gt`Worklog Statistics`}</DialogTitle>
          <DialogDescription>
            {gt`Parallel agent runtime, concurrency, cost, and workspace distribution for this range.`}
          </DialogDescription>
        </DialogHeader>

        <DialogPanel>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div className="rounded-lg border border-border bg-muted/30 p-3">
              <div className="text-xs text-muted-foreground">{gt`Parallel Total`}</div>
              <div className="text-lg font-semibold tabular-nums">
                {formatHoursFromMs(stats.totalDurationMs)}
              </div>
            </div>
            <div className="rounded-lg border border-border bg-muted/30 p-3">
              <div className="text-xs text-muted-foreground">{gt`Active Clock`}</div>
              <div className="text-lg font-semibold tabular-nums">
                {formatHoursFromMs(stats.totalUnionDurationMs)}
              </div>
            </div>
            <div className="rounded-lg border border-border bg-muted/30 p-3">
              <div className="text-xs text-muted-foreground">{gt`Max Concurrency`}</div>
              <div className="text-lg font-semibold tabular-nums">{stats.maxConcurrency}</div>
            </div>
            <div className="rounded-lg border border-border bg-muted/30 p-3">
              <div className="text-xs text-muted-foreground">{gt`Estimated Cost`}</div>
              <div className="text-lg font-semibold tabular-nums">
                {formatUsd(stats.totals.estimatedCostUsd)}
              </div>
            </div>
          </div>

          <div className="space-y-2">
            <h3 className="text-sm font-medium">{gt`By Agent`}</h3>
            {stats.byProvider.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                {gt`No worklog activity in this range.`}
              </p>
            ) : (
              <div className="space-y-2">
                {stats.byProvider.map((item) => {
                  const pct = Math.round(item.durationRatio * 100);
                  return (
                    <div key={item.provider} className="space-y-1">
                      <div className="flex items-center justify-between text-xs">
                        <span className="font-medium">
                          {`[${getAgentShortCode(item.provider)}] ${item.provider}`}
                        </span>
                        <span className="text-muted-foreground tabular-nums">
                          {`${formatHoursFromMs(item.totalDurationMs)} (${pct}%) · ${formatUsd(item.stats.estimatedCostUsd)}`}
                        </span>
                      </div>
                      <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                        <div
                          className="h-full rounded-full bg-primary"
                          style={{ width: `${Math.max(2, pct)}%` }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <Separator />

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <h3 className="text-sm font-medium">{gt`Daily Totals`}</h3>
              {stats.daily.length === 0 ? (
                <p className="text-xs text-muted-foreground">{gt`No daily records.`}</p>
              ) : (
                <div className="space-y-1.5">
                  {stats.daily.map((day) => (
                    <div
                      key={day.day}
                      className="flex items-center justify-between rounded-md border border-border px-2.5 py-1.5 text-xs"
                    >
                      <span className="font-mono">{day.day}</span>
                      <span className="tabular-nums">
                        {`${formatHoursFromMs(day.totalDurationMs)} · ${day.turnsCount}t`}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="space-y-2">
              <h3 className="text-sm font-medium">{gt`Top Workspaces`}</h3>
              {stats.topProjects.length === 0 ? (
                <p className="text-xs text-muted-foreground">{gt`No workspaces.`}</p>
              ) : (
                <div className="space-y-1.5">
                  {stats.topProjects.slice(0, 6).map((project) => (
                    <div
                      key={`${project.projectId ?? "none"}-${project.projectTitle}`}
                      className="flex items-center justify-between gap-2 rounded-md border border-border px-2.5 py-1.5 text-xs"
                    >
                      <span className="min-w-0 truncate font-medium">{project.projectTitle}</span>
                      <span className="shrink-0 text-muted-foreground tabular-nums">
                        {`${formatHoursFromMs(project.totalDurationMs)} (${project.entriesCount.toLocaleString(locale)})`}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </DialogPanel>

        <DialogFooter>
          <Button variant="outline" onClick={() => props.onOpenChange(false)}>
            {gt`Close`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

export interface WorklogIcalDialogProps {
  readonly open: boolean;
  readonly blocks: ReadonlyArray<MergedWorklogCoreBlock>;
  readonly timeZone: string;
  readonly nowMs: number;
  readonly environments: ReadonlyArray<EnvironmentWorklogStatus>;
  readonly defaultEnvironmentId: EnvironmentId | null;
  readonly onOpenChange: (open: boolean) => void;
}

export function WorklogIcalDialog(props: WorklogIcalDialogProps) {
  const gt = useGT();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const connectedEnvironments = props.environments.filter((env) => env.isConnected);
  const [selectedEnvId, setSelectedEnvId] = useState<EnvironmentId | null>(
    props.defaultEnvironmentId ?? connectedEnvironments[0]?.environmentId ?? null,
  );
  const effectiveEnvId =
    selectedEnvId ?? props.defaultEnvironmentId ?? connectedEnvironments[0]?.environmentId ?? null;

  const { feeds, isPending, httpBaseUrl, canManage, createFeed, rotateToken, deleteFeed } =
    useWorklogIcalFeeds(effectiveEnvId);

  const [feedName, setFeedName] = useState("");
  const [latestIssuedUrl, setLatestIssuedUrl] = useState<string | null>(null);
  const [copiedUrl, setCopiedUrl] = useState(false);

  const handleDownloadIcs = () => {
    if (primaryEnvironmentId === null) return;
    const ics = generateWorklogDownload(props.blocks, {
      primaryEnvironmentId,
      timeZone: props.timeZone,
      generatedAt: props.nowMs,
    });
    triggerIcsDownload("t3-agent-worklog.ics", ics);
  };

  const handleCreateFeed = async () => {
    if (!effectiveEnvId) return;
    const resolvedName = feedName.trim() || gt`T3 Code Agent Worklog`;
    const res = await createFeed(effectiveEnvId, {
      name: resolvedName,
      timeZone: props.timeZone,
      gapToleranceMinutes: 5,
      includeStatsInDescription: true,
      includeThreadUrl: true,
    });
    if (res._tag === "Success") {
      setFeedName("");
      setLatestIssuedUrl(buildIcalSubscriptionUrl(httpBaseUrl, res.value.rawToken));
      setCopiedUrl(false);
    }
  };

  const handleRotateFeed = async (feedId: IcalFeedId) => {
    if (!effectiveEnvId) return;
    const res = await rotateToken(effectiveEnvId, feedId);
    if (res._tag === "Success") {
      setLatestIssuedUrl(buildIcalSubscriptionUrl(httpBaseUrl, res.value.rawToken));
      setCopiedUrl(false);
    }
  };

  const handleDeleteFeed = async (feedId: IcalFeedId) => {
    if (!effectiveEnvId) return;
    await deleteFeed(effectiveEnvId, feedId);
  };

  const handleCopyUrl = async () => {
    if (!latestIssuedUrl || typeof navigator === "undefined" || !navigator.clipboard) return;
    await navigator.clipboard.writeText(latestIssuedUrl);
    setCopiedUrl(true);
  };

  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>{gt`iCalendar Export & Subscription`}</DialogTitle>
          <DialogDescription>
            {gt`Download an .ics file for the current view or subscribe from Google Calendar / Apple Calendar.`}
          </DialogDescription>
        </DialogHeader>

        <DialogPanel>
          <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-muted/30 p-3">
            <div className="min-w-0">
              <div className="text-sm font-medium">{gt`One-click .ics Export`}</div>
              <div className="text-xs text-muted-foreground">
                {gt`Includes ${{ count: props.blocks.length }} worklog blocks in RFC 5545 format.`}
              </div>
            </div>
            <Button
              size="sm"
              variant="default"
              onClick={handleDownloadIcs}
              disabled={primaryEnvironmentId === null}
            >
              <DownloadIcon className="size-4" />
              {gt`Download .ics`}
            </Button>
          </div>

          <Separator />

          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-sm font-medium">
                <CalendarIcon className="size-4" />
                <span>{gt`Server Subscription Feeds`}</span>
              </div>
              {connectedEnvironments.length > 1 ? (
                <Select
                  value={effectiveEnvId ?? ""}
                  onValueChange={(value) => {
                    if (value) setSelectedEnvId(value as EnvironmentId);
                  }}
                >
                  <SelectTrigger className="w-44" size="sm">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    {connectedEnvironments.map((env) => (
                      <SelectItem key={env.environmentId} value={env.environmentId}>
                        {env.label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              ) : null}
            </div>

            {effectiveEnvId === null ? (
              <p className="text-xs text-muted-foreground">
                {gt`Connect an environment to create a live iCal subscription URL.`}
              </p>
            ) : (
              <>
                <div className="flex gap-2">
                  <Input
                    className="flex-1"
                    placeholder={gt`Feed name (e.g. Worklog)`}
                    value={feedName}
                    onChange={(event) => setFeedName(event.target.value)}
                  />
                  <Button
                    disabled={!canManage}
                    size="sm"
                    variant="outline"
                    onClick={() => void handleCreateFeed()}
                  >
                    {gt`Create URL`}
                  </Button>
                </div>

                {latestIssuedUrl ? (
                  <div className="space-y-1.5 rounded-lg border border-border bg-accent/40 p-3">
                    <div className="text-xs font-medium">
                      {gt`Subscription URL (copy now; token is hashed on server)`}
                    </div>
                    <div className="flex items-center gap-2">
                      <Input readOnly className="flex-1" value={latestIssuedUrl} />
                      <Button size="sm" variant="outline" onClick={() => void handleCopyUrl()}>
                        {copiedUrl ? (
                          <CheckIcon className="size-3.5" />
                        ) : (
                          <CopyIcon className="size-3.5" />
                        )}
                        {copiedUrl ? gt`Copied` : gt`Copy`}
                      </Button>
                    </div>
                  </div>
                ) : null}

                {isPending ? (
                  <p className="text-xs text-muted-foreground">{gt`Loading feeds...`}</p>
                ) : feeds.length === 0 ? (
                  <p className="text-xs text-muted-foreground">
                    {gt`No active iCal subscription feeds on this environment.`}
                  </p>
                ) : (
                  <div className="space-y-2">
                    {feeds.map((feed) => (
                      <div
                        key={feed.id}
                        className="flex items-center justify-between gap-2 rounded-md border border-border px-3 py-2 text-sm"
                      >
                        <div className="min-w-0">
                          <div className="truncate font-medium">{feed.name}</div>
                          <div className="text-xs text-muted-foreground">
                            {gt`${{ timeZone: feed.timeZone }} · ${{ minutes: feed.gapToleranceMinutes }}m gap`}
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          <Button
                            aria-label={gt`Rotate token`}
                            disabled={!canManage}
                            size="icon-xs"
                            variant="ghost"
                            onClick={() => void handleRotateFeed(feed.id)}
                          >
                            <RefreshCwIcon className="size-3.5" />
                          </Button>
                          <Button
                            aria-label={gt`Delete feed`}
                            disabled={!canManage}
                            size="icon-xs"
                            variant="ghost-destructive"
                            onClick={() => void handleDeleteFeed(feed.id)}
                          >
                            <Trash2Icon className="size-3.5" />
                          </Button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </>
            )}
          </div>
        </DialogPanel>

        <DialogFooter>
          <Button variant="outline" onClick={() => props.onOpenChange(false)}>
            {gt`Close`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
