import type { CreateTodoParams, UpdateTodoParams } from '@shared/ipc'
import * as todoRepo from '@main/services/db/todoRepo'
import { IpcFailure } from '@main/ipcWrap'
import type { IpcHandlers } from '@main/ipc/handlers'

type TodoChannel = 'todos:list' | 'todos:create' | 'todos:update' | 'todos:delete'

const invalid = (): IpcFailure =>
  new IpcFailure('Invalid to-do item payload', 'INVALID_TODO_PAYLOAD')

const isOptional = (value: unknown, type: 'string' | 'boolean'): boolean =>
  value === undefined || typeof value === type

function sayingWhy<T>(write: () => T): T {
  try {
    return write()
  } catch (err) {
    if (err instanceof todoRepo.TodoRefusal) throw new IpcFailure(err.message, err.code)
    throw err
  }
}

export function todoHandlers(): IpcHandlers<TodoChannel> {
  return {
    'todos:list': (_, caseId) => {
      if (typeof caseId !== 'string') throw invalid()
      return todoRepo.listTodos(caseId)
    },
    'todos:create': (_, params) => {
      const p = params as Partial<CreateTodoParams> | null | undefined
      if (typeof p?.caseId !== 'string' || typeof p.text !== 'string') throw invalid()
      return sayingWhy(() => todoRepo.createTodo(params))
    },
    'todos:update': (_, params) => {
      const p = params as Partial<UpdateTodoParams> | null | undefined
      if (
        typeof p?.id !== 'string' ||
        !isOptional(p.text, 'string') ||
        !isOptional(p.completed, 'boolean') ||
        (p.text === undefined && p.completed === undefined)
      ) {
        throw invalid()
      }
      return sayingWhy(() => todoRepo.updateTodo(params))
    },
    'todos:delete': (_, id) => {
      if (typeof id !== 'string') throw invalid()
      sayingWhy(() => todoRepo.deleteTodo(id))
    }
  }
}
