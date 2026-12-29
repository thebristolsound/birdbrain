// The random walk: what each copy does at each step, and what the model records of it.

const TAG_NAMES = ['suspect', 'alias', 'money']

// Repeats set how often each action is picked. Syncs are frequent so that writes land on every
// side of one.
const PICKS = [
  ...['capture', 'capture', 'deleteCapture'],
  ...['note', 'note', 'note', 'editNote', 'editNote', 'deleteNote'],
  ...['tag', 'tag', 'pin', 'pin'],
  ...['sync', 'sync', 'sync']
]

const SKIPPED = Symbol('skipped')

/**
 * @param {object} options
 * @param {string} options.caseId
 * @param {() => number} options.random
 * @param {(entry: object) => void} options.record called once per action, in the order they end
 */
export function createWalk({ caseId, random, record }) {
  let serial = 0
  const pick = (items) => items[Math.floor(random() * items.length)]
  // A member changes only its own rows (docs/specs/2026-09-19-collaborative-cases-design.md,
  // decision 9), so edits and deletes choose from what the acting copy wrote.
  const own = (rows, copy) => [...rows].filter(([, row]) => row.by === copy.code)
  const heldCapture = async (copy) => pick(await copy.api('captures.list', caseId))

  // The app also syncs by itself, so another member's deletion can take the Capture away between
  // the choice and the write. Refusing that write is right; refusing any other is a problem.
  async function onCapture(copy, capture, write) {
    try {
      return await write()
    } catch (error) {
      const held = await copy.api('captures.list', caseId)
      if (held.some(({ id }) => id === capture.id)) throw error
      return SKIPPED
    }
  }

  const actions = {
    async capture(copy, model) {
      const slug = `${copy.code}-page-${++serial}`
      const id = await copy.capture(caseId, slug)
      model.captures.set(id, { slug, by: copy.code })
      return slug
    },
    async deleteCapture(copy, model) {
      const mine = own(model.captures, copy)
      if (mine.length < 3) return SKIPPED
      const [id, { slug }] = pick(mine)
      await copy.api('captures.delete', id)
      model.captures.delete(id)
      return slug
    },
    async note(copy, model) {
      const number = ++serial
      const title = `${copy.code} note ${number}`
      const body = `body ${number}`
      const capture = random() < 0.5 ? await heldCapture(copy) : undefined
      const fields = { caseId, title, body, ...(capture ? { captureId: capture.id } : {}) }
      const create = () => copy.api('notes.create', fields)
      const note = capture ? await onCapture(copy, capture, create) : await create()
      if (note === SKIPPED) return SKIPPED
      model.notes.set(note.id, { title, body, captureId: capture?.id, by: copy.code })
      return title
    },
    async editNote(copy, model) {
      const mine = own(model.notes, copy)
      if (mine.length === 0) return SKIPPED
      const [id, { title }] = pick(mine)
      const body = `edited ${++serial} é漢 "quotes"`
      await copy.api('notes.update', { id, body })
      model.notes.get(id).body = body
      return `${title}: ${body}`
    },
    async deleteNote(copy, model) {
      const mine = own(model.notes, copy)
      if (mine.length < 2) return SKIPPED
      const [id, { title }] = pick(mine)
      await copy.api('notes.delete', id)
      model.notes.delete(id)
      return title
    },
    async tag(copy, model) {
      const capture = await heldCapture(copy)
      if (!capture) return SKIPPED
      const name = pick(TAG_NAMES)
      const { id: tagId } = await copy.api('tags.findOrCreate', { name })
      const added = await onCapture(copy, capture, () =>
        copy.api('tags.addToCapture', { captureId: capture.id, tagId })
      )
      if (added === SKIPPED) return SKIPPED
      if (!model.tags.has(capture.id)) model.tags.set(capture.id, new Set())
      model.tags.get(capture.id).add(name)
      return `${name} on ${capture.title}`
    },
    async pin(copy, model) {
      const capture = await heldCapture(copy)
      if (!capture) return SKIPPED
      const body = `${copy.code} pin ${++serial}`
      const pin = await onCapture(copy, capture, () =>
        copy.api('annotations.upsertPin', { captureId: capture.id, body })
      )
      if (pin === SKIPPED) return SKIPPED
      model.pins.set(pin.id, { captureId: capture.id, body, by: copy.code })
      return `${body} on ${capture.title}`
    },
    async sync(copy) {
      await copy.api('sharing.syncNow', caseId)
    }
  }

  async function act(copy, model, action) {
    try {
      const detail = await actions[action](copy, model)
      record({
        copy: copy.code,
        action,
        detail: detail === SKIPPED ? undefined : detail,
        outcome: detail === SKIPPED ? 'skipped' : 'done'
      })
    } catch (error) {
      record({
        copy: copy.code,
        action,
        outcome: 'refused',
        detail: String(error.message ?? error)
      })
    }
  }

  // The victim is ended mid-sync, a moment picked anew each time (a sync takes about 200 ms). What the sync itself reports is
  // moot, since the process that ran it is gone. Its earlier writes are all in the model: the app
  // accepted them, so they have to survive.
  async function kill(copy) {
    // Recorded first, so a copy that does not start again still has the kill in its history.
    record({ copy: copy.code, action: 'kill', outcome: 'done' })
    const syncing = copy.api('sharing.syncNow', caseId).catch(() => {})
    await copy.killAndRestart(Math.floor(random() * 200))
    await syncing
  }

  /**
   * One step: every copy acts at the same moment. With chance `killChance` one of them is killed
   * and started again instead, while the others act.
   */
  async function step(copies, modelOf, killChance) {
    const victim = random() < killChance ? pick(copies) : undefined
    const plan = copies.map((copy) => [copy, pick(PICKS)])
    await Promise.all(
      plan.map(([copy, action]) =>
        copy === victim ? kill(copy) : act(copy, modelOf(copy), action)
      )
    )
  }

  return { act, step }
}
