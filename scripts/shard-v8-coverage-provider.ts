// The v8 coverage provider, changed so that coverage merged from shards equals coverage
// from one run. vitest.config.ts loads it as the custom provider module.
//
// At the end of a run the stock provider adds a zero-hit entry for every included file no
// test loaded. It transforms those files with the first project that accepts them, which is
// `node`, without the React Compiler. A renderer file that a `jsdom` test did load was
// transformed with the compiler, which yields different functions and statements for the
// same source. In one run a file is either loaded or not, so the two never meet. Across
// shards they do: the shard that did not load a file reports the `node` version of it, the
// shard that did reports the `jsdom` version, and the merge adds the two up. The file then
// counts functions and statements twice, and the summary, the thresholds and diff coverage
// all read the inflated totals.
//
// Two changes close it. A shard reports no unloaded files at all, and the merge adds them
// once, against the files every shard loaded between them. Each such entry is also marked
// `all`, which istanbul's merge reads as a placeholder that real coverage of the same file
// replaces. The stock v8 provider never sets it; the istanbul provider does.
import { existsSync } from 'node:fs'
import v8CoverageModule from '@vitest/coverage-v8'
import type { V8CoverageProvider } from '@vitest/coverage-v8/dist/provider.js'
import type { CoverageProvider } from 'vitest/node'

type CoverageMap = ReturnType<V8CoverageProvider['createCoverageMap']>

// The members the subclass below uses. The declaration file marks
// getCoverageMapForUncoveredFiles private, which hides it from a subclass. The built class
// defines it as an ordinary prototype method that generateCoverage calls on `this`, so an
// override is reached, and this type states that.
type InheritedMembers = 'ctx' | 'options' | 'createCoverageMap' | 'isIncluded' | 'generateReports'
interface OpenV8CoverageProvider extends Pick<V8CoverageProvider, InheritedMembers> {
  getCoverageMapForUncoveredFiles(testedFiles: string[]): Promise<CoverageMap>
  mergeReports(coverageMaps: unknown[]): Promise<void>
}

const markAsPlaceholders = (coverageMap: CoverageMap): CoverageMap => {
  for (const file of coverageMap.files()) coverageMap.fileCoverageFor(file).data.all = true
  return coverageMap
}

const createProvider = async (): Promise<CoverageProvider> => {
  // Imported here, not at the top: every test worker loads this module for its coverage
  // hooks, and the provider class pulls in vitest/node, which costs each worker about 200 ms.
  const { V8CoverageProvider: StockProvider } = await import('@vitest/coverage-v8/dist/provider.js')
  const OpenProvider = StockProvider as unknown as new () => OpenV8CoverageProvider

  class ShardSafeV8CoverageProvider extends OpenProvider {
    override async getCoverageMapForUncoveredFiles(testedFiles: string[]): Promise<CoverageMap> {
      // A shard knows only the files its own tests loaded. The merge adds the rest.
      if (this.ctx.config.shard) return this.createCoverageMap()
      return markAsPlaceholders(await super.getCoverageMapForUncoveredFiles(testedFiles))
    }

    override async mergeReports(coverageMaps: unknown[]): Promise<void> {
      const coverageMap = this.createCoverageMap()
      for (const coverage of coverageMaps) coverageMap.merge(coverage as CoverageMap)
      if (this.options.include != null) {
        coverageMap.merge(
          markAsPlaceholders(await super.getCoverageMapForUncoveredFiles(coverageMap.files()))
        )
      }
      // The filter generateCoverage applies to one run's coverage.
      coverageMap.filter((filename) => {
        const exists = existsSync(filename)
        if (this.options.excludeAfterRemap) return exists && this.isIncluded(filename)
        return exists
      })
      await this.generateReports(coverageMap, true)
    }
  }

  return new ShardSafeV8CoverageProvider() as unknown as CoverageProvider
}

// The worker hooks are the stock module's own, bound to it and not copied. They keep the
// inspector session on `this`, and a worker evaluates this file once to start coverage and
// again to take it, so a copy would start a session on one object and look for it on another.
export default {
  startCoverage: v8CoverageModule.startCoverage?.bind(v8CoverageModule),
  takeCoverage: v8CoverageModule.takeCoverage?.bind(v8CoverageModule),
  stopCoverage: v8CoverageModule.stopCoverage?.bind(v8CoverageModule),
  getProvider: createProvider
}
