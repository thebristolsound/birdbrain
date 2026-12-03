import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

export const summarizeUsage = (ledger) => {
  if (
    ledger?.schemaVersion !== 1 ||
    ledger.currency !== 'USD' ||
    !Array.isArray(ledger.tasks) ||
    !ledger.tasks.length
  ) {
    throw new Error('expected a nonempty version 1 task ledger in USD')
  }
  const seen = new Set()
  for (const task of ledger.tasks) {
    if (
      !task ||
      typeof task.id !== 'string' ||
      !task.id.trim() ||
      seen.has(task.id) ||
      typeof task.source !== 'string' ||
      !task.source.trim() ||
      (task.mergedAt !== null && !Number.isFinite(Date.parse(task.mergedAt)))
    ) {
      throw new Error('task identity, source or merge date is missing or duplicated')
    }
    seen.add(task.id)
    if (
      task.cost !== null &&
      task.cost !== undefined &&
      (!['reported', 'estimated'].includes(task.cost.kind) ||
        typeof task.cost.usd !== 'number' ||
        !Number.isFinite(task.cost.usd) ||
        task.cost.usd < 0)
    ) {
      throw new Error('task costs need a nonnegative amount and reported or estimated provenance')
    }
  }
  const merged = ledger.tasks.filter((task) => task.mergedAt !== null)
  const reported = merged.filter((task) => task.cost?.kind === 'reported')
  const estimated = merged.filter((task) => task.cost?.kind === 'estimated')
  const total = (rows) => rows.reduce((sum, task) => sum + task.cost.usd, 0)
  return {
    currency: 'USD',
    tasks: ledger.tasks.length,
    mergedTasks: merged.length,
    reportedTasks: reported.length,
    reportedCostUsd: reported.length ? total(reported) : null,
    estimatedTasks: estimated.length,
    estimatedCostUsd: estimated.length ? total(estimated) : null,
    unknownCostTasks: merged.length - reported.length - estimated.length,
    reportedCostPerMergedTaskUsd:
      merged.length && reported.length === merged.length ? total(reported) / merged.length : null,
    sources: merged.map(({ id, source }) => ({ id, source })),
    limitation:
      'reported amounts are source records, not independently verified charges; estimates stay separate'
  }
}

export const main = (
  argv,
  { read = (path) => readFileSync(path, 'utf8'), stdout = console.log } = {}
) => {
  if (argv.length !== 1)
    throw new Error('usage: node scripts/pipeline-usage.mjs <local-ledger.json>')
  const text = read(argv[0])
  if (text.length > 10 * 1024 * 1024) throw new Error('local usage ledger exceeds 10 MiB')
  stdout(JSON.stringify(summarizeUsage(JSON.parse(text)), null, 2))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 2
  }
}
