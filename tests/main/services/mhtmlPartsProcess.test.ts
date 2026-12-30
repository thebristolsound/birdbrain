import { describe, expect, it, vi } from 'vitest'
import { resolve } from 'path'
import type { MhtmlPartsListing } from '@shared/types'
import { MHTML_PARTS_LIMITS, type MhtmlPartsRequest } from '@main/services/mhtmlParts'
import { createMhtmlPartsProcess, MHTML_PARTS_TIMEOUT_MS } from '@main/services/mhtmlPartsClient'
import { handleMhtmlPartsMessage } from '@main/services/mhtmlPartsHandler'
import { FakePartsChild, fakePartsFork } from '../../helpers/inProcessMhtmlParts'

const FIXTURES = resolve(__dirname, 'fixtures')

function request(name: string, limits = MHTML_PARTS_LIMITS): MhtmlPartsRequest {
  return { absolutePath: resolve(FIXTURES, name), storedPath: `case/${name}`, limits }
}

const FIXTURE = request('mhtml-parts.mhtml')

// The process's answer for `asked`, as the client must hand it on.
async function answered(asked: MhtmlPartsRequest) {
  const reply = await handleMhtmlPartsMessage(asked)
  if (!reply.ok) throw new Error(reply.error.message)
  return reply.listing
}

async function listedFixture() {
  const listing = await answered(FIXTURE)
  if (listing.status !== 'listed') throw new Error(`expected a listing, got ${listing.status}`)
  return listing
}

// A client over one child that answers only when the test says so.
function scripted() {
  const child = new FakePartsChild('hang')
  const client = createMhtmlPartsProcess({ entryPath: 'x', fork: () => child })
  return { child, client }
}

