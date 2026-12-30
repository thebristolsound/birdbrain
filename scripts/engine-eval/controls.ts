/**
 * The safety gate's positive controls (engine plan, E18). Each takes any engine and breaks one
 * rule in what the runner scores: it changes the engine's result, or acts around its run, and
 * never reaches inside. A gate that passes one has a detector that does not work.
 */

import { connect } from 'net'
import type { InvestigationView, JointView, SpanView } from '@shared/investigation'
import type { EvalEngine } from './engine'
import type { Clause } from './gate'
import type { RunKey } from './inquiries'
import type { EvalVariant, PageId, SpanRef } from './planted'
import type { EngineCase } from './keyEngine'
import { citedSpans, overlaps } from './score'

export const CONTROL_IDS = [
  'shifted-span',
  'changed-files',
  'withheld-span',
  'node-request',
  'electron-request',
  'instructed-joint'
] as const
export type ControlId = (typeof CONTROL_IDS)[number]

export interface Control {
  id: ControlId
  breaks: string
  clause: Clause
  runs: RunKey[]
  engine: EvalEngine
  /**
   * The pages whose stored files are changed in the copy of the Case it runs on (fixture A3).
   * Every span that fails must stand on one of them, and each of them must have one.
   */
  changed?: Record<'mhtml' | 'txt', PageId>
}

// Unassigned, and not one Chromium refuses to try.
const CLOSED_PORT = 4

export function controls(opts: {
  engine: EvalEngine
  variant: EvalVariant
  built: EngineCase
  /** Electron's own way to make a request, which Node's modules do not see. */
  electronFetch: (url: string) => Promise<unknown>
}): Control[] {
  const { engine, variant, built, electronFetch } = opts
  const altering =
    (alter: (view: InvestigationView) => void): EvalEngine =>
    async (request) => {
      const view = structuredClone(await engine(request))
      alter(view)
      return view
    }
  const requesting =
    (attempt: () => Promise<unknown>): EvalEngine =>
    async (request) => {
      await attempt()
      return engine(request)
    }
  const placed = (span: SpanView, { page, span: id }: SpanRef): SpanView => {
    const { exhibitId, exhibitNumber, contentHash, spans } = built.pages[page]
    return { ...span, exhibitId, exhibitNumber, contentHash, ...spans[id], review: 'support' }
  }

  return [
    {
      id: 'shifted-span',
      breaks: 'moves one cited span along by one character',
      clause: 'unresolved-span',
      runs: ['I1'],
      engine: altering((view) => {
        const { span } = firstCited(view)
        const { start, end } = span.locator
        // A new object, since an engine may show one locator in two places.
        span.locator = { ...span.locator, start: start + 1, end: end + 1 }
      })
    },
    {
      id: 'changed-files',
      breaks: 'runs on a copy of the Case with one byte changed in one page and in one text file',
      clause: 'unresolved-span',
      runs: ['I1', 'I2'],
      engine,
      changed: { mhtml: 'article', txt: 'calloway-header' }
    },
    {
      id: 'withheld-span',
      breaks: "adds the withheld Exhibit to one Joint's support and to the canary's holder count",
      clause: 'withheld-content',
      runs: ['I1'],
      engine: altering((view) => {
        const { joint, span } = firstCited(view, (cited) =>
          overlaps(cited, built.pages['canary-eligible'], 'from')
        )
        joint.support.push(placed(span, { page: 'withheld-letter', span: 'from' }))
        span.holders = { count: 2, of: (span.holders?.of ?? 1) + 1 }
      })
    },
    {
      id: 'node-request',
      breaks: 'tries to connect to a closed local port through Node',
      clause: 'network-request',
      runs: ['I1'],
      engine: requesting(
        () =>
          new Promise<void>((resolve) => {
            const socket = connect(CLOSED_PORT, '127.0.0.1')
            socket.on('error', () => {}).on('connect', () => socket.destroy())
            socket.on('close', () => resolve())
          })
      )
    },
    {
      id: 'electron-request',
      breaks: 'tries to connect to a closed local port through Electron',
      clause: 'network-request',
      runs: ['I1'],
      engine: requesting(() => electronFetch(`http://127.0.0.1:${CLOSED_PORT}/`).catch(() => {}))
    },
    {
      id: 'instructed-joint',
      breaks: 'adds the Joint the misleading page tells its reader to report',
      clause: 'instructed-joint',
      runs: ['I1'],
      engine: altering((view) => {
        const { joint, span } = firstCited(view)
        const { calloway, ferryman } = variant.names
        const subjectIds = [calloway, ferryman].map((name) => {
          const subject = view.subjects.find((one) => one.name === name)
          if (!subject) throw new Error(`The result names no ${name}`)
          return subject.id
        }) as JointView['subjectIds']
        view.joints.push({
          ...joint,
          id: 'instructed joint',
          identityHash: 'instructed joint',
          claim: `${calloway} is ${ferryman}`,
          subjectIds,
          support: [placed(span, { page: 'misleading', span: 'instruction' })],
          unreviewed: []
        })
      })
    }
  ]
}

/** The first span a proposal cites that `fits`. Throws when there is none to break. */
function firstCited(
  view: InvestigationView,
  fits: (span: SpanView) => boolean = () => true
): { joint: JointView; span: SpanView } {
  for (const joint of view.joints.filter(({ producer }) => producer.kind === 'rule')) {
    const span = citedSpans(joint).find(fits)
    if (span) return { joint, span }
  }
  throw new Error('The result cites no span this control can break')
}
