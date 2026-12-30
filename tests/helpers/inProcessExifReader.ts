import { EventEmitter } from 'events'
import { handleExifMessage, type ExifFileRequest } from '@main/services/exifReader/handler'
import type { ExifReaderChild, ExifReaderDeps } from '@main/services/exifReader/processClient'

// Stand-ins for the process that reads an image (#47), as inProcessExtraction.ts has for
// extraction: the unit runner has no `utilityProcess`, so the real client drives a child that
// answers by calling the process's message handler here.

export type FakeExifBehaviour = 'answer' | 'exit' | 'hang'

export class FakeExifChild extends EventEmitter implements ExifReaderChild {
  readonly received: ExifFileRequest[] = []
  kills = 0

  constructor(private readonly behaviour: FakeExifBehaviour = 'answer') {
    super()
  }

  postMessage(message: ExifFileRequest): void {
    this.received.push(message)
    if (this.behaviour === 'exit') setTimeout(() => this.emit('exit', 1), 0)
    if (this.behaviour !== 'answer') return
    void handleExifMessage(message).then((reply) => this.emit('message', reply))
  }

  kill(): boolean {
    this.kills += 1
    setTimeout(() => this.emit('exit', 0), 0)
    return true
  }
}

// Forks one fake per call, taking each one's behaviour from `behaviours` in order and answering
// with the handler once the list runs out.
export function fakeExifFork(behaviours: FakeExifBehaviour[] = []): {
  fork: NonNullable<ExifReaderDeps['fork']>
  children: FakeExifChild[]
} {
  const children: FakeExifChild[] = []
  const fork = (): FakeExifChild => {
    const child = new FakeExifChild(behaviours[children.length])
    children.push(child)
    return child
  }
  return { fork, children }
}
