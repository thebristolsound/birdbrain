import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  createPairingService,
  pairingFileStore,
  type PairingRecord,
  type PairingService,
  type PairingServiceOptions
} from '@main/services/companionPairing'
import { logger } from '@main/services/logger'
import {
  PAIRING_CODE_LIFETIME_MS,
  PAIRING_MAX_WRONG_CODES,
  randomNonce
} from '@shared/companionPairing'
import { openCompanionSession, pairCompanion, preparePairing } from '../../helpers/companionPairing'

let clock = Date.parse('2026-12-01T10:00:00.000Z')
const now = (): number => clock

function memoryStore(records: PairingRecord[] = []) {
  const store = {
    records,
    read: () => structuredClone(store.records),
    write: vi.fn((next: PairingRecord[]) => {
      store.records = structuredClone(next)
    })
  }
  return store
}

const service = (options: PairingServiceOptions = {}): PairingService =>
  createPairingService({ now, ...options })

const shownCode = (app: PairingService): string => {
  const { code } = app.showCode()
  if (!code) throw new Error('No code on show')
  return code.digits
}

const wrongFor = (code: string): string => (code === '00000000' ? '00000001' : '00000000')

async function paired(app: PairingService, browser?: string) {
  const companion = await pairCompanion(app, shownCode(app), browser)
  if (!companion) throw new Error('The app refused the code')
  return companion
}

beforeEach(() => {
  clock = Date.parse('2026-12-01T10:00:00.000Z')
})

afterEach(() => {
  vi.restoreAllMocks()
})

// #2951. The app hands the secret over itself, so no code is typed and nothing is stored.
describe('the pairing of a browser the app launched', () => {
  it('opens sessions that only the launched check accepts, and shows nowhere', async () => {
    const store = memoryStore()
    const app = service({ store })
    const { pairing } = app.openLaunched()
    expect(pairing).toMatchObject({ launched: true, pairedAt: '2026-12-01T10:00:00.000Z' })
    expect(Buffer.from(pairing.secret, 'base64')).toHaveLength(32)

    const token = await openCompanionSession(app, pairing)
    expect(app.authenticateLaunched(token ?? undefined)).toBe(true)
    expect(app.authenticate(token ?? undefined)).toBe(false)
    expect(app.state().pairings).toEqual([])
    expect(await app.relayKey(pairing.pairingId)).toBeNull()
    expect(store.write).not.toHaveBeenCalled()
  })

  it('refuses its sessions once the launch has ended, and leaves the others alone', async () => {
    const app = service()
    const first = app.openLaunched()
    const second = app.openLaunched()
    const token = await openCompanionSession(app, first.pairing)
    const other = await openCompanionSession(app, second.pairing)
    first.end()
    expect(app.authenticateLaunched(token ?? undefined)).toBe(false)
    expect(await openCompanionSession(app, first.pairing)).toBeNull()
    expect(app.authenticateLaunched(other ?? undefined)).toBe(true)
  })

  it('does not take the session of a browser paired by a code for one', async () => {
    const app = service()
    const token = await openCompanionSession(app, await paired(app))
    expect(app.authenticate(token ?? undefined)).toBe(true)
    expect(app.authenticateLaunched(token ?? undefined)).toBe(false)
    expect(app.authenticateLaunched(undefined)).toBe(false)
  })
})