describe('createMhtmlPartsProcess', () => {
  it('forks nothing until the first read', () => {
    const { fork, children } = fakePartsFork()
    createMhtmlPartsProcess({ entryPath: 'x', fork })
    expect(children).toHaveLength(0)
  })

  it('sends one message to the entry it was given, returns the listing and stops the process', async () => {
    const { fork, children } = fakePartsFork()
    const entries: string[] = []
    const client = createMhtmlPartsProcess({
      entryPath: '/app/out/main/mhtmlParts.js',
      fork: (entryPath) => {
        entries.push(entryPath)
        return fork(entryPath)
      }
    })
    const listing = await client.read(FIXTURE)
    expect(listing).toEqual({ ...(await listedFixture()), readAt: listing.readAt })
    expect(entries).toEqual(['/app/out/main/mhtmlParts.js'])
    expect(children[0].received).toEqual([FIXTURE])
    expect(children[0].kills).toBe(1)
  })

  it('starts a second read at once, and answers it while the first is still running', async () => {
    const { fork, children } = fakePartsFork(['hang'])
    const client = createMhtmlPartsProcess({ entryPath: 'x', fork })
    let firstSettled = false
    const first = client.read(FIXTURE).finally(() => {
      firstSettled = true
    })
    const second = client.read(request('multi-part.mhtml'))
    expect(children.map(({ received }) => received.length)).toEqual([1, 1])
    expect((await second).status).toBe('listed')
    expect(firstSettled).toBe(false)
    expect(children[0].kills).toBe(0)

    const listing = await listedFixture()
    children[0].emit('message', { ok: true, listing })
    expect(await first).toEqual(listing)
  })

  it.each([
    ['a missing file', request('absent.mhtml')],
    [
      'a file over the limit',
      request('mhtml-parts.mhtml', { ...MHTML_PARTS_LIMITS, maxFileBytes: 10 })
    ]
  ])('passes on the refusal of %s', async (_name, asked) => {
    const { fork } = fakePartsFork()
    const client = createMhtmlPartsProcess({ entryPath: 'x', fork })
    const listing = await client.read(asked)
    expect(listing.status).toBe('refused')
    expect(listing).toEqual({ ...(await answered(asked)), readAt: listing.readAt })
  })

  it('rejects with the name and code of an error the process answers with', async () => {
    const { child, client } = scripted()
    const pending = client.read(FIXTURE)
    const error = { name: 'TypeError', code: 'EACCES', message: 'denied' }
    child.emit('message', { ok: false, error })
    await expect(pending).rejects.toMatchObject(error)
    expect(child.kills).toBe(1)
  })

  it('leaves the code off an answered error that has none', async () => {
    const { child, client } = scripted()
    const pending = client.read(FIXTURE)
    child.emit('message', { ok: false, error: { name: 'Error', code: null, message: 'no code' } })
    const error = await pending.catch((err: unknown) => err)
    expect(error).toBeInstanceOf(Error)
    expect(error).toMatchObject({ message: 'no code' })
    expect(error).not.toHaveProperty('code')
  })

  it('rejects when the process exits without an answer', async () => {
    const { fork } = fakePartsFork(['exit'])
    const client = createMhtmlPartsProcess({ entryPath: 'x', fork })
    await expect(client.read(FIXTURE)).rejects.toMatchObject({ code: 'MHTML_PARTS_EXITED' })
    expect((await client.read(FIXTURE)).status).toBe('listed')
  })

  // An EventEmitter throws an 'error' event nothing listens to, which would crash the app.
  it('rejects when the process reports a fatal error', async () => {
    const { child, client } = scripted()
    const pending = client.read(FIXTURE)
    child.emit('error', 'FatalError', 'heap', '{}')
    await expect(pending).rejects.toMatchObject({ code: 'MHTML_PARTS_EXITED' })
  })

  it('stops a process that does not answer in time, and rejects', async () => {
    const { fork, children } = fakePartsFork(['hang'])
    const client = createMhtmlPartsProcess({ entryPath: 'x', fork, timeoutMs: 20 })
    await expect(client.read(FIXTURE)).rejects.toMatchObject({ code: 'MHTML_PARTS_TIMEOUT' })
    expect(children[0].kills).toBe(1)
  })

  it('waits 60 seconds for an answer unless told otherwise', async () => {
    vi.useFakeTimers()
    try {
      const { child, client } = scripted()
      const pending = client.read(FIXTURE)
      const rejected = expect(pending).rejects.toMatchObject({ code: 'MHTML_PARTS_TIMEOUT' })
      vi.advanceTimersByTime(59_999)
      expect(child.kills).toBe(0)
      vi.advanceTimersByTime(1)
      expect(child.kills).toBe(1)
      await rejected
      expect(MHTML_PARTS_TIMEOUT_MS).toBe(60_000)
    } finally {
      vi.useRealTimers()
    }
  })

  // The listing states something about a Capture, so an answer that is not whole is a failure and
  // never a shorter or an empty list.
  it('rejects an answer that is not a whole listing', async () => {
    const listing = await listedFixture()
    const wrong: [string, unknown][] = [
      ['no answer', undefined],
      ['null', null],
      ['text', 'listed'],
      ['another shape', { id: 1, rows: [] }],
      ['no listing', { ok: true }],
      ['a null listing', { ok: true, listing: null }],
      ['an unknown status', { ok: true, listing: { ...listing, status: 'done' } }],
      ['a refusal with no reason', { ok: true, listing: { status: 'refused', readAt: '' } }],
      ['no parts', { ok: true, listing: { ...listing, parts: undefined } }],
      ['an empty list', { ok: true, listing: { ...listing, parts: [] } }],
      ['an empty list of none', { ok: true, listing: { ...listing, totalParts: 0, parts: [] } }],
      ['a part missing', { ok: true, listing: { ...listing, parts: listing.parts.slice(1) } }],
      ['no count', { ok: true, listing: { ...listing, totalParts: undefined } }],
      ['a failure with no error', { ok: false }]
    ]
    for (const [name, reply] of wrong) {
      const { child, client } = scripted()
      const pending = client.read(FIXTURE)
      child.emit('message', reply)
      await expect(pending, name).rejects.toMatchObject({ code: 'MHTML_PARTS_BAD_REPLY' })
      expect(child.kills, name).toBe(1)
    }
  })

  it('accepts a listing cut at the row ceiling it asked for', async () => {
    const { fork } = fakePartsFork()
    const client = createMhtmlPartsProcess({ entryPath: 'x', fork })
    const asked = request('mhtml-parts.mhtml', { ...MHTML_PARTS_LIMITS, maxRows: 2 })
    const listing = (await client.read(asked)) as Extract<MhtmlPartsListing, { status: 'listed' }>
    expect(listing).toMatchObject({ totalParts: 6, truncated: true })
    expect(listing.parts).toHaveLength(2)
  })

  it('rejects when the fork throws, and forks again for the next read', async () => {
    const { fork } = fakePartsFork()
    let attempts = 0
    const client = createMhtmlPartsProcess({
      entryPath: 'x',
      fork: (entryPath) => {
        attempts += 1
        if (attempts === 1) throw new TypeError('fork failed')
        return fork(entryPath)
      }
    })
    await expect(client.read(FIXTURE)).rejects.toThrow('fork failed')
    expect((await client.read(FIXTURE)).status).toBe('listed')
  })

  it('stops a process that cannot be sent the request, and rejects', async () => {
    const { child, client } = scripted()
    child.postMessage = () => {
      throw new Error('channel closed')
    }
    await expect(client.read(FIXTURE)).rejects.toThrow('channel closed')
    expect(child.kills).toBe(1)
  })

  it("rejects where Electron's utilityProcess is absent, as in this runner", async () => {
    await expect(createMhtmlPartsProcess({ entryPath: 'x' }).read(FIXTURE)).rejects.toThrow()
  })

  it('stops every running process on dispose, rejects their reads and forks no more', async () => {
    const { fork, children } = fakePartsFork(['answer', 'hang', 'hang'])
    const client = createMhtmlPartsProcess({ entryPath: 'x', fork })
    await client.read(FIXTURE)
    const running = [client.read(FIXTURE), client.read(FIXTURE)]
    client.dispose()
    for (const read of running) {
      await expect(read).rejects.toMatchObject({ code: 'MHTML_PARTS_STOPPED' })
    }
    expect(children.map(({ kills }) => kills)).toEqual([1, 1, 1])
    await expect(client.read(FIXTURE)).rejects.toMatchObject({ code: 'MHTML_PARTS_STOPPED' })
    expect(children).toHaveLength(3)
  })
})

describe('handleMhtmlPartsMessage', () => {
  it('answers a file it cannot read with the error name and code', async () => {
    expect(await handleMhtmlPartsMessage({ ...FIXTURE, absolutePath: FIXTURES })).toEqual({
      ok: false,
      error: { name: 'Error', code: 'EISDIR', message: expect.any(String) }
    })
  })

  it('names a missing file by its stored path alone', async () => {
    const reply = await handleMhtmlPartsMessage(request('absent.mhtml'))
    expect(reply).toMatchObject({
      ok: true,
      listing: { refusal: { reason: 'file-missing', path: 'case/absent.mhtml' } }
    })
    expect(JSON.stringify(reply)).not.toContain(FIXTURES)
  })
})
