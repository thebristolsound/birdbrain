import { readdirSync } from 'fs'
import { join, resolve } from 'path'
import { app, session, safeStorage } from 'electron'
import type { FromPartitionOptions, Session } from 'electron'
import type {
  CookieRejection,
  PersonaBrowserImportResult,
  PersonaImportResult,
  PersonaProfilesResult,
  PersonaStorageState
} from '@shared/types'
import type { PersonaCookieSummary } from '@shared/ipc'
import * as personaRepo from '@main/services/db/personaRepo'
import { createOsKeyStore } from '@main/services/osKeyStore'
import type { BrowserCookies } from '@main/services/persona/browserImport'
import { readCookieFile, type ImportedCookie } from '@main/services/persona/cookieFiles'
import type { CookieParseResult } from '@main/services/persona/cookieFiles/types'
import { removePersonaProfiles } from '@main/services/launchedBrowser/profiles'
import { logger } from '@main/services/logger'

// One persistent Electron partition per Persona (ADR-0030, mechanism). The
// partition is the only place a cookie value lives after import: Chromium
// keeps it unencrypted in the partition's `Cookies` database under the
// user-data folder, because Electron's `EnableCookieEncryption` fuse is off
// in the build Birdbrain ships (turning it on is #88), and nothing here
// copies the file's bytes under the install. A background render under the
// Persona loads its page on the partition (`openRenderSession`). Chromium keeps
// the partition's folder at `<sessionData>/Partitions/persona-<id>`. No sweep
// removes one whose Persona has no row, because a later restore can bring the
// row back (#1628).
export function partitionForPersona(personaId: string): string {
  return `persist:persona-${personaId}`
}

export class PersonaNotFoundError extends Error {
  constructor(personaId: string) {
    super(`Persona ${personaId} does not exist`)
    this.name = 'PersonaNotFoundError'
  }
}

// Electron requires a `url` on set and derives the cookie's scheme and host
// from it. The leading dot of a domain cookie is not part of a host.
export function cookieUrl(cookie: Pick<ImportedCookie, 'domain' | 'path' | 'secure'>): string {
  const host = cookie.domain.replace(/^\./, '')
  return `${cookie.secure ? 'https' : 'http'}://${host}${cookie.path}`
}

export interface PersonaSessionDeps {
  fromPartition?: (partition: string, options: FromPartitionOptions) => Session
  nowSeconds?: () => number
}

// The Personas whose partition this run emptied and has not opened since. The session of one stays
// open, and Chromium may hold its store file so that nothing else can read it, on Windows above
// all, so a look at the file could not tell the emptied store from one that holds a sign-in.
const emptied = new Set<string>()

export function partitionEmptied(personaId: string): boolean {
  return emptied.has(personaId)
}

// Electron documents that a session's options cannot change once its
// partition has been opened, so every opener goes through here: none of them
// can be the first to open a Persona's partition with the HTTP cache on.
function resolveSession(personaId: string, deps: PersonaSessionDeps): Session {
  emptied.delete(personaId)
  const fromPartition =
    deps.fromPartition ??
    ((p: string, options: FromPartitionOptions) => session.fromPartition(p, options))
  return fromPartition(partitionForPersona(personaId), { cache: false })
}

// The session a background render under the Persona loads its page on. The
// queue has read the Persona as live, runs one render on the session at a time,
// and holds a delete, or the end of a restore that dropped the Persona's row,
// until that render has ended (`withPersonaStopped`).
export function openRenderSession(personaId: string, deps: PersonaSessionDeps = {}): Session {
  return resolveSession(personaId, deps)
}

// Import and delete for one persona run one at a time. Without this a delete
// could clear the partition while an import still had `cookies.set` calls
// to make, leaving cookies in the partition of a deleted persona.
const personaQueues = new Map<string, Promise<unknown>>()

function serialised<T>(personaId: string, run: () => Promise<T>): Promise<T> {
  const next = (personaQueues.get(personaId) ?? Promise.resolve()).then(run)
  const tail = next.catch(() => undefined)
  personaQueues.set(personaId, tail)
  void tail.then(() => {
    if (personaQueues.get(personaId) === tail) personaQueues.delete(personaId)
  })
  return next
}

export interface ImportCookiesDeps extends PersonaSessionDeps {
  // Fills the launched browser's profiles from the same parsed cookies, once the partition holds
  // them (#1833): the launched-browser service's `seedPersonaProfiles`.
  seedProfiles: (cookies: readonly ImportedCookie[]) => Promise<PersonaProfilesResult>
}

