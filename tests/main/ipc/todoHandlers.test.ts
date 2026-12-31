import { beforeEach, describe, expect, it, vi } from 'vitest'
import { IpcFailure } from '@main/ipcWrap'
import type { IpcCaller } from '@main/ipc/handlers'
import type { Todo } from '@shared/types'

const repo = vi.hoisted(() => ({
  listTodos: vi.fn(),
  createTodo: vi.fn(),
  updateTodo: vi.fn(),
  deleteTodo: vi.fn()
}))
vi.mock('@main/services/db/todoRepo', async (importActual) => ({
  ...(await importActual<typeof import('@main/services/db/todoRepo')>()),
  ...repo
}))

const { todoHandlers } = await import('@main/ipc/todoHandlers')
const { TodoRefusal } = await import('@main/services/db/todoRepo')

const caller: IpcCaller = { send: vi.fn() }
const ITEM: Todo = {
  id: 't1',
  caseId: 'c1',
  text: 'Call the registrar',
  createdAt: '2026-12-30T12:00:00.000Z',
  completedAt: null
}

/** What a call threw: its class, message and code. */
function refusal(call: () => unknown) {
  try {
    call()
  } catch (err) {
    expect(err).toBeInstanceOf(IpcFailure)
    return { message: (err as IpcFailure).message, code: (err as IpcFailure).code }
  }
  return 'did not refuse'
}

describe('todoHandlers', () => {
  const handlers = todoHandlers()

  beforeEach(() => {
    vi.resetAllMocks()
  })

  it('answers each channel from the repository', () => {
    repo.listTodos.mockReturnValue([ITEM])
    repo.createTodo.mockReturnValue(ITEM)
    repo.updateTodo.mockReturnValue(ITEM)

    expect(handlers['todos:list'](caller, 'c1')).toEqual([ITEM])
    expect(repo.listTodos).toHaveBeenCalledWith('c1')
    expect(handlers['todos:create'](caller, { caseId: 'c1', text: 'Call' })).toBe(ITEM)
    expect(repo.createTodo).toHaveBeenCalledWith({ caseId: 'c1', text: 'Call' })
    expect(handlers['todos:update'](caller, { id: 't1', completed: false })).toBe(ITEM)
    expect(repo.updateTodo).toHaveBeenCalledWith({ id: 't1', completed: false })
    handlers['todos:delete'](caller, 't1')
    expect(repo.deleteTodo).toHaveBeenCalledWith('t1')
  })

  it('passes on a refusal of the repository with its message and code', () => {
    const empty = { message: 'A to-do item needs text', code: 'EMPTY_TEXT' } as const
    const gone = { message: 'This to-do item no longer exists', code: 'NOT_FOUND' } as const
    const refuse = (of: typeof empty | typeof gone) => () => {
      throw new TodoRefusal(of.message, of.code)
    }
    repo.createTodo.mockImplementation(refuse(empty))
    repo.updateTodo.mockImplementation(refuse(gone))
    repo.deleteTodo.mockImplementation(refuse(gone))

    expect(refusal(() => handlers['todos:create'](caller, { caseId: 'c1', text: '' }))).toEqual(
      empty
    )
    expect(refusal(() => handlers['todos:update'](caller, { id: 't1', text: 'x' }))).toEqual(gone)
    expect(refusal(() => handlers['todos:delete'](caller, 't1'))).toEqual(gone)
  })

  it('lets any other failure through as it was thrown', () => {
    const locked = new Error('database is locked')
    repo.updateTodo.mockImplementation(() => {
      throw locked
    })
    expect(() => handlers['todos:update'](caller, { id: 't1', text: 'x' })).toThrow(locked)
  })

  it('refuses a payload of the wrong shape before it reaches the repository', () => {
    const invalid = { message: 'Invalid to-do item payload', code: 'INVALID_TODO_PAYLOAD' }
    const calls: Array<() => unknown> = [
      () => handlers['todos:list'](caller, undefined as never),
      () => handlers['todos:create'](caller, undefined as never),
      () => handlers['todos:create'](caller, { caseId: 'c1' } as never),
      () => handlers['todos:create'](caller, { text: 'Call' } as never),
      () => handlers['todos:update'](caller, { text: 'Call' } as never),
      () => handlers['todos:update'](caller, { id: 't1', text: 7 } as never),
      () => handlers['todos:update'](caller, { id: 't1', completed: 'yes' } as never),
      // Nothing to change: an answer would read as a write that was done.
      () => handlers['todos:update'](caller, { id: 't1' }),
      () => handlers['todos:delete'](caller, undefined as never)
    ]
    for (const call of calls) expect(refusal(call)).toEqual(invalid)
    for (const method of Object.values(repo)) expect(method).not.toHaveBeenCalled()
  })
})
