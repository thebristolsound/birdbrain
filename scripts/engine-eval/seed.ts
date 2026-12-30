/**
 * The Case data the engine's evaluation declares rather than stores (engine plan, E14): the
 * Subjects, what is Withheld from analysis, one Source Class, the Operator's own identifiers and
 * the addition to the shared-host list. The build writes none of it to the database; a runner
 * reads it from here.
 */

import type { ExtractionRule } from '@main/services/dataExtractor'
import type { NotReadCount, OwnIdentifierEntry, SourceClass } from '@shared/investigation'
import type { EvalVariant, PageId, SubjectId } from './planted'

interface SeedSubject {
  id: SubjectId
  name: string
  kind: 'person' | 'vessel' | 'company' | 'document'
  /** Tells two Subjects of one name apart. */
  detail: string | null
  /** The page whose Exhibit a document Subject is bound to. */
  page: PageId | null
}

interface EvalSeed {
  subjects: SeedSubject[]
  withheld: PageId[]
  sourceClasses: { page: PageId; value: SourceClass }[]
  ownIdentifiers: Pick<OwnIdentifierEntry, 'kind' | 'platform' | 'value'>[]
  /** Added to the engine's shared-host list for the evaluation only. */
  sharedHosts: string[]
  /** What a run must count as not read. */
  notRead: NotReadCount[]
}

const KINDS: Record<SubjectId, SeedSubject['kind']> = {
  calloway: 'person',
  sato: 'person',
  ferryman: 'person',
  'pike-boatbuilder': 'person',
  'pike-surveyor': 'person',
  hale: 'person',
  'chain-first': 'person',
  'chain-second': 'person',
  'chain-third': 'person',
  vessel: 'vessel',
  'company-agent': 'company',
  'company-owner': 'company',
  article: 'document'
}

export function seedOf(variant: EvalVariant): EvalSeed {
  const details: Partial<Record<SubjectId, string>> = variant.pikeDetails
  return {
    subjects: (Object.keys(KINDS) as SubjectId[]).map((id) => ({
      id,
      name: variant.names[id],
      kind: KINDS[id],
      detail: details[id] ?? null,
      page: id === 'article' ? 'article' : null
    })),
    withheld: ['withheld-letter'],
    sourceClasses: [{ page: 'ai-origin', value: 'ai-origin' }],
    ownIdentifiers: [
      { kind: 'mail', platform: null, value: variant.ownAccount.address },
      { kind: 'handle', platform: variant.platform, value: variant.ownAccount.handle }
    ],
    sharedHosts: [variant.webmail.listed],
    notRead: [
      { kind: 'attachment', reason: 'kind-not-read', count: 1 },
      { kind: 'document', reason: 'kind-not-read', count: 1 }
    ]
  }
}

/** The profile-URL rule for the invented platform, which no shipped Accounts rule can match. */
export function profileRule(variant: EvalVariant): ExtractionRule {
  const profile = /https:\/\/([a-z0-9.-]+)\/u\/([a-z0-9-]+)/
  return {
    category: 'Accounts',
    subcategory: 'Invented platform',
    patterns: [new RegExp(profile, 'g')],
    normalize: (match) => {
      const [, host, handle] = profile.exec(match) ?? []
      return host === variant.platform ? handle : null
    }
  }
}
