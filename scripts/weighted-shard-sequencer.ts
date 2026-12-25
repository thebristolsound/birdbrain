// Vitest's sequencer for `--shard`, splitting test files by recorded duration.
//
// The built-in sequencer hashes each path and cuts the sorted list into equal counts, so a
// shard's wall time depends on where the slow files happen to fall. This one gives every shard
// about the same recorded seconds (scripts/ci/shard-plan.mjs). `shard` only runs when
// `--shard` is given, and `sort` is inherited, so an unsharded run is unchanged.
import { relative } from 'node:path'
import { BaseSequencer, type TestSpecification } from 'vitest/node'
import unitWeights from './ci/unit-shard-weights.json'
// @ts-expect-error - tooling script with no type declarations; the tsconfigs exclude scripts/
import { selectShard } from './ci/shard-plan.mjs'

// The median of the recorded files, for a test file added since the recording.
export const UNRECORDED_UNIT_SECONDS = 0.23

export class WeightedShardSequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const { shard } = this.ctx.config
    // Vitest calls this only for a sharded run. Without one there is nothing to split.
    if (!shard) return files
    const keyOf = (spec: TestSpecification): string =>
      relative(this.ctx.config.root, spec.moduleId).split('\\').join('/')
    return selectShard(files, unitWeights, {
      index: shard.index,
      count: shard.count,
      defaultWeight: UNRECORDED_UNIT_SECONDS,
      keyOf,
      // One file can be a specification in both projects, and the two must not tie.
      tieKeyOf: (spec: TestSpecification): string => `${keyOf(spec)}\0${spec.project.name}`
    })
  }
}
