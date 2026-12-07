type Environment = Readonly<Record<string, string | undefined>>;
type MatrixTarget = Readonly<Record<string, string | boolean>>;

export type ForkReleasePlan =
  | { readonly shouldBuild: false; readonly channel: string; readonly reason: string }
  | {
      readonly shouldBuild: true;
      readonly distribution: string;
      readonly channel: string;
      readonly ref: string;
      readonly version: string;
      readonly tag: string;
      readonly name: string;
      readonly draft: boolean;
      readonly publish: boolean;
      readonly requireSigning: boolean;
      readonly isPrerelease: boolean;
      readonly makeLatest: boolean;
      readonly hasUpdateFeed: boolean;
      readonly manifestPlatforms: "all" | "mac" | "win";
      readonly desktopTargets: ReadonlyArray<MatrixTarget>;
      readonly cliTargets: ReadonlyArray<MatrixTarget>;
    };

export function planForkRelease(options: {
  readonly github: unknown;
  readonly context: unknown;
  readonly dispatchChannel?: string;
  readonly dispatchVersion?: string | undefined;
  readonly pauseNightly?: boolean;
  readonly publishEnabled?: boolean;
  readonly validateSigning?: boolean;
  readonly signingMode?: string | undefined;
  readonly distribution?: string;
  readonly now?: number;
}): Promise<ForkReleasePlan>;

export function assertForkReleaseSigningConfiguration(
  env: Environment,
  options?: { readonly distribution?: string },
): void;

export interface ReleaseQualityDecision {
  readonly runQuality: boolean;
  readonly reason: string;
  readonly verifiedRunId: number | null;
}

export interface MainCiEquivalenceEvaluation {
  readonly equivalent: boolean;
  readonly reason: string;
}

export const MAIN_CI_EQUIVALENCE_CONTRACT: {
  readonly workflowId: string;
  readonly event: string;
  readonly requiredJobs: ReadonlyArray<string>;
  readonly allowedSkippedJobs: ReadonlyArray<string>;
};

export function evaluateMainCiRunEquivalence(
  jobs: ReadonlyArray<{
    readonly name?: string;
    readonly status?: string;
    readonly conclusion?: string;
  }>,
  totalCount?: number,
): MainCiEquivalenceEvaluation;

export function resolveReleaseQualityDecision(options: {
  readonly github: unknown;
  readonly context: unknown;
  readonly channel: string;
  readonly sha: string;
  readonly forceQuality?: boolean;
}): Promise<ReleaseQualityDecision>;