describe('the pairing code', () => {
  it('pairs a browser once, and names it, its time and nothing secret', async () => {
    const app = service()
    const code = shownCode(app)
    const companion = await pairCompanion(app, code, 'Brave')

    const at = '2026-12-01T10:00:00.000Z'
    expect(app.state()).toEqual({
      code: null,
      lastCode: { outcome: 'used', browser: 'Brave', at },
      pairings: [{ id: companion?.pairingId, browser: 'Brave', pairedAt: at, lastUsedAt: at }]
    })
    expect(await app.start({ publicKey: 'x', nonce: randomNonce() })).toBeNull()
  })

  it('refuses the same code to a second browser that began before the first used it', async () => {
    const app = service()
    const code = shownCode(app)
    const first = await preparePairing(app, code)
    const second = await preparePairing(app, code)

    const answers = await Promise.all([app.finish(first.finish), app.finish(second.finish)])
    expect(answers.filter(Boolean)).toHaveLength(1)
    expect(app.state().pairings).toHaveLength(1)
  })

  it('refuses a wrong code and goes on taking the right one', async () => {
    const app = service()
    const code = shownCode(app)
    expect(await pairCompanion(app, wrongFor(code))).toBeNull()
    expect(app.state().code?.digits).toBe(code)
    expect(await pairCompanion(app, code)).not.toBeNull()
  })

  it('withdraws the code after five wrong ones, though they arrive together', async () => {
    const app = service()
    const code = shownCode(app)
    const wrong = await Promise.all(
      Array.from({ length: PAIRING_MAX_WRONG_CODES }, () => preparePairing(app, wrongFor(code)))
    )
    const right = await preparePairing(app, code)

    const answers = await Promise.all([
      ...wrong.map(({ finish }) => app.finish(finish)),
      app.finish(right.finish)
    ])
    expect(answers).toEqual(Array(PAIRING_MAX_WRONG_CODES + 1).fill(null))
    expect(app.state()).toEqual({ code: null, lastCode: { outcome: 'refused' }, pairings: [] })
  })

  it('takes one finish for each exchange', async () => {
    const app = service()
    const { finish } = await preparePairing(app, shownCode(app))
    expect(await app.finish({ ...finish, proof: randomNonce() })).toBeNull()
    expect(await app.finish(finish)).toBeNull()
  })

  it('ends at its time, also for a browser that had begun', async () => {
    const app = service()
    const code = shownCode(app)
    const { finish } = await preparePairing(app, code)

    clock += PAIRING_CODE_LIFETIME_MS - 1
    expect(app.state().code?.digits).toBe(code)
    clock += 1
    expect(app.state().code).toBeNull()
    expect(await app.finish(finish)).toBeNull()
  })

  it('gives way to a new code', async () => {
    const app = service()
    const { finish } = await preparePairing(app, shownCode(app))
    app.showCode()
    expect(await app.finish(finish)).toBeNull()
  })

  it('starts nothing for a key that is no key', async () => {
    const app = service()
    app.showCode()
    expect(await app.start({ publicKey: randomNonce(), nonce: randomNonce() })).toBeNull()
  })

  it('drops the oldest of more than eight open exchanges', async () => {
    const app = service()
    const code = shownCode(app)
    const oldest = await preparePairing(app, code)
    const next = await preparePairing(app, code)
    for (let i = 0; i < 7; i++) await preparePairing(app, code)
    expect(await app.finish(oldest.finish)).toBeNull()
    expect(await app.finish(next.finish)).not.toBeNull()
  })

  it('tells its listener of each change', async () => {
    const onChange = vi.fn()
    const app = service({ onChange })
    const { pairingId } = await paired(app)
    app.remove(pairingId)
    const seen = onChange.mock.calls.map(([state]) => [state.code !== null, state.pairings.length])
    expect(seen).toEqual([
      [true, 0],
      [false, 1],
      [false, 0]
    ])
  })
})

