// The only stub a workflow contract run uses: the GitHub API and `context` of a manual run on main
// in a fork with no releases yet, where v1.2.3 is published from that commit.
const context = {
  eventName: "workflow_dispatch",
  ref: "refs/heads/main",
  repo: { owner: "YmSaki", repo: "t3codeJP" },
  payload: { repository: { default_branch: "main" } },
  sha: "a".repeat(40),
  runId: 100,
  runNumber: 23,
};
const assets = [
  "darwin-arm64.tar.gz",
  "linux-x64.tar.gz",
  "linux-arm64.tar.gz",
  "win32-x64.zip",
  "win32-arm64.zip",
]
  .map((platform) => `t3-1.2.3-${platform}`)
  .concat(["SHA256SUMS", "t3code-release.json", "install.sh", "install.ps1"])
  .map((name) => ({ name, state: "uploaded", size: 10 }));
const github = {
  graphql: async () => ({
    repository: { releases: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } },
  }),
  rest: {
    actions: { getWorkflowRun: async () => ({ data: { created_at: "2026-11-24T23:55:00Z" } }) },
    repos: {
      compareCommitsWithBasehead: async () => ({ data: { status: "ahead" } }),
      getCommit: async () => ({ data: { sha: context.sha } }),
      getReleaseByTag: async () => ({
        data: {
          tag_name: "v1.2.3",
          draft: false,
          prerelease: false,
          published_at: "2026-11-27T00:00:00Z",
          assets,
        },
      }),
    },
  },
};

module.exports = { context, github };
