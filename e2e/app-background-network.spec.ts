import { test, expect, launchBirdbrain, readyPage } from './fixtures/electronApp'
import { createCase } from './fixtures/seed'
import { access, mkdtemp, readFile, readdir, rm, writeFile } from 'fs/promises'
import { createServer } from 'http'
import type { AddressInfo } from 'net'
import { tmpdir } from 'os'
import { join } from 'path'
import type { ElectronApplication, Page } from '@playwright/test'
// @ts-expect-error - build script with no type declarations; the tsconfigs exclude scripts/
import { prepareProfile } from '../scripts/dev-seed/profile.mjs'
import { LEGACY_HTML_PARTITION, MHTML_PARTITION, WAYBACK_PARTITION } from '@shared/constants'

// What Chromium sends on its own, outside every request filter and session proxy (#2592, #935).
// The witness is Chromium's network log, recorded from process start. A zero in it counts only
// beside a control: traffic the test causes itself, in the same process and the same log.

type NetLog = {
  constants?: { logEventTypes?: Record<string, number> }
  events?: { type: number; params?: Record<string, unknown> }[]
}

/**
 * The `param` of every event of one type in a finished network log. Throws, with a message for
 * each case, when the log is missing, broken, or does not hold the control's own traffic.
 */
async function logged(
  path: string,
  eventType: string,
  param: 'host' | 'url',
  isControl: (value: string) => boolean
): Promise<string[]> {
  const text = await readFile(path, 'utf-8').catch(() => {
    throw new Error(`there is no network log at ${path}`)
  })
  let log: NetLog
  try {
    log = JSON.parse(text)
  } catch (err) {
    throw new Error(`the network log does not parse: ${err}`, { cause: err })
  }
  if (!log?.events?.length) throw new Error('the network log holds no events')
  const type = log.constants?.logEventTypes?.[eventType]
  if (typeof type !== 'number') throw new Error(`the network log does not know ${eventType}`)
  const values = log.events
    .filter((event) => event.type === type)
    .map(({ params }) => params?.[param])
    .filter((value) => typeof value === 'string')
  if (!values.some(isControl)) {
    throw new Error(`the network log holds no ${eventType} event of the control`)
  }
  return values
}

/** A port on loopback that nothing listens on. */
async function closedPort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  await new Promise((resolve) => server.close(resolve))
  return port
}

/** A profile whose settings start no request of the app's own: no timestamps, no update check. */
async function quietProfile(root: string, settings: object = {}): Promise<string> {
  const profile = await mkdtemp(join(root, 'profile-'))
  await prepareProfile(profile, { operatorName: 'E2E Test Operator' })
  const file = join(profile, 'settings.json')
  const saved = JSON.parse(await readFile(file, 'utf-8'))
  await writeFile(
    file,
    JSON.stringify({ ...saved, tsaEnabled: false, autoCheckForUpdates: false, ...settings })
  )
  return profile
}

function launchLogged(profile: string, logPath: string): Promise<ElectronApplication> {
  return launchBirdbrain(profile, { BIRDBRAIN_E2E_SHARING_OFF: '1' }, [`--log-net-log=${logPath}`])
}

const isDictionary = (url: string): boolean => new URL(url).pathname.endsWith('.bdic')

async function dictionaryFiles(profile: string): Promise<string[]> {
  return (await readdir(profile, { recursive: true })).filter((name) => name.endsWith('.bdic'))
}

