// An in-memory stand-in for the copies of the app the stress test drives: each holds its own rows
// and pulls the others' on a sync. `faults` breaks one behaviour, so a test can ask whether the
// run notices.

type Row = Record<string, unknown> & { id: string; by: string; version: number; gone?: boolean }
type Table = 'captures' | 'notes' | 'tags' | 'pins'
const TABLES: Table[] = ['captures', 'notes', 'tags', 'pins']

export type Faults = {
  // The copy of this code never receives rows of this table.
  drops?: { code: string; table: Table }
  // The copy of this code comes back from a kill without the last note it wrote.
  forgetsOnKill?: string
  // Peers go on serving a member the Owner revoked.
  servesRevoked?: boolean
  // Every sync claims to have fetched a row.
  neverQuiet?: boolean
  // This call rejects on the copy of this code.
  refuses?: { code: string; method: string }
  // Changing a stored page goes unnoticed by the integrity check.
  blindVerify?: boolean
}

type FakeCopy = {
  code: string
  kills: number
  api: (method: string, ...args: unknown[]) => Promise<unknown>
  capture: (caseId: string, slug: string) => Promise<string>
  killAndRestart: (delayMs: number) => Promise<void>
  verifyExport: (caseId: string) => Promise<{ exitCode: number; detail: string }>
  damageCapture: (caseId: string, captureId: string) => Promise<void>
}

export function fakeCopies(count: number, faults: Faults = {}): FakeCopy[] {
  let ids = 0
  const nextId = (kind: string) => `${kind}-${++ids}`
  const revoked = new Set<string>()
  const members = new Set<string>()
  const joins: Array<{ requestId: string; admit: () => void }> = []
  const stores = new Map<string, Record<Table, Map<string, Row>>>()

  const make = (code: string): FakeCopy => {
    const store = Object.fromEntries(TABLES.map((table) => [table, new Map()])) as Record<
      Table,
      Map<string, Row>
    >
    stores.set(code, store)
    const damaged = new Set<string>()
    const live = (table: Table) => [...store[table].values()].filter((row) => !row.gone)
    const put = (table: Table, row: Omit<Row, 'by' | 'version'>) => {
      const full = { ...row, by: code, version: ++ids } as Row
      store[table].set(full.id, full)
      return full
    }
    const remove = (table: Table, id: string) =>
      put(table, { ...store[table].get(id)!, id, gone: true })

    const pull = (from: string) => {
      const none = { installationId: from, outcome: 'synced', entries: 0, blobs: 0, rowsApplied: 0 }
      if ((revoked.has(code) || revoked.has(from)) && !faults.servesRevoked)
        return { ...none, errors: 1 }
      let rowsApplied = faults.neverQuiet ? 1 : 0
      for (const table of TABLES) {
        if (faults.drops?.code === code && faults.drops.table === table) continue
        for (const row of stores.get(from)![table].values()) {
          if (row.by === code || (store[table].get(row.id)?.version ?? 0) >= row.version) continue
          store[table].set(row.id, row)
          rowsApplied++
        }
      }
      return { ...none, rowsApplied, errors: 0 }
    }

    const calls: Record<string, (...args: never[]) => unknown> = {
      'cases.create': () => {
        members.add(code)
        return { id: 'case-1' }
      },
      'sharing.createInvite': () => ({ invite: 'bbinvite1' }),
      'sharing.join': () =>
        new Promise<void>((admit) => joins.push({ requestId: nextId('join'), admit })),
      'sharing.getMembers': () => ({
        installationId: code,
        pendingJoins: joins.map(({ requestId }) => ({ requestId }))
      }),
      'sharing.approveJoin': (_caseId: string, requestId: string, memberCode: string) => {
        const at = joins.findIndex((join) => join.requestId === requestId)
        members.add(memberCode)
        joins.splice(at, 1)[0].admit()
      },
      'sharing.revoke': (_caseId: string, id: string) => {
        revoked.add(id)
      },
      'sharing.syncNow': () =>
        [...members]
          .filter((other) => other !== code && (revoked.has(code) || !revoked.has(other)))
          .map(pull),
      'captures.list': () => live('captures'),
      'captures.verify': (id: string) => ({ status: damaged.has(id) ? 'tampered' : 'verified' }),
      'captures.delete': (id: string) => remove('captures', id),
      'notes.list': () => live('notes'),
      'notes.create': (note: { title: string; body: string }) =>
        put('notes', { ...note, id: nextId('note') }),
      'notes.update': ({ id, body }: { id: string; body: string }) =>
        put('notes', { ...store.notes.get(id)!, body }),
      'notes.delete': (id: string) => remove('notes', id),
      'tags.findOrCreate': ({ name }: { name: string }) => ({ id: name }),
      'tags.addToCapture': ({ captureId, tagId }: { captureId: string; tagId: string }) =>
        put('tags', { id: `${captureId} ${tagId} ${code}`, captureId, name: tagId }),
      'tags.getForCapture': (id: string) => live('tags').filter((tag) => tag.captureId === id),
      'annotations.upsertPin': (pin: { captureId: string; body: string }) =>
        put('pins', { ...pin, id: nextId('pin') }),
      'annotations.get': (id: string) => {
        const pins = live('pins').filter((pin) => pin.captureId === id)
        return {
          pins: pins.filter((pin) => pin.by === code),
          others: [{ verified: true, pins: pins.filter((pin) => pin.by !== code) }]
        }
      },
      'manifest.snapshot': () => ({ chain: { valid: true }, entries: live('captures') })
    }

    const copy: FakeCopy = {
      code,
      kills: 0,
      api: async (method, ...args) => {
        if (faults.refuses?.code === code && faults.refuses.method === method)
          throw new Error('refused on purpose')
        const call = calls[method]
        if (!call) throw new Error(`the fake has no ${method}`)
        return structuredClone(await call(...(args as never[])))
      },
      capture: async (_caseId, slug) => put('captures', { id: nextId('capture'), title: slug }).id,
      killAndRestart: async () => {
        copy.kills++
        if (faults.forgetsOnKill !== code) return
        const last = live('notes')
          .filter((note) => note.by === code)
          .at(-1)
        if (last) store.notes.delete(last.id)
      },
      verifyExport: async () =>
        damaged.size > 0 ? { exitCode: 1, detail: 'FAIL' } : { exitCode: 0, detail: 'PASS' },
      damageCapture: async (_caseId, captureId) => {
        if (!faults.blindVerify) damaged.add(captureId)
      }
    }
    return copy
  }

  return Array.from({ length: count }, (_, i) => make(`${String.fromCharCode(65 + i)}X`))
}
