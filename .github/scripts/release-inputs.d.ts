// What the fork release plans receive from actions/github-script and their workflow steps. The
// modules that take these are `// @ts-check`ed against them, and their results are inferred.
type Repo = { readonly owner: string; readonly repo: string };

export interface ReleaseContext {
  readonly eventName: string;
  readonly ref: string;
  readonly sha: string;
  readonly runId: number;
  readonly runNumber: number;
  readonly repo: Repo;
  readonly payload: { readonly repository?: { readonly default_branch?: string } };
}

type GetCommit = (params: Repo & { readonly ref: string }) => Promise<{ data: { sha: string } }>;

interface ReleaseCiRun {
  id: number;
  head_sha: string;
  head_branch: string | null;
  event: string;
  status: string;
  conclusion: string | null;
}

export interface ReleaseCiJob {
  name: string;
  status: string;
  conclusion: string | null;
}

/** The GitHub API calls planForkRelease makes. */
export interface ForkReleaseGitHub {
  graphql(
    query: string,
    variables: Repo & { readonly cursor: string | null },
  ): Promise<{
    repository: {
      releases: {
        nodes: ReadonlyArray<{
          tagName: string;
          isDraft: boolean;
          isPrerelease: boolean;
          publishedAt: string | null;
        }>;
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
      };
    };
  }>;
  paginate: {
    iterator(
      endpoint: ForkReleaseGitHub["rest"]["pulls"]["list"],
      params: Repo & {
        base: string;
        state: "closed";
        sort: "updated";
        direction: "desc";
        per_page: number;
      },
    ): AsyncIterable<{
      data: ReadonlyArray<{ merged_at: string | null; merge_commit_sha: string | null }>;
    }>;
  };
  rest: {
    pulls: { list: () => unknown };
    actions: {
      listWorkflowRuns?(
        params: Repo & {
          workflow_id: string;
          head_sha: string;
          event: string;
          status: "completed";
          per_page: number;
        },
      ): Promise<{ data: { workflow_runs: Array<ReleaseCiRun> } }>;
      listJobsForWorkflowRun?(
        params: Repo & {
          run_id: number;
          filter: "latest";
          per_page: number;
          page: number;
        },
      ): Promise<{ data: { jobs: ReleaseCiJob[]; total_count?: number } }>;
      getWorkflowRun(
        params: Repo & { readonly run_id: number },
      ): Promise<{ data: { created_at: string } }>;
    };
    repos: {
      compareCommitsWithBasehead(
        params: Repo & {
          readonly basehead: string;
          readonly per_page: number;
          readonly page?: number;
        },
      ): Promise<{
        data: { status: string; total_commits: number; commits: ReadonlyArray<{ sha: string }> };
      }>;
      getCommit: GetCommit;
    };
  };
}

/** The GitHub API calls planForkWebRelease makes. */
export interface ForkWebGitHub {
  rest: {
    repos: {
      getReleaseByTag(params: Repo & { readonly tag: string }): Promise<{
        data: {
          tag_name: string;
          draft: boolean;
          prerelease: boolean;
          published_at: string | null;
          assets: ReadonlyArray<{ name: string; state: string; size: number }>;
        };
      }>;
      getCommit: GetCommit;
    };
  };
}

export interface ForkReleaseOptions {
  readonly github: ForkReleaseGitHub;
  readonly context: ReleaseContext;
  readonly dispatchChannel?: string;
  readonly dispatchVersion?: string | undefined;
  readonly pauseNightly?: boolean;
  readonly publishEnabled?: boolean;
  readonly validateSigning?: boolean;
  readonly signingMode?: string | undefined;
  readonly distribution?: string;
}

export interface ForkWebReleaseOptions {
  readonly github: ForkWebGitHub;
  readonly context: { readonly repo: Repo };
  readonly tag: string;
  readonly expectedSha: string | undefined;
  readonly env: Readonly<Record<string, string | undefined>>;
}
