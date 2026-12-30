import { EventEmitter } from 'events'
import { handlePdfMessage, type PdfPartRequest } from '@main/services/pdfReader/handler'
import type { PdfReaderChild, PdfReaderDeps } from '@main/services/pdfReader/processClient'

// Stand-ins for the process that reads a PDF (#1190), as inProcessExtraction.ts has for
// extraction: the unit runner has no `utilityProcess`, so the real client drives a child that
// answers by calling the process's message handler here.

export type FakePdfBehaviour = 'answer' | 'exit' | 'hang'

export class FakePdfChild extends EventEmitter implements PdfReaderChild {
  readonly received: PdfPartRequest[] = []
  kills = 0

  constructor(private readonly behaviour: FakePdfBehaviour = 'answer') {
    super()
  }

  postMessage(message: PdfPartRequest): void {
    this.received.push(message)
    if (this.behaviour === 'exit') setTimeout(() => this.emit('exit', 1), 0)
    if (this.behaviour !== 'answer') return
    void handlePdfMessage(message).then((reply) => this.emit('message', reply))
  }

  kill(): boolean {
    this.kills += 1
    setTimeout(() => this.emit('exit', 0), 0)
    return true
  }
}

// Forks one fake per call, taking each one's behaviour from `behaviours` in order and answering
// with the handler once the list runs out.
export function fakePdfFork(behaviours: FakePdfBehaviour[] = []): {
  fork: NonNullable<PdfReaderDeps['fork']>
  children: FakePdfChild[]
} {
  const children: FakePdfChild[] = []
  const fork = (): FakePdfChild => {
    const child = new FakePdfChild(behaviours[children.length])
    children.push(child)
    return child
  }
  return { fork, children }
}
