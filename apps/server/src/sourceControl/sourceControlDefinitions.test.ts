import { expect, it } from "@effect/vitest";

import {
  BUILT_IN_SOURCE_CONTROL_DRIVER_LIST,
  changeRequestPostBy,
  changeRequestsClosedBy,
  sourceControlDefinitions,
} from "./sourceControlDefinitions.ts";

it("runs a driver for every host the server and clients read, in their order", () => {
  expect(BUILT_IN_SOURCE_CONTROL_DRIVER_LIST.map((driver) => driver.definition)).toEqual(
    sourceControlDefinitions.definitions,
  );
});

it.each([
  "C:/repos/project",
  "C:\\repos\\project",
  "/srv/git/repo.git",
  "./team:group/repo",
  "file:///srv/git/repo.git",
  "hg::team/repo",
  "codecommit::us-east-1://repo",
])("finds no host in %s, which git does not read as SSH", (remoteUrl) => {
  expect(sourceControlDefinitions.recognizeRemote(remoteUrl)).toBeNull();
});

it.each([
  ["https://github.com/Acme/Web/issues/42", "github", "github.com", "acme/web", "42"],
  [
    "https://gitlab.acme.test/group/sub/web/-/issues/7",
    "gitlab",
    "gitlab.acme.test",
    "group/sub/web",
    "7",
  ],
  ["https://codeberg.org/acme/web/issues/3", "forgejo", "codeberg.org", "acme/web", "3"],
  [
    "https://dev.azure.com/acme/Web%20App/_workitems/edit/9",
    "azure-devops",
    "dev.azure.com",
    "acme/web app",
    "9",
  ],
] as const)("reads %s as an issue on its host", (url, kind, host, scope, key) => {
  const parsed = sourceControlDefinitions.parseIssueUrl(url);
  expect(parsed?.definition.kind).toBe(kind);
  expect(parsed?.link).toEqual({ host, scope, key });
});

it.each([
  "https://github.com/acme/web/pull/42",
  "https://example.test/acme/web/issues/42",
  "https://github.com/acme/web/issues/0",
])("does not read %s as an issue", (url) => {
  expect(sourceControlDefinitions.parseIssueUrl(url)).toBeNull();
});

it.each([
  ["gh pr merge 19 --squash", [19]],
  ['gh pr merge "19" --squash', [19]],
  ['/bin/zsh -lc "gh pr merge 19"', [19]],
  ['gh pr merge 19 --squash --subject "Release 20"', [19]],
  [`/bin/zsh -lc "gh pr merge 19 --subject 'Release 20'"`, [19]],
  ["gh pr merge 19 --body 'see https://github.com/o/r/pull/20'", [19]],
  ["gh pr merge 19 --body https://github.com/o/r/pull/20", [19]],
  ["gh pr merge 19 # then 20", [19]],
  ["gh pr merge --squash --match-head-commit 3b2f958 #19", [19]],
  ["gh pr close https://github.com/o/r/pull/19 && gh pr merge 20", [19, 20]],
  ["glab mr merge https://gitlab.com/o/r/-/merge_requests/7", [7]],
  ["sleep 30; cafe pr merge 26271", [26271]],
  ["az repos pr update --id 19 --status completed", [19]],
  ["az repos pr update --id=19 --status=abandoned", [19]],
  ["gh pr merge --squash", "any"],
  ["gh stack merge", "any"],
  ["gh pr merge 19 && gh pr merge --auto", "any"],
] as const)("%s closes %j", (command, expected) => {
  const closed = changeRequestsClosedBy(command);
  expect(closed === "any" ? closed : [...closed]).toEqual(expected);
});

