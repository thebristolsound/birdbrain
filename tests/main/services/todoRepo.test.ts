import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { closeDatabase, getDb, initDatabase } from '@main/services/db/core'
import { createCase, deleteCase } from '@main/services/db/caseRepo'
import {
  createTodo,
  deleteTodo,
  listTodos,
  TodoRefusal,
  updateTodo
} from '@main/services/db/todoRepo'

const NOON = '2026-12-30T12:00:00.000Z'
const LATER = '2026-12-30T13:00:00.000Z'
const LATEST = '2026-12-30T14:00:00.000Z'

const EMPTY = new TodoRefusal('A to-do item needs text', 'EMPTY_TEXT')
const GONE = new TodoRefusal('This to-do item no longer exists', 'NOT_FOUND')

describe('todoRepo', () => {
  let root: string
  let caseId: string

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(NOON) })
    root = mkdtempSync(join(tmpdir(), 'bb-todos-'))
    await initDatabase(join(root, 'birdbrain.db'))
    caseId = createCase({ name: 'Harbor' }).id
  })

  afterEach(() => {
    closeDatabase()
    rmSync(root, { recursive: true, force: true })
    vi.useRealTimers()
  })

  const add = (text: string, inCase = caseId) => createTodo({ caseId: inCase, text })
  const texts = (inCase = caseId) => listTodos(inCase).map(({ text }) => text)

  it('adds an open item with its text trimmed', () => {
    const item = add('  Call the registrar \n')
    expect(item).toEqual({
      id: expect.any(String),
      caseId,
      text: 'Call the registrar',
      createdAt: NOON,
      completedAt: null
    })
    expect(listTodos(caseId)).toEqual([item])
  })

  it('refuses an empty text on add and on edit, and stores nothing', () => {
    expect(() => add(' \t ')).toThrow(EMPTY)
    expect(listTodos(caseId)).toEqual([])

    const item = add('Call the registrar')
    expect(() => updateTodo({ id: item.id, text: '   ', completed: true })).toThrow(EMPTY)
    expect(listTodos(caseId)).toEqual([item])
  })

  it('refuses an item for a Case that does not exist', () => {
    expect(() => add('Call the registrar', 'no-such-case')).toThrow(/FOREIGN KEY/)
  })

  it('edits the text alone, trimmed', () => {
    const { id } = add('Call the registrar')
    updateTodo({ id, completed: true })
    vi.setSystemTime(new Date(LATER))
    expect(updateTodo({ id, text: ' Write to the registrar ' })).toEqual({
      id,
      caseId,
      text: 'Write to the registrar',
      createdAt: NOON,
      completedAt: NOON
    })
  })

  it('stores the time of the tick, keeps it on a second tick, and clears it on an untick', () => {
    const { id } = add('Call the registrar')
    const other = add('Check the mooring')

    vi.setSystemTime(new Date(LATER))
    expect(updateTodo({ id, completed: true }).completedAt).toBe(LATER)
    vi.setSystemTime(new Date(LATEST))
    expect(updateTodo({ id, completed: true }).completedAt).toBe(LATER)
    expect(updateTodo({ id, completed: false }).completedAt).toBeNull()
    expect(updateTodo({ id, completed: false }).completedAt).toBeNull()
    expect(updateTodo({ id, completed: true }).completedAt).toBe(LATEST)

    expect(listTodos(caseId)).toContainEqual(other)
  })

  it('deletes one item and leaves the others', () => {
    const first = add('First')
    add('Second')
    deleteTodo(first.id)
    expect(texts()).toEqual(['Second'])
  })

  it('refuses to edit, tick or delete an item that is gone', () => {
    const { id } = add('Call the registrar')
    deleteTodo(id)
    expect(() => updateTodo({ id, text: 'Write to the registrar' })).toThrow(GONE)
    expect(() => updateTodo({ id, completed: true })).toThrow(GONE)
    expect(() => deleteTodo(id)).toThrow(GONE)
    expect(listTodos(caseId)).toEqual([])
  })

  it('lists open items before ticked ones, each group newest last', () => {
    // The first four are added in one millisecond, so their time does not order them.
    const [a, b] = ['A', 'B', 'C', 'D'].map((text) => add(text))
    vi.setSystemTime(new Date(LATER))
    add('E')
    // B is ticked before A, so an order by the time of the tick would list it first.
    updateTodo({ id: b.id, completed: true })
    vi.setSystemTime(new Date(LATEST))
    updateTodo({ id: a.id, completed: true })
    expect(texts()).toEqual(['C', 'D', 'E', 'A', 'B'])
    expect(texts()).toEqual(texts())

    updateTodo({ id: a.id, completed: false })
    expect(texts()).toEqual(['A', 'C', 'D', 'E', 'B'])
  })

  it('keeps the items of each Case apart, and deletes them with their Case', () => {
    const other = createCase({ name: 'Quay' }).id
    add('In the first')
    add('In the other', other)
    expect(texts()).toEqual(['In the first'])
    expect(texts(other)).toEqual(['In the other'])

    deleteCase(caseId)
    expect(getDb().prepare('SELECT text FROM todos').pluck().all()).toEqual(['In the other'])
  })
})
