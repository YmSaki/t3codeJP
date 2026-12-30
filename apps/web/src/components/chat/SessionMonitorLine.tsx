import { plural, part } from "gt-react";
import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  SessionMonitorFinding,
  SessionMonitorRef,
  SessionMonitorStatus,
} from "@t3tools/contracts/sessionMonitor";
import { T, useGT, Var } from "gt-react";
import { EyeIcon } from "lucide-react";
import { useState } from "react";

import { useMessages } from "gt-react";
import { sessionMonitorEnvironment } from "../../state/sessionMonitors";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { InlineButton } from "../ui/button";
import { toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { resolveExternalWebLinkHref } from "./externalLinkContextMenu";

interface PullRequestLink {
  readonly repository: string;
  readonly number: number;
  readonly url: string;
}

/** The monitor watching this thread and what it found, at the end of the timeline. */
export function SessionMonitorLine(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly onJump: (ref: SessionMonitorRef) => boolean;
  readonly monitor: SessionMonitorStatus;
  readonly pullRequests: ReadonlyArray<PullRequestLink>;
}) {
  const gt = useGT();
  const m = useMessages();
  const setMonitor = useAtomCommand(sessionMonitorEnvironment.set, { reportFailure: false });
  const permitted = useAtomValue(sessionMonitorEnvironment.set.permissionAtom(props.environmentId));
  const [stopping, setStopping] = useState(false);
  const findings = props.monitor.findings.toSorted(
    (left, right) =>
      Number(left.status === "resolved") - Number(right.status === "resolved") ||
      right.openedAt.localeCompare(left.openedAt),
  );
  const openCount = findings.filter((finding) => finding.status === "open").length;
  const classifier = props.monitor.classifier;

  const jump = (ref: SessionMonitorRef) => {
    if (!props.onJump(ref)) toastManager.add({ type: "info", title: gt`Unavailable` });
  };

  const stop = async () => {
    setStopping(true);
    const result = await setMonitor({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, active: false },
    });
    setStopping(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not stop the session monitor`,
        description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? undefined,
      });
    }
  };

  const targetLink = (finding: SessionMonitorFinding) => {
    const { target } = finding;
    const label = `${target.repository ?? ""}#${target.number}`;
    const link =
      target.type === "pull_request"
        ? props.pullRequests.find(
            (candidate) =>
              candidate.number === target.number &&
              (target.repository === null ||
                candidate.repository.toLowerCase() === target.repository.toLowerCase()),
          )
        : undefined;
    const href = link === undefined ? null : resolveExternalWebLinkHref(link.url);
    return href ? (
      <a href={href} target="_blank" rel="noreferrer" className="text-foreground hover:underline">
        {label}
      </a>
    ) : (
      <span className="text-foreground">{label}</span>
    );
  };

  return (
    <div
      data-chat-session-monitor="true"
      className="mx-auto w-full min-w-0 max-w-(--chat-content-max-width) px-1 pb-2 text-muted-foreground text-xs"
    >
      <div className="flex min-w-0 items-center gap-1.5 [&_svg]:size-3.5 [&_svg]:shrink-0">
        <EyeIcon />
        <span className="min-w-0 truncate">
          {openCount === 0
            ? gt`Session monitor is watching this session`
            : gt`${plural({ count: openCount }, { one: part`Session monitor: ${{ count: openCount }} open finding`, other: part`Session monitor: ${{ count: openCount }} open findings` })}`}
        </span>
        <span aria-hidden="true">·</span>
        <InlineButton disabled={!permitted || stopping} onClick={() => void stop()}>
          {stopping ? gt`Stopping...` : gt({ context: "stop the session monitor" })`Stop`}
        </InlineButton>
      </div>
      {classifier.status === "failed" ? (
        <Tooltip>
          <TooltipTrigger render={<p className="ps-5 text-warning-foreground" />}>
            {gt`The monitor could not read the latest activity.`}
          </TooltipTrigger>
          <TooltipPopup>{classifier.detail}</TooltipPopup>
        </Tooltip>
      ) : null}
      {props.monitor.missedRecords > 0 ? (
        <p className="ps-5 text-warning-foreground">
          {gt`${plural({ count: props.monitor.missedRecords }, { one: part`${{ count: props.monitor.missedRecords }} record could not be read, so work in it is unverified.`, other: part`${{ count: props.monitor.missedRecords }} records could not be read, so work in them is unverified.` })}`}
        </p>
      ) : null}
      {findings.length > 0 ? (
        <ul className="mt-1 space-y-1 ps-5">
          {findings.map((finding) => (
            <li key={finding.key} className="min-w-0">
              <div className="flex flex-wrap items-center gap-1">
                {finding.kind === "review_at_concern_head" ? (
                  <span>
                    <T>
                      Review of <Var>{targetLink(finding)}</Var> started at{" "}
                      <Var>{finding.headSha?.slice(0, 10) ?? "?"}</Var> while a concern on that head
                      is open.
                    </T>
                  </span>
                ) : (
                  <span>
                    <T>
                      Work on <Var>{targetLink(finding)}</Var> started before its check finished.
                    </T>
                  </span>
                )}
                <InlineButton onClick={() => jump(finding.basis)}>{gt`Source`}</InlineButton>
                <InlineButton onClick={() => jump(finding.action)}>{gt`Action`}</InlineButton>
                {finding.verification === "unverified" ? (
                  <Badge variant="warning" size="sm">
                    {gt`Unverified`}
                  </Badge>
                ) : null}
                {finding.status === "resolved" ? (
                  <Badge variant="success" size="sm">
                    {finding.resolution === "head_moved"
                      ? gt`Resolved: head moved`
                      : finding.resolution === "concern_cleared"
                        ? gt`Resolved: concern cleared`
                        : gt`Resolved: check finished`}
                  </Badge>
                ) : null}
              </div>
              {finding.status === "open" ? (
                <p>
                  {finding.kind === "review_at_concern_head"
                    ? gt`Check that the fix is pushed before the review goes on.`
                    : gt`Read the check's result before this work goes on.`}
                </p>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
