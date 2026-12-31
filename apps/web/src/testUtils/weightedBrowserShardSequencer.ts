// oxlint-disable-next-line effecttsgo/node-builtin-import -- Vitest shard sequencer runs in Node outside any Effect runtime.
import * as NodePath from "node:path";
import { BaseSequencer, type TestSpecification } from "vite-plus/test/node";
import browserShardWeights from "./browserShardWeights.json" with { type: "json" };

// Estimated duration (seconds) for newly added browser test files not yet recorded.
const UNRECORDED_FILE_SECONDS = 1.5;

const recordedSeconds: Readonly<Record<string, number>> = browserShardWeights;

/**
 * Balances Vitest `--shard=i/n` buckets for Chromium browser tests using recorded CI durations.
 * Keeps large browser suites evenly distributed and runs heavier files earlier within each shard.
 */
export class WeightedBrowserShardSequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]) {
    const { index, count } = this.ctx.config.shard ?? { index: 1, count: 1 };
    const weighted = files
      .map((spec) => {
        const key = NodePath.relative(this.ctx.config.root, spec.moduleId).replaceAll("\\", "/");
        return {
          spec,
          key,
          seconds: recordedSeconds[key] ?? UNRECORDED_FILE_SECONDS,
        };
      })
      .toSorted((a, b) => b.seconds - a.seconds || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

    const loads = Array.from({ length: count }, () => 0);
    const picked: TestSpecification[] = [];
    for (const file of weighted) {
      const least = Math.min(...loads);
      const lightest = loads.indexOf(least);
      loads[lightest] = least + file.seconds;
      if (lightest === index - 1) {
        picked.push(file.spec);
      }
    }
    return picked;
  }
}