describe('a session', () => {
  it('gives both sides one token, and records its use', async () => {
    const app = service()
    const token = await openCompanionSession(app, await paired(app))
    clock += 90_000
    expect(app.authenticate(token ?? undefined)).toBe(true)
    expect(app.state().pairings[0].lastUsedAt).toBe('2026-12-01T10:01:30.000Z')
  })

  it('refuses a missing, empty or unknown token', async () => {
    const app = service()
    await openCompanionSession(app, await paired(app))
    expect([undefined, '', randomNonce()].map((token) => app.authenticate(token))).toEqual([
      false,
      false,
      false
    ])
  })

  it('refuses a caller with another secret or an unknown pairing', async () => {
    const app = service()
    const companion = await paired(app)
    expect(await openCompanionSession(app, { ...companion, secret: randomNonce() })).toBeNull()
    expect(await openCompanionSession(app, { ...companion, pairingId: 'other' })).toBeNull()
  })

  it('ends with its pairing, and leaves the other browsers alone', async () => {
    const app = service()
    const [removed, kept] = [await paired(app, 'Chrome'), await paired(app, 'Brave')]
    const removedToken = await openCompanionSession(app, removed)
    const keptToken = await openCompanionSession(app, kept)

    expect(app.remove(removed.pairingId).pairings.map(({ browser }) => browser)).toEqual(['Brave'])
    expect(app.authenticate(removedToken ?? undefined)).toBe(false)
    expect(await openCompanionSession(app, removed)).toBeNull()
    expect(app.authenticate(keptToken ?? undefined)).toBe(true)
  })

  it('holds sixteen for one browser and drops the oldest past that', async () => {
    const app = service()
    const companion = await paired(app)
    const tokens: (string | null)[] = []
    for (let i = 0; i < 17; i++) tokens.push(await openCompanionSession(app, companion))
    expect(tokens.map((token) => app.authenticate(token ?? undefined))).toEqual([
      false,
      ...Array(16).fill(true)
    ])
  })

  it('does not outlive the app, though the pairing does', async () => {
    const store = memoryStore()
    const before = service({ store })
    const companion = await paired(before)
    const token = await openCompanionSession(before, companion)

    const after = service({ store })
    expect(after.authenticate(token ?? undefined)).toBe(false)
    expect(await openCompanionSession(after, companion)).not.toBeNull()
  })

  it('writes the last use at most once in ten minutes', async () => {
    const store = memoryStore()
    const app = service({ store })
    const token = (await openCompanionSession(app, await paired(app))) ?? undefined
    expect(store.write).toHaveBeenCalledTimes(1)
    clock += 10 * 60_000 - 1
    app.authenticate(token)
    expect(store.write).toHaveBeenCalledTimes(1)
    clock += 1
    app.authenticate(token)
    app.authenticate(token)
    expect(store.write).toHaveBeenCalledTimes(2)
    expect(store.records[0].lastUsedAt).toBe('2026-12-01T10:10:00.000Z')
  })
})

describe('a failed write', () => {
  const failing = (store: ReturnType<typeof memoryStore>): void => {
    store.write.mockImplementation(() => {
      throw new Error('disk full')
    })
  }

  it('fails the pairing, which would be gone at the next start', async () => {
    const store = memoryStore()
    const app = service({ store })
    failing(store)
    await expect(pairCompanion(app, shownCode(app))).rejects.toThrow('disk full')
    expect(app.state()).toMatchObject({ code: null, pairings: [] })
  })

  it('keeps a browser it could not remove in the list, so that it can be removed again', async () => {
    const store = memoryStore()
    const app = service({ store })
    const companion = await paired(app)
    failing(store)
    expect(() => app.remove(companion.pairingId)).toThrow('disk full')
    expect(app.state().pairings.map(({ id }) => id)).toEqual([companion.pairingId])
  })

  it('keeps the session when only the last use could not be saved', async () => {
    const warn = vi.spyOn(logger, 'warn')
    const store = memoryStore()
    const app = service({ store })
    const token = await openCompanionSession(app, await paired(app))
    failing(store)
    clock += 10 * 60_000
    expect(app.authenticate(token ?? undefined)).toBe(true)
    expect(warn.mock.calls.map(([, code]) => code)).toEqual([
      'companionPairing.last_used_write_failed'
    ])
  })
})