// Reads the file, loads every accepted cookie into the Persona's partition,
// records the count and time on the row, then seeds the launched browser's
// profiles unless it accepted none, and returns what was and was not loaded.
// A cookie Chromium itself refuses (a `__Host-` name on an insecure URL, say)
// joins the rejection list as `rejected-by-session` rather than failing the
// whole import, so the operator learns exactly which rows the session will
// not carry. The store is flushed before the row records the import, since
// Chromium defers cookie writes and a quit in between would otherwise leave a
// recorded import with nothing on disk.
export function importCookies(
  personaId: string,
  filePath: string,
  deps: ImportCookiesDeps
): Promise<PersonaImportResult> {
  return serialised(personaId, async () => {
    const { result } = await runImport(personaId, (now) => readCookieFile(filePath, now), deps)
    return result
  })
}

// The same import from an installed browser (#2947). `read` runs inside the Persona's queue, and
// one that throws has changed nothing.
export function importBrowserCookies(
  personaId: string,
  read: (nowSeconds: number) => Promise<BrowserCookies>,
  deps: ImportCookiesDeps
): Promise<PersonaBrowserImportResult> {
  return serialised(personaId, async () => {
    const { result, parsed } = await runImport(personaId, read, deps)
    return { ...result, isolated: parsed.isolated, undecryptable: parsed.undecryptable }
  })
}

async function runImport<T extends CookieParseResult>(
  personaId: string,
  read: (nowSeconds: number) => T | Promise<T>,
  deps: ImportCookiesDeps
): Promise<{ result: PersonaImportResult; parsed: T }> {
  if (!personaRepo.getPersona(personaId)) throw new PersonaNotFoundError(personaId)
  const nowSeconds = deps.nowSeconds ?? (() => Math.floor(Date.now() / 1000))
  const parsed = await read(nowSeconds())
  const ses = resolveSession(personaId, deps)
  const rejected: CookieRejection[] = [...parsed.rejected]
  let accepted = 0
  for (const cookie of parsed.cookies) {
    try {
      await ses.cookies.set({
        url: cookieUrl(cookie),
        name: cookie.name,
        value: cookie.value,
        ...(cookie.hostOnly ? {} : { domain: cookie.domain }),
        path: cookie.path,
        secure: cookie.secure,
        httpOnly: cookie.httpOnly,
        sameSite: cookie.sameSite,
        ...(cookie.expirationDate !== undefined ? { expirationDate: cookie.expirationDate } : {})
      })
      accepted += 1
    } catch {
      rejected.push({ line: cookie.line, reason: 'rejected-by-session' })
    }
  }
  await ses.cookies.flushStore()
  const importedAt = new Date().toISOString()
  personaRepo.recordImport(personaId, accepted, importedAt)
  const profiles: PersonaProfilesResult =
    accepted === 0
      ? { state: 'not-seeded', reason: 'no-cookies' }
      : await deps.seedProfiles(parsed.cookies)
  return { result: { accepted, rejected, importedAt, profiles }, parsed }
}

// How many cookies the Persona's partition holds and when the earliest one
// expires. A cookie with no `expirationDate` is counted and has no part in
// the expiry. It queues behind an import or a delete of the same Persona, so
// it never reads a half-loaded store or opens a deleted Persona's partition.
export function describePersona(
  personaId: string,
  deps: PersonaSessionDeps = {}
): Promise<PersonaCookieSummary> {
  return serialised(personaId, async () => {
    if (!personaRepo.getPersona(personaId)) throw new PersonaNotFoundError(personaId)
    const cookies = await resolveSession(personaId, deps).cookies.get({})
    let earliestExpiry: number | null = null
    for (const { expirationDate } of cookies) {
      if (expirationDate === undefined) continue
      if (earliestExpiry === null || expirationDate < earliestExpiry) {
        earliestExpiry = expirationDate
      }
    }
    return { count: cookies.length, earliestExpiry }
  })
}

export interface ClearPersonaDeps extends PersonaSessionDeps {
  sessionDataPath?: string
  removeBrowserProfiles?: (sessionDataPath: string, personaId: string) => void
}

