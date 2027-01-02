import type { IssueDetail, IssueEvent, ThreadIssueLink } from "@t3tools/contracts/issue";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

type IssueKeyFields = Pick<IssueDetail, "scope" | "displayKey">;

/** A team key already includes its scope, while an issue number needs its repository. */
function issueKeyIncludesScope({ scope, displayKey }: IssueKeyFields) {
  return displayKey.startsWith(`${scope}-`);
}

export function issueDisplayKey(issue: IssueKeyFields) {
  return issueKeyIncludesScope(issue) ? issue.displayKey : `${issue.scope} ${issue.displayKey}`;
}

/** iOS fits a choice on one line, so the repository shows only when the issues are from several. */
export function issueChoiceLabels(issues: ReadonlyArray<ThreadIssueLink>) {
  const sameScope = issues.every((issue) => issue.scope === issues[0]?.scope);
  return issues.map(
    (issue) => `${sameScope ? issue.displayKey : issueDisplayKey(issue)} · ${issue.title}`,
  );
}

/** "completed" → "Completed"; a reason the tracker spells with a dash reads as words. */
function issueCloseReasonLabel(reason: string): string {
  const words = reason.replace(/[-_]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function issueEventSentence(event: IssueEvent, resolve: M = mSource): string {
  switch (event.kind) {
    case "closed":
      return event.detail
        ? resolve(
            msg`closed this as ${{ reason: issueCloseReasonLabel(event.detail).toLowerCase() }}`,
          )
        : resolve(msg("closed this"));
    case "reopened":
      return resolve(msg("reopened this"));
    case "labeled":
      return event.detail
        ? resolve(msg`added the ${{ label: event.detail }} label`)
        : resolve(msg("added a label"));
    case "unlabeled":
      return event.detail
        ? resolve(msg`removed the ${{ label: event.detail }} label`)
        : resolve(msg("removed a label"));
    case "assigned":
      return event.detail
        ? resolve(msg`assigned ${{ person: event.detail }}`)
        : resolve(msg("assigned someone"));
    case "unassigned":
      return event.detail
        ? resolve(msg`unassigned ${{ person: event.detail }}`)
        : resolve(msg("unassigned someone"));
    case "renamed":
      return event.detail
        ? resolve(msg`renamed this to “${{ title: event.detail }}”`)
        : resolve(msg("renamed this"));
    case "referenced":
      return event.detail
        ? resolve(msg`referenced this from ${{ source: event.detail }}`)
        : resolve(msg("referenced this"));
    case "state-changed":
      return event.detail
        ? resolve(msg`moved this to ${{ state: event.detail }}`)
        : resolve(msg("changed the state"));
  }
}

/**
 * What the viewer may do to an issue here: the client's write scope, the issue being inside a
 * project's scope, what the tracker can do at all, and what it grants this account.
 */
export function issueWriteAccess(detail: IssueDetail, canWrite: boolean, resolve: M = mSource) {
  const blocked = !canWrite
    ? resolve(msg("Writing to this tracker needs the source-control write scope."))
    : detail.writable
      ? null
      : detail.readOnlyReason === "scope-unverified"
        ? resolve(
            msg(
              "This issue's repository could not be matched to its workspace, so it is read-only here. Refresh to try again.",
            ),
          )
        : resolve(
            msg("This issue is outside every workspace's own scope, so it is read-only here."),
          );
  const may = (capability: boolean, permission: boolean) =>
    blocked === null && capability && permission;
  const comment = may(detail.capabilities.comment, detail.viewerPermissions.comment);
  return {
    blocked,
    comment,
    /** Why the viewer cannot comment here; null when they can. */
    commentBlocked: comment
      ? null
      : (blocked ??
        (detail.viewerPermissions.commentRestriction === "locked"
          ? resolve(msg("This issue is locked, so only collaborators can comment on it."))
          : detail.viewerPermissions.commentRestriction === "archived"
            ? resolve(msg("This issue's repository is archived, so nobody can comment on it."))
            : resolve(msg("The tracker does not let your account comment on this issue.")))),
    edit: may(detail.capabilities.edit, detail.viewerPermissions.edit),
    labels: may(detail.capabilities.labels, detail.viewerPermissions.labels),
    assignees: may(detail.capabilities.assignees, detail.viewerPermissions.assignees),
    react: blocked === null && detail.capabilities.reactions,
    /** The states the issue can move to; empty when the viewer may not move it. */
    states: may(true, detail.viewerPermissions.setState)
      ? detail.states.filter((state) => state.name !== detail.state.name)
      : [],
  };
}

/** A write the tracker refused for the signed-in account, which the detail could not foresee. */
export function isIssueWriteForbidden(failure: unknown): boolean {
  return (
    typeof failure === "object" &&
    failure !== null &&
    "_tag" in failure &&
    failure._tag === "IssueOperationError" &&
    "forbidden" in failure &&
    failure.forbidden === true
  );
}