describe('the pairings file', () => {
  let dir: string
  let path: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'birdbrain-pairings-'))
    path = join(dir, 'companion-pairings.json')
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('brings a pairing back, in a file only this user can read', async () => {
    const companion = await paired(service({ store: pairingFileStore(path) }))
    const after = service({ store: pairingFileStore(path) })
    expect(await openCompanionSession(after, companion)).not.toBeNull()
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600)
  })

  it('is empty before the first pairing, without a warning', () => {
    const warn = vi.spyOn(logger, 'warn')
    expect(pairingFileStore(path).read()).toEqual([])
    expect(warn).not.toHaveBeenCalled()
  })

  it.each([
    ['is not JSON', (text: string) => text.slice(0, -10)],
    ['holds an empty secret', (text: string) => text.replace(/"secret": "[^"]+"/, '"secret": ""')],
    ['is from another version', (text: string) => text.replace('"version": 1', '"version": 2')]
  ])('pairs no browser from a file that %s, and logs none of it', async (_what, damage) => {
    const { secret } = await paired(service({ store: pairingFileStore(path) }))
    writeFileSync(path, damage(readFileSync(path, 'utf-8')))
    const warn = vi.spyOn(logger, 'warn')
    expect(pairingFileStore(path).read()).toBeNull()
    expect(warn.mock.calls).toEqual([['companionPairing', 'companionPairing.file_invalid']])
    expect(JSON.stringify(warn.mock.calls)).not.toContain(secret)
  })

  it('warns when the file cannot be read', () => {
    mkdirSync(path)
    const warn = vi.spyOn(logger, 'warn')
    expect(pairingFileStore(path).read()).toBeNull()
    expect(warn.mock.calls.map(([, code]) => code)).toEqual(['companionPairing.read_failed'])
  })

  // A directory in the file's place fails the read, as a lock or a permission would.
  const block = (): void => {
    renameSync(path, `${path}.away`)
    mkdirSync(path)
  }
  const unblock = (): void => {
    rmdirSync(path)
    renameSync(`${path}.away`, path)
  }
  const besideTheFile = (): string[] =>
    readdirSync(dir).filter((name) => name.startsWith('companion-pairings.json.unread-'))

  it('keeps the earlier pairings when the file reads again before the next pairing', async () => {
    const earlier = await paired(service({ store: pairingFileStore(path) }), 'Brave')
    block()
    const app = service({ store: pairingFileStore(path) })
    expect(app.state().pairings).toEqual([])
    unblock()
    const later = await paired(app, 'Chrome')

    for (const running of [app, service({ store: pairingFileStore(path) })]) {
      expect(running.state().pairings.map(({ browser }) => browser)).toEqual(['Brave', 'Chrome'])
      expect(await openCompanionSession(running, earlier)).not.toBeNull()
      expect(await openCompanionSession(running, later)).not.toBeNull()
    }
    expect(besideTheFile()).toEqual([])
  })

  it('moves a damaged file aside, whole, and writes the next pairings in a new one', async () => {
    await paired(service({ store: pairingFileStore(path) }), 'Brave')
    const damaged = readFileSync(path, 'utf-8').slice(0, -10)
    writeFileSync(path, damaged)

    const app = service({ store: pairingFileStore(path) })
    await paired(app, 'Chrome')
    await paired(app, 'Edge')

    expect(besideTheFile().map((name) => readFileSync(join(dir, name), 'utf-8'))).toEqual([damaged])
    const after = service({ store: pairingFileStore(path) })
    expect(after.state().pairings.map(({ browser }) => browser)).toEqual(['Chrome', 'Edge'])
  })

  it('goes by its own list once it has written, though the new file is then deleted', async () => {
    writeFileSync(path, 'damaged')
    const app = service({ store: pairingFileStore(path) })
    await paired(app, 'Chrome')
    rmSync(path)
    await paired(app, 'Edge')
    expect(app.state().pairings.map(({ browser }) => browser)).toEqual(['Chrome', 'Edge'])
  })

  it('keeps the earlier pairings when a removal is the next write', async () => {
    const first = service({ store: pairingFileStore(path) })
    const removed = await paired(first, 'Brave')
    await paired(first, 'Chrome')
    block()
    const app = service({ store: pairingFileStore(path) })
    unblock()
    app.remove(removed.pairingId)
    const after = service({ store: pairingFileStore(path) })
    expect(after.state().pairings.map(({ browser }) => browser)).toEqual(['Chrome'])
  })
})