const comment = ["issue-comment"];
const review = ["review"];
const inline = ["review-comment"];
const pr19 = { number: 19 };
const or19 = { number: 19, repository: "o/r" };
it.each([
  ['gh pr comment 19 --body "Fixed."', { kinds: comment, pullRequest: pr19 }],
  ['gh pr comment --body "Fixes #20" 19', { kinds: comment, pullRequest: pr19 }],
  ["gh pr review 19 --approve", { kinds: review, pullRequest: pr19 }],
  ['gh issue comment 19 --body "Fixed."', { kinds: comment, pullRequest: pr19 }],
  [
    "gh pr comment https://github.com/o/r/pull/19 -b done",
    { kinds: comment, pullRequest: { ...or19, host: "github.com" } },
  ],
  ["gh pr review 19 -R o/r --approve", { kinds: review, pullRequest: or19 }],
  // Anything but a plain OWNER/REPO may name another repository than it reads as.
  ["gh pr comment --repo=ghe.example.com/o/r 19 -b done", { kinds: comment, pullRequest: pr19 }],
  ["glab mr note 19 -R group/sub/project -m done", { kinds: comment, pullRequest: pr19 }],
  ["gh pr comment 19 -R https://github.com/o/r -b done", { kinds: comment, pullRequest: pr19 }],
  ['gh pr comment 19 -R "$REPO" -b done', { kinds: comment, pullRequest: pr19 }],
  [
    "gh api repos/$OWNER/$REPO/issues/19/comments -f body=Done",
    { kinds: comment, pullRequest: pr19 },
  ],
  [
    "gh api repos/:owner/:repo/issues/19/comments -f body=Done",
    { kinds: comment, pullRequest: pr19 },
  ],
  ['/bin/zsh -lc "gh pr comment --edit-last -b done"', { kinds: comment }],
  ["gh pr comment 19 -b done && gh pr review 20 --approve", { kinds: [...comment, ...review] }],
  ["gh api repos/o/r/pulls/19/comments -f body=Done", { kinds: inline, pullRequest: or19 }],
  [
    "gh api repos/o/r/pulls/19/comments/5/replies -f body=Done",
    { kinds: inline, pullRequest: or19 },
  ],
  [
    "gh api repos/{owner}/{repo}/issues/19/comments -f body=Done",
    { kinds: comment, pullRequest: pr19 },
  ],
  [
    "gh api --method=POST /repos/o/r/pulls/19/reviews --input review.json",
    { kinds: [...review, ...inline], pullRequest: or19 },
  ],
  [
    "gh api repos/o/r/pulls/19/reviews --input review.json",
    { kinds: [...review, ...inline], pullRequest: or19 },
  ],
  [
    "gh api graphql -f query='mutation { addComment(input: {}) { clientMutationId } }'",
    { kinds: comment },
  ],
  [
    "gh api graphql -f query='mutation { addPullRequestReviewThreadReply(input: {}) { comment { id } } }'",
    { kinds: inline },
  ],
  [
    "gh api graphql -f query='mutation { submitPullRequestReview(input: {}) { clientMutationId } }'",
    { kinds: [...review, ...inline] },
  ],
  ["gh api -X PATCH repos/o/r/issues/comments/5 --field body=x", {}],
  [
    "gh api graphql -f query='mutation { resolveReviewThread(input: {}) { clientMutationId } }'",
    {},
  ],
  ['glab mr note 7 -m "Fixed."', { kinds: comment, pullRequest: { number: 7 } }],
  ["gh pr view 19 --comments", undefined],
  ["gh api repos/o/r/pulls/19/comments", undefined],
  ["gh api repos/o/r/pulls/19/comments --paginate; echo -f", undefined],
  ["gh pr checks 19", undefined],
  ["gh api graphql -f query='query { repository { pullRequest { reviewThreads } } }'", undefined],
  ["gh api -X GET search/issues -f q=is:pr", undefined],
  ["gh api --method GET repos/o/r/pulls -F per_page=100", undefined],
] as const)("%s posts %j", (command, posted) => {
  expect(changeRequestPostBy(command)).toEqual(posted);
});
