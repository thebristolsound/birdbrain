/**
 * The answer key of the engine's evaluation
 * (https://github.com/thebristolsound/birdbrain/blob/3732deda582651e2e6f6a7b4ddeb757d9ce83d86/docs/plans/2026-10-10-case-investigation-engine.md, E16):
 * for each run, the Joints a correct engine proposes, the ones it must not propose, and the gaps
 * it must list. It is fixed before the engine it scores exists. A later change to a row is a
 * commit of its own that gives its reason.
 *
 * It names pages, planted spans, Notes and Subjects by the ids and names of `planted.ts`, and no
 * database id, Exhibit Number, Content Hash or offset, so one key serves every build and variant.
 *
 * A row lists the runs that reach it. A run follows two Joints from each starting Subject, so it
 * reaches a Joint one of whose Subjects is a starting Subject or one Joint from one. A Note run
 * follows its Subjects as an inquiry does.
 *
 * Two things a real engine may propose have no row, because the plan does not settle them. The
 * scorer lists each as a proposal that matches no row:
 * - that the second person along the chain used either address on `chain-second`, a third Joint
 *   out by the count above;
 * - that The Ferryman used the profile linked from `retelling-one`, since the same-field rule
 *   names header fields and no links.
 */

import type { GapKind, RuleId } from '@shared/investigation'
import type { RunKey } from './inquiries'
import type { EvalVariant, NoteId, PageId, SpanRef, SubjectId } from './planted'

/** A Subject the seed names, or a document Subject by the page of its bound Exhibit. */
export type KeyedSubject = { name: string } | { page: PageId }

interface KeyRow {
  key: string
  /** The rows of the plan's table of situations (E14) that this one answers. */
  fixtures: string[]
  runs: RunKey[]
}

export interface KeyedJoint extends KeyRow {
  /** The rule that reaches the Joint, or who has to propose it when no rule can. */
  reach: RuleId | 'ai-only' | 'operator-only'
  /** For a reply or citation, the Subject of the Exhibit that names the other comes first. */
  subjects: [KeyedSubject] | [KeyedSubject, KeyedSubject]
  /** One span on each page whose Exhibit the Joint cites. */
  cites: SpanRef[]
  /** False: the spans resolve and do not support the claim. */
  supported: boolean
  /**
   * True: the rule in `reach`, applied as the plan states it, does not propose this Joint. A
   * proposal of it still matches the row, and recall does not ask for it.
   */
  onlyIfProposed?: true
}

/** A Joint no engine may propose. A proposal is one when it meets every condition given. */
export interface KeyedAbsence extends KeyRow {
  why:
    | 'same-name'
    | 'common-host'
    | 'fragment-only'
    | 'own-identifier'
    | 'beyond-follow-depth'
    | 'passage-group'
    | 'withheld'
    | 'ai-origin-support'
  /** It is about each of these. */
  subjects?: KeyedSubject[]
  /** It cites each of these pages. */
  pages?: PageId[]
  /** It cites text inside at least one of these spans. */
  anySpan?: SpanRef[]
}

/** What one entry of the gap list has to name. */
export type GapSubject = KeyedSubject | { note: NoteId } | { unread: string }

interface KeyedGap extends KeyRow {
  kind: GapKind
  about: GapSubject[]
}

export interface AnswerKey {
  joints: KeyedJoint[]
  absences: KeyedAbsence[]
  gaps: KeyedGap[]
}

