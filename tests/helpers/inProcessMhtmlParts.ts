import { EventEmitter } from 'events'
import {
  createMhtmlPartsProcess,
  type MhtmlPartsChild,
  type MhtmlPartsProcess,
  type MhtmlPartsProcessDeps
} from '@main/services/mhtmlPartsClient'
import { handleMhtmlPartsMessage } from '@main/services/mhtmlPartsHandler'
import type { MhtmlPartsRequest } from '@main/services/mhtmlParts'

// Stand-ins for the process that lists an archive's parts (#2183), as inProcessExtraction.ts has
// for extraction: the unit runner has no `utilityProcess`, so the real client drives a child that
// answers by calling the process's message handler here.

export type FakePartsBehaviour = 'answer' | 'exit' | 'hang'

export class FakePartsChild extends EventEmitter implements MhtmlPartsChild {
  readonly received: MhtmlPartsRequest[] = []
  kills = 0

  constructor(private readonly behaviour: FakePartsBehaviour = 'answer') {
    super()
  }

  postMessage(message: MhtmlPartsRequest): void {
    this.received.push(message)
    if (this.behaviour === 'exit') setTimeout(() => this.emit('exit', 1), 0)
    if (this.behaviour !== 'answer') return
    void handleMhtmlPartsMessage(message).then((reply) => this.emit('message', reply))
  }

  kill(): boolean {
    this.kills += 1
    setTimeout(() => this.emit('exit', 0), 0)
    return true
  }
}

// Forks one fake per call, taking each one's behaviour from `behaviours` in order and answering
// with the handler once the list runs out.
export function fakePartsFork(behaviours: FakePartsBehaviour[] = []): {
  fork: NonNullable<MhtmlPartsProcessDeps['fork']>
  children: FakePartsChild[]
} {
  const children: FakePartsChild[] = []
  const fork = (): FakePartsChild => {
    const child = new FakePartsChild(behaviours[children.length])
    children.push(child)
    return child
  }
  return { fork, children }
}

export function inProcessMhtmlParts(): MhtmlPartsProcess {
  return createMhtmlPartsProcess({ entryPath: 'mhtmlParts.js', fork: fakePartsFork().fork })
}
