import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { threadIssueKeyOf, type ThreadIssueLink } from "@t3tools/contracts/issue";
import {
  findNamedThreadIssue,
  findNamedThreadPullRequest,
  foldSearchQuery,
} from "@t3tools/shared/paletteSearch";
import {
  threadSearchPullRequests,
  type ThreadSearchPullRequest,
} from "@t3tools/shared/threadPullRequests";
import { isWebUrl, parseUrl } from "@t3tools/shared/url";
import { useRouter } from "@tanstack/react-router";
import { msg, useGT, useMessages } from "gt-react";
import { useState, type MouseEvent } from "react";

import { startDeferredChangeRequestLinkOpen, useOpenPrLink } from "~/lib/openPullRequestLink";
import { useRightPanelStore } from "~/rightPanelStore";
import { useCachedLinkedIssue } from "~/state/issues";
import {
  useLinkedThreadPullRequestSummary,
  useSharedPullRequestSummary,
} from "~/state/pullRequests";
import type { SidebarThreadSummary } from "~/types";

import { issueStatePresentation } from "./issue/issuePresentation";
import {
  resolvePullRequestState,
  reviewDecisionPresentation,
} from "./pullRequest/pullRequestPresentation";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";
import { linkedPullRequestReference } from "./ThreadStatusIndicators";

type SearchThread = Pick<SidebarThreadSummary, "id" | "projectId" | "environmentId"> &
  Partial<
    Pick<
      SidebarThreadSummary,
      "issues" | "pullRequests" | "linkedPullRequest" | "branchPullRequest"
    >
  >;

function ResultLink(props: {
  url: string;
  scope: string;
  number: string;
  status: string;
  title: string;
  onClick: (event: MouseEvent<HTMLAnchorElement>) => void;
}) {
  const enabled = isWebUrl(props.url);
  return (
    <SharedTooltipTrigger
      label={props.title}
      render={
        <a
          href={enabled ? props.url : undefined}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex max-w-full flex-wrap items-baseline gap-x-1 rounded-sm hover:text-foreground hover:underline focus-visible:outline-ring"
          onPointerDown={(event) => event.preventDefault()}
          onClick={enabled ? props.onClick : undefined}
        />
      }
    >
      <bdi className="wrap-anywhere">{props.scope}</bdi>
      <bdi className="font-medium whitespace-nowrap tabular-nums text-foreground">
        {props.number}
      </bdi>
      <span>{props.status}</span>
    </SharedTooltipTrigger>
  );
}

function IssueLink({
  threadRef,
  link,
  onOpen,
}: {
  threadRef: ScopedThreadRef;
  link: ThreadIssueLink;
  onOpen: () => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const { issue, supported } = useCachedLinkedIssue(threadRef.environmentId, link);
  return (
    <ResultLink
      url={link.url}
      scope={`${link.host}/${link.scope}`}
      number={`${gt`Issue`} ${link.displayKey}`}
      status={
        issue ? issueStatePresentation(issue.state, issue.tracker, m).label : m(msg("Not checked"))
      }
      title={issue?.title ?? link.title}
      onClick={(event) => {
        if (!supported || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
        event.preventDefault();
        useRightPanelStore.getState().openIssue(threadRef, link);
        onOpen();
      }}
    />
  );
}

function PullRequestLink({
  thread,
  link,
  onOpen,
}: {
  thread: SearchThread;
  link: ThreadSearchPullRequest["link"];
  onOpen: (event: MouseEvent<HTMLAnchorElement>, url: string) => void;
}) {
  const m = useMessages();
  const linked = "snapshot" in link ? link : null;
  const legacy = "projectId" in link ? linkedPullRequestReference(link) : null;
  const current = useLinkedThreadPullRequestSummary(thread.environmentId, thread.projectId, linked);
  const cached = useSharedPullRequestSummary(thread.environmentId, legacy);
  const pr = current ?? linked?.snapshot ?? cached;
  const status = pr
    ? resolvePullRequestState({ state: pr.state, isDraft: pr.isDraft === true }, m).label
    : m(msg("Not checked"));
  const review =
    pr?.state === "open" && !pr.isDraft && pr.reviewDecision
      ? m(reviewDecisionPresentation(pr.reviewDecision).label)
      : null;
  const host = linked?.host ?? legacy?.host ?? parseUrl(link.url)?.host;
  const term = sourceControlClients.findByChangeRequestUrl(link.url)?.changeRequest;
  return (
    <ResultLink
      url={link.url}
      scope={host ? `${host}/${link.repository}` : link.repository}
      number={`${term?.shortLabel ?? sourceControlClients.get(undefined).changeRequest.shortLabel} #${link.number}`}
      status={review ? `${status} · ${review}` : status}
      title={pr?.title ?? link.url}
      onClick={(event) => onOpen(event, link.url)}
    />
  );
}

function preview<T>(items: readonly T[], match: T | undefined, expanded: boolean) {
  return expanded || items.length <= 2 ? items : match ? [match] : items.slice(0, 1);
}

export function ThreadSearchLinks({
  thread,
  query,
  onOpen,
}: {
  thread: SearchThread;
  query: string;
  onOpen: () => void;
}) {
  if (
    !thread.issues?.length &&
    !thread.pullRequests?.length &&
    !thread.linkedPullRequest &&
    !thread.branchPullRequest
  )
    return null;
  return (
    <SearchLinks
      key={`${thread.environmentId}:${thread.id}`}
      thread={thread}
      query={query}
      onOpen={onOpen}
    />
  );
}

function SearchLinks({ thread, query, onOpen }: Parameters<typeof ThreadSearchLinks>[0]) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const openPr = useOpenPrLink();
  const router = useRouter();
  const ref = scopeThreadRef(thread.environmentId, thread.id);
  const issues = thread.issues ?? [];
  const prs = threadSearchPullRequests(thread);
  if (!issues.length && !prs.length) return null;
  const normalized = foldSearchQuery(query);
  return (
    <div className="flex flex-wrap gap-x-3 gap-y-0.5 px-2.5 pb-1.5 text-xs leading-4 text-muted-foreground">
      {preview(issues, findNamedThreadIssue(normalized, issues), expanded).map((link) => (
        <IssueLink
          key={`${threadIssueKeyOf(link)}\u0000${link.key}`}
          threadRef={ref}
          link={link}
          onOpen={onOpen}
        />
      ))}
      {preview(prs, findNamedThreadPullRequest(normalized, prs), expanded).map(({ link }) => (
        <PullRequestLink
          key={link.url}
          thread={thread}
          link={link}
          onOpen={(event, url) => {
            const anchor = event.currentTarget;
            const location = router.latestLocation;
            const isLatest = startDeferredChangeRequestLinkOpen();
            const onPreviewOpened = () => {
              if (anchor.isConnected && router.latestLocation === location && isLatest()) onOpen();
            };
            if (openPr(event, url, ref, onPreviewOpened)) onOpen();
          }}
        />
      ))}
      {issues.length > 2 || prs.length > 2 ? (
        <button
          type="button"
          className="hover:underline"
          aria-expanded={expanded}
          onPointerDown={(event) => event.preventDefault()}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? gt`Show less` : gt`Show more`}
        </button>
      ) : null}
    </div>
  );
}
