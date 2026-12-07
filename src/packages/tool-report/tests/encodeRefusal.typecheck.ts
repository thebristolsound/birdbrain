import { encodeRecords } from '../index'
import type { ToolReport, ToolReportRefusal, ToolReportSuccess } from '../index'

// Never run. `pnpm typecheck` compiles this file through tsconfig.test.node.json, and each
// `@ts-expect-error` below fails that compile if the call it sits on starts to typecheck.
export function encodeTakesSuccessAlone(
  success: ToolReportSuccess,
  report: ToolReport,
  refusal: ToolReportRefusal
): void {
  encodeRecords(success)
  if (report.ok) encodeRecords(report)
  // @ts-expect-error -- a refusal is not a successful reading
  encodeRecords(refusal)
  // @ts-expect-error -- a refused result is not a successful reading
  encodeRecords({ ok: false, refusal })
  // @ts-expect-error -- a result that may be a refusal is not a successful reading
  encodeRecords(report)
}