// The launched browser's profiles go first, by the maintainer's ruling on
// #2451: their removal is the step that can be refused, by a browser that
// holds one, and a failure there must leave the imported cookies. The soft
// delete goes last: a hidden Persona whose cookies are still on disk is the
// worse outcome. The delete handler refuses one whose Persona's browser is
// launched before anything changes, and holds every launch off the Persona
// until this settles.
export function clearPersona(personaId: string, deps: ClearPersonaDeps = {}): Promise<boolean> {
  const { removeBrowserProfiles = removePersonaProfiles } = deps
  return serialised(personaId, async () => {
    if (!personaRepo.getPersona(personaId)) return false
    removeBrowserProfiles(deps.sessionDataPath ?? app.getPath('sessionData'), personaId)
    await resolveSession(personaId, deps).clearStorageData()
    emptied.add(personaId)
    return personaRepo.softDeletePersona(personaId)
  })
}

// Clears the sign-in kept from a Persona with no row, live or deleted (#2637), in the order of
// `clearPersona`. Resolves false and changes nothing when the row is there, which a restore can
// bring back while this waits. The store is flushed so that a quit right after leaves no cookie
// on disk for the next run to list.
export function clearRemovedPersona(
  personaId: string,
  deps: ClearPersonaDeps = {}
): Promise<boolean> {
  const { removeBrowserProfiles = removePersonaProfiles } = deps
  return serialised(personaId, async () => {
    if (personaRepo.getPersonaLabel(personaId) !== undefined) return false
    removeBrowserProfiles(deps.sessionDataPath ?? app.getPath('sessionData'), personaId)
    const ses = resolveSession(personaId, deps)
    await ses.clearStorageData()
    await ses.cookies.flushStore()
    emptied.add(personaId)
    return true
  })
}

// Chromium keeps `persist:<name>` under `<sessionData>/Partitions/<name>`,
// lowercased; persona ids are lowercase UUIDs, so the folder name maps back.
// The launched browser's profiles use the same folder name under their own root.
const PERSONA_FOLDER_PREFIX = 'persona-'

export function personaIdOfFolder(name: string): string | undefined {
  return name.startsWith(PERSONA_FOLDER_PREFIX)
    ? name.slice(PERSONA_FOLDER_PREFIX.length)
    : undefined
}

// False when the database is not beside the session folders (BIRDBRAIN_USER_DATA without a
// matching --user-data-dir), where a Persona's absence from this database proves nothing.
export function sessionFoldersBesideDatabase(
  sessionDataPath: string,
  userDataPath: string
): boolean {
  return resolve(sessionDataPath) === resolve(userDataPath)
}

export interface OrphanSweepDeps {
  sessionDataPath?: string
}

// The Personas that have a partition folder and no row at all, live or deleted:
// restoring a database that predates a Persona drops its row but not its
// folder. The folder and the sign-in in it stay, for a later restore to bring
// the row back. None is named when the database is not beside the session
// folders.
function findOrphans(userDataPath: string, deps: OrphanSweepDeps): string[] | null {
  const sessionDataPath = deps.sessionDataPath ?? app.getPath('sessionData')
  if (!sessionFoldersBesideDatabase(sessionDataPath, userDataPath)) {
    logger.info('persona', 'persona.orphan_sweep_skipped')
    return null
  }
  let names: string[]
  try {
    names = readdirSync(join(sessionDataPath, 'Partitions'))
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
    logger.warn('persona', 'persona.orphan_partition_clear_failed', undefined, err)
    return null
  }
  return names
    .map(personaIdOfFolder)
    .filter((id) => id !== undefined)
    .filter((id) => personaRepo.getPersonaLabel(id) === undefined)
}

// After a restore, stops each background job under a Persona the restored
// database lacks and waits for its render to end. `whileStopped` is the queue's
// `withPersonaStopped`; the action it is given does nothing, because the
// Persona's sign-in stays. Every such Persona is handed over in the turn of the
// call: one waiting behind another's stop would leave its render going.
export async function stopJobsOfMissingPersonas(
  userDataPath: string,
  whileStopped: (personaId: string, action: () => Promise<void>) => Promise<void>,
  deps: OrphanSweepDeps = {}
): Promise<void> {
  const orphans = findOrphans(userDataPath, deps)
  if (!orphans) return
  await Promise.all(
    orphans.map(async (id) => {
      try {
        await whileStopped(id, async () => {})
      } catch (err) {
        logger.warn('persona', 'persona.orphan_partition_clear_failed', undefined, err)
      }
    })
  )
}

// The answer that decides whether the signing key is stored encrypted (osKeyStore.ts).
export async function getPersonaStorageState(): Promise<PersonaStorageState> {
  return {
    encryptionAvailable: await createOsKeyStore(safeStorage, process.platform).canProtect()
  }
}