/** An empty dictionary server. It answers 404, so the control stores no file. */
async function startDictionaryServer() {
  const requests: string[] = []
  const server = createServer((req, res) => {
    requests.push(req.url ?? '')
    res.writeHead(404).end()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
  return { origin, requests, stop: () => new Promise((resolve) => server.close(resolve)) }
}

async function typeMisspelledNote(page: Page): Promise<void> {
  await createCase(page, 'Spelling')
  await page.click('button[aria-label="Notes"]')
  await page.getByTestId('notes-new-button').click()
  const body = page.getByTestId('note-body-input')
  await body.click()
  await body.pressSequentially('Ths sentense has mispelled words ')
  await expect(body).toContainText('Ths sentense has mispelled words')
}

test.describe('spelling dictionary', () => {
  let dir: string
  let server: Awaited<ReturnType<typeof startDictionaryServer>>

  test.beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'birdbrain-dictionary-'))
    server = await startDictionaryServer()
  })

  test.afterEach(async () => {
    await server.stop()
    await rm(dir, { recursive: true, force: true })
  })

  // One launch: type in a note, wait, then have a test session ask the loopback server for a
  // dictionary. French, because the locale's own dictionary may be stored already.
  async function dictionaryRequests(profile: string, logPath: string, egressKind: string) {
    const app = await launchLogged(profile, logPath)
    let languages: Record<string, string[]>
    try {
      const page = await readyPage(app)
      const egress = await page.evaluate(async () => {
        const w = window as unknown as {
          birdbrain: { settings: { get: () => Promise<{ egress: { kind: string } }> } }
        }
        return (await w.birdbrain.settings.get()).egress.kind
      })
      expect(egress).toBe(egressKind)
      await typeMisspelledNote(page)
      await page.waitForTimeout(5000)
      languages = await app.evaluate(
        ({ session }, partitions) =>
          Object.fromEntries([
            ['default session', session.defaultSession.getSpellCheckerLanguages()],
            ...partitions.map((name) => [
              name,
              session.fromPartition(name).getSpellCheckerLanguages()
            ])
          ]),
        [MHTML_PARTITION, LEGACY_HTML_PARTITION, WAYBACK_PARTITION, 'dictionary-probe']
      )
      const asked = server.requests.length
      await app.evaluate(({ session }, origin) => {
        const control = session.fromPartition('dictionary-control')
        control.setSpellCheckerDictionaryDownloadURL(origin)
        control.setSpellCheckerLanguages(['fr'])
      }, server.origin)
      await expect
        .poll(() => server.requests.slice(asked).some((url) => url.endsWith('.bdic')), {
          message: 'the control asks the loopback server for a dictionary',
          timeout: 15000
        })
        .toBe(true)
    } finally {
      // Chromium finishes the log as it exits.
      await app.close()
    }
    const isControl = (url: string) => url.startsWith(server.origin) && isDictionary(url)
    const urls = await logged(logPath, 'URL_REQUEST_START_JOB', 'url', isControl)
    return {
      requests: urls.filter((url) => isDictionary(url) && !isControl(url)),
      files: await dictionaryFiles(profile),
      languages
    }
  }

  const NOTHING = {
    requests: [],
    files: [],
    languages: {
      'default session': [],
      [MHTML_PARTITION]: [],
      [LEGACY_HTML_PARTITION]: [],
      [WAYBACK_PARTITION]: [],
      'dictionary-probe': []
    }
  }

  test('no session asks for a dictionary with a direct Egress, at the first or second launch', async () => {
    test.setTimeout(120000)
    const profile = await quietProfile(dir)
    expect(await dictionaryFiles(profile)).toEqual([])
    const first = await dictionaryRequests(profile, join(dir, 'first.json'), 'direct')
    expect(first).toEqual(NOTHING)
    // Electron fills an empty language list again at each launch.
    const second = await dictionaryRequests(profile, join(dir, 'second.json'), 'direct')
    expect(second).toEqual(NOTHING)
  })

  test('no session asks for a dictionary with the Egress on a proxy', async () => {
    test.setTimeout(120000)
    const proxyUrl = `http://127.0.0.1:${await closedPort()}`
    const profile = await quietProfile(dir, { egress: { kind: 'proxy', proxyUrl, label: '' } })
    expect(await dictionaryFiles(profile)).toEqual([])
    const run = await dictionaryRequests(profile, join(dir, 'proxy.json'), 'proxy')
    expect(run).toEqual(NOTHING)
  })
})

test.describe('the network log as a witness', () => {
  test('a log that cannot back a zero fails, each kind with its own message', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'birdbrain-net-log-'))
    const path = join(dir, 'log.json')
    const read = () => logged(path, 'JOB', 'host', (host) => host === 'control.invalid')
    const constants = { logEventTypes: { JOB: 7 } }
    const job = (host: string) => ({ type: 7, params: { host } })
    try {
      await expect(access(path)).rejects.toThrow()
      await expect(read()).rejects.toThrow('there is no network log')
      for (const [content, message] of [
        ['', 'does not parse'],
        ['{"constants":{},"events":[', 'does not parse'],
        [JSON.stringify({ constants }), 'holds no events'],
        [JSON.stringify({ constants, events: [] }), 'holds no events'],
        [JSON.stringify({ constants: {}, events: [job('control.invalid')] }), 'does not know JOB'],
        [
          JSON.stringify({ constants, events: [job('other.invalid')] }),
          'no JOB event of the control'
        ]
      ]) {
        await writeFile(path, content)
        await expect(read()).rejects.toThrow(message)
      }
      await writeFile(path, JSON.stringify({ constants, events: [job('control.invalid')] }))
      expect(await read()).toEqual(['control.invalid'])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
