import type { PullRequestComment, PullRequestDetail } from "@t3tools/contracts/pullRequest";
import type { ServerSettings } from "@t3tools/contracts/settings";
import type {
  ThreadPullRequestLink,
  ThreadPullRequestWatch,
} from "@t3tools/contracts/threadPullRequest";
import * as DateTime from "effect/DateTime";

export type OwnPostsSince = NonNullable<ServerSettings["pullRequestWatchOwnPostsSince"]>;

const ownPostLogin = (detail: Pick<PullRequestDetail, "viewer" | "author">) =>
  (detail.viewer ?? detail.author?.login)?.toLowerCase();

export const remarkActiveAt = (remark: PullRequestComment) => remark.editedAt ?? remark.createdAt;

const remarkSecond = (at: string) => Math.floor(Date.parse(at) / 1000) * 1000;

/** Windows the thread posted in that a remark at or after `through` can still fall in. */
const OWN_POST_WINDOWS = 20;

/**
 * A post is the thread's own when T3 posted it for the thread, by ID, or when the reading account
 * commented the way a CLI command of the thread was commenting on this pull request, while it ran.
 * A review is never taken on time alone, since another session's request for changes looks the
 * same. Anything else from the same account is someone else: a maintainer, or another thread.
 */
export function isThreadOwnPost(
  watch: Pick<ThreadPullRequestWatch, "ownPostWindows" | "ownRemarkIds">,
  detail: Pick<PullRequestDetail, "viewer" | "author">,
  remark: PullRequestComment,
): boolean {
  if (watch.ownRemarkIds?.includes(remark.id) === true) return true;
  if (remark.kind === "review") return false;
  if (remark.author?.login.toLowerCase() !== ownPostLogin(detail)) return false;
  const at = Date.parse(remarkActiveAt(remark));
  return (watch.ownPostWindows ?? []).some(
    (window) =>
      remarkSecond(window.from) <= at &&
      at <= Date.parse(window.to) &&
      (window.kinds === undefined || window.kinds.includes(remark.kind)),
  );
}

/**
 * The window a post starting now lands in: a few seconds of clock skew before, and time for the
 * host to take it after. A longer post is noted again when it finishes.
 */
export const ownPostWindowOver = (startedAt: number, endedAt: number) => ({
  from: DateTime.formatIso(DateTime.makeUnsafe(startedAt - 5_000)),
  to: DateTime.formatIso(DateTime.makeUnsafe(endedAt + 5_000)),
});

export const ownPostWindowAt = (now: number) => ownPostWindowOver(now, now + 2 * 60_000);

// Longer than any post takes, so a post whose end was never noted stops holding remarks back.
const POST_IN_FLIGHT_MS = 2 * 60_000;

/** Whether the thread is posting through T3 now, so remarks wait until the host names its own. */
export const postInFlight = (watch: Pick<ThreadPullRequestWatch, "postsInFlight">, now: number) =>
  (watch.postsInFlight ?? []).some((post) => now - Date.parse(post.since) < POST_IN_FLIGHT_MS);

export function liveOwnPostWindows(
  windows: ThreadPullRequestWatch["ownPostWindows"],
  remarksThrough: string,
): ThreadPullRequestWatch["ownPostWindows"] {
  const through = remarkSecond(remarksThrough);
  const live = (windows ?? []).filter((window) => Date.parse(window.to) >= through);
  return live.length === 0 ? undefined : live.slice(-OWN_POST_WINDOWS);
}

/**
 * Whether a watch on one of these links passes on a remark posted at this URL and time. A watch's
 * first read takes remarks from its start on, so an older one is still the sender's to deliver.
 */
export const watchDeliversRemarkAt = (
  links: ReadonlyArray<Pick<ThreadPullRequestLink, "url" | "watch">>,
  remarkUrl: string,
  postedAt: string,
) => {
  const page = remarkUrl.split("#")[0];
  return links.some(
    (link) =>
      link.watch !== undefined &&
      link.url === page &&
      Date.parse(postedAt) >= Date.parse(link.watch.startedAt),
  );
};

export const initialOwnRemarksThrough = (watch: Pick<ThreadPullRequestWatch, "startedAt">) =>
  remarkSecond(watch.startedAt);

export const isInitialOwnRemarksSecond = (
  watch: Pick<ThreadPullRequestWatch, "startedAt">,
  at: string,
) => remarkSecond(at) === initialOwnRemarksThrough(watch);

export function ownPostsCutoff(
  detail: Pick<PullRequestDetail, "provider" | "viewer" | "baseRepositoryUserOwnerLogin">,
  since: OwnPostsSince,
): number {
  if (detail.provider !== "github" || detail.viewer === undefined) return Infinity;
  const ownsBase =
    detail.baseRepositoryUserOwnerLogin?.toLowerCase() === detail.viewer.toLowerCase();
  return Math.min(
    since.everywhere ?? Infinity,
    ownsBase ? (since.ownedRepos ?? Infinity) : Infinity,
  );
}

export function requiresOwnPostsSettings(
  watch: ThreadPullRequestWatch,
  detail: Pick<PullRequestDetail, "provider" | "viewer" | "author">,
  remarks: readonly PullRequestComment[] | null,
): boolean {
  return (
    detail.provider === "github" &&
    detail.viewer !== undefined &&
    unseenPullRequestRemarks(watch, detail, remarks).some((remark) =>
      isThreadOwnPost(watch, detail, remark),
    )
  );
}

export function unseenPullRequestRemarks(
  watch: ThreadPullRequestWatch,
  detail: Pick<PullRequestDetail, "viewer" | "author">,
  remarks: readonly PullRequestComment[] | null,
): readonly PullRequestComment[] {
  const through = Date.parse(watch.remarksThrough);
  const suppressedById = new Map(
    (watch.suppressedRemarks ?? []).map((remark) => [remark.id, remark.at]),
  );
  const initialOwnThrough = initialOwnRemarksThrough(watch);
  return (remarks ?? []).filter((remark) => {
    const at = Date.parse(remarkActiveAt(remark));
    if (suppressedById.get(remark.id) === remarkActiveAt(remark)) return false;
    return (
      at > through ||
      (at === through && !watch.remarkIds.includes(remark.id)) ||
      (isThreadOwnPost(watch, detail, remark) &&
        through === Date.parse(watch.startedAt) &&
        at >= initialOwnThrough &&
        !watch.remarkIds.includes(remark.id))
    );
  });
}
