// One person's desk: a real copy of the built app with a throwaway profile, driven only through
// its window with a mouse, a keyboard and a clipboard.

import { _electron } from '@playwright/test'
import { appendFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { prepareProfile, profileLaunch } from '../dev-seed/profile.mjs'

// The app takes about 0.3 s to react to an action, and the timeline picture should show it.
const SETTLE_MS = 350
const TIMEOUT = { timeout: 6000 }

export class Desk {
  constructor({ person, operatorName, root, dir, env }) {
    Object.assign(this, { person, operatorName, root, env })
    this.profile = join(dir, person, 'profile')
    this.shots = join(dir, person, 'shots')
    this.timeline = join(dir, person, 'timeline')
    this.log = join(dir, person, 'actions.jsonl')
    this.problems = []
    this.shotCount = 0
    this.queue = Promise.resolve()
  }

  async open() {
    for (const dir of [this.profile, this.shots, this.timeline]) {
      await mkdir(dir, { recursive: true })
    }
    await prepareProfile(this.profile, {
      operatorName: this.operatorName,
      completedOnboarding: true
    })
    await this.start()
  }

  async start() {
    const { args, env } = profileLaunch(this.profile)
    const all = { ...process.env, ...env, ...this.env }
    // An Electron-hosted agent shell sets this, and the app would then run as plain Node.
    delete all.ELECTRON_RUN_AS_NODE
    const x11 = process.platform === 'linux' ? ['--ozone-platform=x11'] : []
    this.app = await _electron.launch({ args: ['.', ...args, ...x11], cwd: this.root, env: all })
    this.app.once('close', () => (this.app = null))
    this.page = await this.app.firstWindow()
    this.page.on('console', (m) => {
      if (['error', 'warning'].includes(m.type())) this.problems.push(`${m.type()}: ${m.text()}`)
    })
    this.page.on('pageerror', (e) => this.problems.push(`uncaught: ${e.message}`))
    await this.page.waitForSelector('[data-testid="app-ready"]', { timeout: 60_000 })
  }

  async close() {
    await this.app?.close()
    this.app = null
  }

  // A ref from `look`, such as e42, or any Playwright selector.
  find(target) {
    if (!target) throw new Error('name what to act on, such as e42')
    if (/^e\d+$/.test(target)) return this.page.locator(`aria-ref=${target}`)
    return this.page.locator(target).first()
  }

  tools = {
    look: () => this.page.ariaSnapshot({ mode: 'ai' }),
    click: async ([target, how]) => {
      const ways = { right: { button: 'right' }, double: { clickCount: 2 } }
      await this.find(target).click({ ...TIMEOUT, ...(ways[how] ?? (how && { modifiers: [how] })) })
      return 'clicked'
    },
    hover: async ([target]) => {
      await this.find(target).hover(TIMEOUT)
      return 'hovering'
    },
    fill: async ([target, text = '']) => {
      await this.find(target).fill(text, TIMEOUT)
      return 'filled'
    },
    type: async ([text = '']) => {
      await this.page.keyboard.type(text, { delay: 8 })
      return 'typed'
    },
    press: async ([key]) => {
      await this.page.keyboard.press(key)
      return 'pressed'
    },
    at: async ([x, y, how]) => {
      const ways = { right: { button: 'right' }, double: { clickCount: 2 } }
      await this.page.mouse.click(Number(x), Number(y), ways[how])
      return 'clicked'
    },
    drag: async ([x, y, toX, toY]) => {
      await this.page.mouse.move(Number(x), Number(y))
      await this.page.mouse.down()
      await this.page.mouse.move(Number(toX), Number(toY), { steps: 12 })
      await this.page.mouse.up()
      return 'dragged'
    },
    scroll: async ([x, y, by]) => {
      await this.page.mouse.move(Number(x), Number(y))
      await this.page.mouse.wheel(0, Number(by))
      return 'scrolled'
    },
    clipboard: () => this.app.evaluate(({ clipboard }) => clipboard.readText()),
    copy: async ([text = '']) => {
      await this.app.evaluate(({ clipboard }, value) => clipboard.writeText(value), text)
      return 'copied'
    },
    shot: async ([name = 'shot']) => {
      const label = name.replace(/[^\w-]+/g, '-')
      const file = join(this.shots, `${String(++this.shotCount).padStart(3, '0')}-${label}.png`)
      await this.page.screenshot({ path: file })
      return file
    },
    problems: () => this.problems.splice(0).join('\n') || 'none',
    quit: async () => {
      await this.close()
      return 'the app is closed; reopen starts it again'
    },
    reopen: async () => {
      if (this.app) return 'the app is already open'
      await this.start()
      return 'the app is open again'
    }
  }

  /** Runs one command. Commands on one desk take turns, as one pair of hands does. */
  run(tool, args) {
    const next = this.queue.then(async () => {
      const started = Date.now()
      let error = null
      try {
        if (!Object.hasOwn(this.tools, tool)) throw new Error(`unknown desk command "${tool}"`)
        if (!this.app && tool !== 'reopen') throw new Error('the app is closed; reopen it first')
        const result = await this.tools[tool](args)
        if (this.app && !['look', 'clipboard', 'problems', 'shot'].includes(tool)) {
          await this.page.waitForTimeout(SETTLE_MS)
          const path = join(this.timeline, `${started}.jpg`)
          // The picture is for a person to look back at; without one the action still happened.
          await this.page.screenshot({ path, type: 'jpeg', quality: 60 }).catch(() => {})
        }
        return result
      } catch (e) {
        // Playwright's message goes on to list every retry; the first lines say what went wrong.
        const message = stripVTControlCharacters(String(e?.message ?? e))
        error = message.split('\n').slice(0, 5).join('\n')
        throw new Error(error, { cause: e })
      } finally {
        const entry = { at: new Date(started).toISOString(), tool, args, error }
        await appendFile(this.log, `${JSON.stringify(entry)}\n`)
      }
    })
    this.queue = next.catch(() => {})
    return next
  }

  /**
   * What this copy holds, read for the checker and never offered as a desk command. Verifying a
   * capture records the result, as the app's own Verify button does.
   */
  async holds() {
    if (!this.app) return { name: this.person, error: 'the app is closed' }
    try {
      const held = await this.page.evaluate(async () => {
        const api = globalThis.birdbrain
        const cases = await api.cases.list()
        if (cases.length !== 1) return { error: `it holds ${cases.length} Cases, not one` }
        const caseId = cases[0].id
        const [captures, notes, manifest] = await Promise.all([
          api.captures.list(caseId),
          api.notes.list(caseId),
          api.manifest.snapshot(caseId)
        ])
        // A comment on a capture is the text of a pin. The app keeps each member's own apart.
        const comments = await Promise.all(
          captures.map(async ({ id: captureId }) => {
            const { pins, others } = await api.annotations.get(captureId)
            const all = [...pins, ...(others ?? []).flatMap((other) => other.pins)]
            return all.map(({ id, body }) => ({ id, body, captureId }))
          })
        )
        return {
          caseId,
          chain: manifest.chain,
          entries: manifest.entries.length,
          comments: comments.flat(),
          notes: notes.map(({ id, title, body, captureId }) => ({ id, title, body, captureId })),
          captures: await Promise.all(
            captures.map(async ({ id, title, url }) => ({
              id,
              title,
              url,
              tags: (await api.tags.getForCapture(id)).map((tag) => tag.name),
              status: (await api.captures.verify(id)).status
            }))
          )
        }
      })
      return { name: this.person, ...held }
    } catch (e) {
      return { name: this.person, error: String(e?.message ?? e) }
    }
  }
}
