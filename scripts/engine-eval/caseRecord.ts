/** Where a built evaluation Case and its record stand, and what the record holds. */

import { join } from 'path'
import { fileURLToPath } from 'url'
import type { RunRequest } from '@shared/investigation'
import type { RunKey } from './inquiries'
import type { EvalVariant, FileId, NoteId, PageId } from './planted'
import type { LocatedSpan } from './spans'
import { VARIANT_A } from './variantA'
import { VARIANT_B } from './variantB'

export const VARIANTS = { a: VARIANT_A, b: VARIANT_B } satisfies Record<string, EvalVariant>
export type VariantId = keyof typeof VARIANTS

export const OUT_DIR = fileURLToPath(new URL('../../out/engine-eval', import.meta.url))
export const PROFILE_DIR = join(OUT_DIR, 'profile')
export const CASE_FILE = join(OUT_DIR, 'case.json')
export const OPERATOR_NAME = 'Engine evaluation'

export interface PageRecord {
  exhibitId: string
  exhibitNumber: number
  contentHash: string
  textHash: string
  url: string
  spans: Record<string, LocatedSpan>
}

/** What a built Case holds, by the ids the answer key names. */
export interface CaseRecord {
  variant: VariantId
  caseId: string
  captures: number
  fillers: number
  /** How long the whole build took, field builds included. */
  buildSeconds: number
  /** Captures by the outcome of their field build. */
  fieldBuilds: Record<string, number>
  /** How many Captures' text holds the footer, and how many an address on each webmail host. */
  holders: { footer: number; commonWebmail: number; listedWebmail: number }
  pages: Record<PageId, PageRecord>
  files: Record<FileId, { exhibitId: string; exhibitNumber: number; contentHash: string }>
  pooledFileId: string
  waybackRefId: string
  notes: Record<NoteId, string>
  runs: Record<RunKey, RunRequest>
}