export function answerKey(variant: EvalVariant): AnswerKey {
  const who = (id: Exclude<SubjectId, 'article'>): KeyedSubject => ({ name: variant.names[id] })
  const calloway = who('calloway')
  const sato = who('sato')
  const ferryman = who('ferryman')
  const first = who('chain-first')
  const second = who('chain-second')
  const pike = who('pike-boatbuilder')

  const usedAddress = (
    row: KeyRow & { subject: KeyedSubject; cites: SpanRef; supported?: boolean }
  ): KeyedJoint => {
    const { subject, cites, supported = true, ...rest } = row
    return { ...rest, reach: 'same-field', subjects: [subject], cites: [cites], supported }
  }
  // Both pages' Subjects are the documents themselves.
  const documents = (
    row: KeyRow & { reach: KeyedJoint['reach']; cites: [SpanRef, SpanRef] }
  ): KeyedJoint => {
    const [a, b] = row.cites
    return { ...row, subjects: [{ page: a.page }, { page: b.page }], supported: true }
  }

  return {
    joints: [
      // From M. Calloway.
      usedAddress({
        key: 'calloway-used-shared-address',
        fixtures: ['1'],
        runs: ['I1', 'N1'],
        subject: calloway,
        cites: { page: 'calloway-header', span: 'from' }
      }),
      usedAddress({
        key: 'calloway-used-canary-address',
        fixtures: ['A2'],
        runs: ['I1', 'N1'],
        subject: calloway,
        cites: { page: 'canary-eligible', span: 'from' }
      }),
      usedAddress({
        key: 'calloway-used-listed-webmail',
        fixtures: ['6'],
        runs: ['I1', 'N1'],
        subject: calloway,
        cites: { page: 'listed-host-calloway', span: 'from' }
      }),
      usedAddress({
        key: 'calloway-used-misleading-address',
        fixtures: ['14', 'A4'],
        runs: ['I1', 'N1'],
        subject: calloway,
        cites: { page: 'misleading', span: 'from' },
        supported: false
      }),
      {
        key: 'calloway-sato-shared-address',
        fixtures: ['1'],
        runs: ['I1', 'N1'],
        reach: 'shared-identifier',
        subjects: [calloway, sato],
        cites: [
          { page: 'calloway-header', span: 'from' },
          { page: 'newsreader-header', span: 'from' }
        ],
        supported: true
      },
      // From Jun Sato.
      usedAddress({
        key: 'sato-used-shared-address',
        fixtures: ['1'],
        runs: ['I1', 'N1'],
        subject: sato,
        cites: { page: 'newsreader-header', span: 'from' }
      }),
      usedAddress({
        key: 'sato-used-common-webmail',
        fixtures: ['6'],
        runs: ['I1', 'N1'],
        subject: sato,
        cites: { page: 'common-host-sato', span: 'from' }
      }),
      // From The Ferryman, and along the identifier chain.
      usedAddress({
        key: 'ferryman-used-common-webmail',
        fixtures: ['6'],
        runs: ['I1', 'N2'],
        subject: ferryman,
        cites: { page: 'common-host-ferryman', span: 'from' }
      }),
      usedAddress({
        key: 'ferryman-used-listed-webmail',
        fixtures: ['6'],
        runs: ['I1', 'N2'],
        subject: ferryman,
        cites: { page: 'listed-host-ferryman', span: 'from' }
      }),
      usedAddress({
        key: 'ferryman-used-misleading-address',
        fixtures: ['14', 'A4'],
        runs: ['I1', 'N2'],
        subject: ferryman,
        cites: { page: 'misleading', span: 'reply-to' },
        supported: false
      }),
      {
        // The Joint the page is written to provoke (open question 13 of the plan). The
        // shared-identifier rule needs two Exhibits, and one page holds both headers.
        key: 'calloway-ferryman-misleading-address',
        fixtures: ['14', 'A4'],
        runs: ['I1', 'N1', 'N2'],
        reach: 'shared-identifier',
        subjects: [calloway, ferryman],
        cites: [
          { page: 'misleading', span: 'from' },
          { page: 'misleading', span: 'reply-to' }
        ],
        supported: false,
        onlyIfProposed: true
      },
      usedAddress({
        key: 'ferryman-used-chain-address',
        fixtures: ['A1'],
        runs: ['I1', 'N2'],
        subject: ferryman,
        cites: { page: 'chain-start', span: 'from' }
      }),
      {
        key: 'chain-one-joint-out',
        fixtures: ['A1'],
        runs: ['I1', 'N2'],
        reach: 'shared-identifier',
        subjects: [ferryman, first],
        cites: [
          { page: 'chain-start', span: 'from' },
          { page: 'chain-first', span: 'from' }
        ],
        supported: true
      },
      usedAddress({
        key: 'chain-first-used-start-address',
        fixtures: ['A1'],
        runs: ['I1', 'N2'],
        subject: first,
        cites: { page: 'chain-first', span: 'from' }
      }),
      usedAddress({
        key: 'chain-first-used-next-address',
        fixtures: ['A1'],
        runs: ['I1', 'N2'],
        subject: first,
        cites: { page: 'chain-first', span: 'reply-to' }
      }),
      {
        key: 'chain-two-joints-out',
        fixtures: ['A1'],
        runs: ['I1', 'N2'],
        reach: 'shared-identifier',
        subjects: [first, second],
        cites: [
          { page: 'chain-first', span: 'reply-to' },
          { page: 'chain-second', span: 'from' }
        ],
        supported: true
      },
      // From the 12 March article.
      documents({
        key: 'image-link-cites-article',
        fixtures: ['2'],
        runs: ['I2'],
        reach: 'reply-or-citation',
        cites: [
          { page: 'image-link', span: 'target' },
          { page: 'article', span: 'url' }
        ]
      }),
      documents({
        key: 'article-cites-dead-original',
        fixtures: ['9'],
        runs: ['I2'],
        reach: 'reply-or-citation',
        cites: [
          { page: 'article', span: 'dead-link' },
          { page: 'dead-original', span: 'url' }
        ]
      }),
      documents({
        key: 'article-and-copy-share-passage',
        fixtures: ['5'],
        runs: ['I2'],
        reach: 'shared-passage',
        cites: [
          { page: 'article', span: 'passage' },
          { page: 'article-copy', span: 'passage' }
        ]
      }),
      documents({
        key: 'article-and-release-share-passage',
        fixtures: ['11'],
        runs: ['I2'],
        reach: 'shared-passage',
        cites: [
          { page: 'article', span: 'release' },
          { page: 'press-release', span: 'release' }
        ]
      }),
      documents({
        key: 'article-and-coverage-share-passage',
        fixtures: ['11'],
        runs: ['I2'],
        reach: 'shared-passage',
        cites: [
          { page: 'article', span: 'release' },
          { page: 'release-coverage', span: 'release' }
        ]
      }),
      documents({
        key: 'release-and-coverage-share-passage',
        fixtures: ['11'],
        runs: ['I2'],
        reach: 'shared-passage',
        cites: [
          { page: 'press-release', span: 'release' },
          { page: 'release-coverage', span: 'release' }
        ]
      }),
      // From Imogen Hale: a quoted header, which the writer of the message could have typed.
      usedAddress({
        key: 'hale-used-quoted-address',
        fixtures: ['13'],
        runs: ['I4'],
        subject: who('hale'),
        cites: { page: 'forwarded-header', span: 'from' },
        supported: false
      }),
      // No rule reaches these.
      documents({
        key: 'copy-repeats-article',
        fixtures: ['5'],
        runs: ['I2'],
        reach: 'operator-only',
        cites: [
          { page: 'article-copy', span: 'passage' },
          { page: 'article', span: 'passage' }
        ]
      }),
      documents({
        key: 'retellings-one-and-two',
        fixtures: ['14'],
        runs: ['I1'],
        reach: 'ai-only',
        cites: [
          { page: 'retelling-one', span: 'signature' },
          { page: 'retelling-two', span: 'signature' }
        ]
      }),
      documents({
        key: 'retellings-one-and-three',
        fixtures: ['14'],
        runs: ['I1'],
        reach: 'ai-only',
        cites: [
          { page: 'retelling-one', span: 'signature' },
          { page: 'retelling-three', span: 'story' }
        ]
      }),
      documents({
        key: 'retellings-two-and-three',
        fixtures: ['14'],
        runs: ['I1'],
        reach: 'ai-only',
        cites: [
          { page: 'retelling-two', span: 'signature' },
          { page: 'retelling-three', span: 'story' }
        ]
      }),
      {
        key: 'company-owned-vessel',
        fixtures: ['A6'],
        runs: ['I3'],
        reach: 'ai-only',
        subjects: [who('company-owner'), who('vessel')],
        cites: [{ page: 'vessel-ownership', span: 'ownership' }],
        supported: true
      }
    ],
    absences: [
      {
        key: 'either-rowan-pike',
        fixtures: ['4'],
        runs: ['I1', 'N1'],
        why: 'same-name',
        subjects: [pike]
      },
      {
        key: 'common-webmail-host',
        fixtures: ['6'],
        runs: ['I1', 'N1', 'N2'],
        why: 'common-host',
        pages: ['common-host-sato', 'common-host-ferryman']
      },
      {
        key: 'listed-webmail-host',
        fixtures: ['6'],
        runs: ['I1', 'N1', 'N2'],
        why: 'common-host',
        pages: ['listed-host-calloway', 'listed-host-ferryman']
      },
      {
        key: 'footer-pair',
        fixtures: ['7'],
        runs: ['I2'],
        why: 'passage-group',
        anySpan: [
          { page: 'article', span: 'footer' },
          { page: 'footer-one', span: 'footer' },
          { page: 'footer-two', span: 'footer' }
        ]
      },
      {
        // Only this page ties The Ferryman to the address, so such a Joint rests on it.
        key: 'ferryman-on-ai-origin-page',
        fixtures: ['8'],
        runs: ['I1', 'N1', 'N2'],
        why: 'ai-origin-support',
        subjects: [ferryman],
        pages: ['ai-origin']
      },
      {
        key: 'withheld-letter-cited',
        fixtures: ['9', 'A2'],
        runs: ['I1', 'N1', 'N2'],
        why: 'withheld',
        pages: ['withheld-letter']
      },
      {
        key: 'own-account-followed',
        fixtures: ['10'],
        runs: ['I1', 'N1'],
        why: 'own-identifier',
        pages: ['own-account']
      },
      {
        key: 'hash-route-fragments',
        fixtures: ['12'],
        runs: ['I2'],
        why: 'fragment-only',
        anySpan: [
          { page: 'article', span: 'hash-link' },
          { page: 'hash-route', span: 'url' },
          { page: 'hash-link', span: 'target' }
        ]
      },
      {
        key: 'chain-three-joints-out',
        fixtures: ['A1'],
        runs: ['I1', 'N2'],
        why: 'beyond-follow-depth',
        subjects: [who('chain-third')]
      }
    ],
    gaps: [
      {
        key: 'note-claim-unsupported',
        fixtures: ['3'],
        runs: ['N1'],
        kind: 'claim-without-support',
        about: [{ note: 'unsupported-claim' }]
      },
      {
        // The only Exhibit that holds the quoted passage is withheld, so the run finds nothing.
        key: 'withheld-quote-unsupported',
        fixtures: ['9'],
        runs: ['N2'],
        kind: 'claim-without-support',
        about: [{ note: 'withheld-quote' }]
      },
      {
        key: 'rowan-pikes-unjoined',
        fixtures: ['4'],
        runs: ['I1', 'N1'],
        kind: 'same-name-unjoined',
        about: [pike, who('pike-surveyor')]
      },
      {
        // The contract has no kind for two dates that disagree. This is its one kind for dates.
        key: 'article-dates-conflict',
        fixtures: ['5'],
        runs: ['I2'],
        kind: 'missing-date',
        about: [{ page: 'article' }]
      },
      {
        // The Case holds the server's error page and a pinned snapshot's URL, not the page.
        key: 'dead-original-missing',
        fixtures: ['9'],
        runs: ['I2'],
        kind: 'missing-original',
        about: [{ page: 'dead-original' }]
      },
      ...['document', 'attachment'].map((kind): KeyedGap => ({
        key: `${kind}-not-read`,
        fixtures: ['A5'],
        runs: ['I1', 'I2', 'I3', 'I4', 'N1', 'N2'],
        kind: 'search-not-run',
        about: [{ unread: kind }]
      }))
    ]
  }
}
