import { v4 as uuid } from 'uuid'
import type { CreateTodoParams, UpdateTodoParams } from '@shared/ipc'
import type { Todo } from '@shared/types'
import { getDb } from '@main/services/db/core'

// The to-do list of a Case (#41): the Operator's own planning notes, and no evidence. The table
// stays on this computer. Nothing syncs it, archives it, exports it or signs it.

/** A write this module refuses. The handler passes the message and the code to the window. */
export class TodoRefusal extends Error {
  constructor(
    message: string,
    readonly code: 'EMPTY_TEXT' | 'NOT_FOUND'
  ) {
    super(message)
    this.name = 'TodoRefusal'
  }
}

const gone = (): TodoRefusal => new TodoRefusal('This to-do item no longer exists', 'NOT_FOUND')

function trimmed(text: string): string {
  const value = text.trim()
  if (!value) throw new TodoRefusal('A to-do item needs text', 'EMPTY_TEXT')
  return value
}

const COLUMNS = 'id, case_id AS caseId, text, created_at AS createdAt, completed_at AS completedAt'

/** Open items, then ticked ones, each newest last. Items of one millisecond keep their order. */
export function listTodos(caseId: string): Todo[] {
  return getDb()
    .prepare(
      `SELECT ${COLUMNS} FROM todos WHERE case_id = ?
        ORDER BY completed_at IS NOT NULL, created_at, rowid`
    )
    .all(caseId) as Todo[]
}

export function createTodo({ caseId, text }: CreateTodoParams): Todo {
  return getDb()
    .prepare(
      `INSERT INTO todos (id, case_id, text, created_at) VALUES (?, ?, ?, ?) RETURNING ${COLUMNS}`
    )
    .get(uuid(), caseId, trimmed(text), new Date().toISOString()) as Todo
}

/** Changes what `params` names. A tick of an item already ticked keeps its first time. */
export function updateTodo({ id, text, completed }: UpdateTodoParams): Todo {
  const item = getDb()
    .prepare(
      `UPDATE todos SET
         text = COALESCE(@text, text),
         completed_at = CASE @completed
           WHEN 1 THEN COALESCE(completed_at, @now)
           WHEN 0 THEN NULL
           ELSE completed_at
         END
       WHERE id = @id RETURNING ${COLUMNS}`
    )
    .get({
      id,
      text: text === undefined ? null : trimmed(text),
      completed: completed === undefined ? null : Number(completed),
      now: new Date().toISOString()
    }) as Todo | undefined
  if (!item) throw gone()
  return item
}

export function deleteTodo(id: string): void {
  if (getDb().prepare('DELETE FROM todos WHERE id = ?').run(id).changes === 0) throw gone()
}
