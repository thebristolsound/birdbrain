import { queryOptions, useMutation, useQueryClient } from '@tanstack/react-query'
import type { CreateTodoParams, UpdateTodoParams } from '@shared/ipc'
import { queryKeys } from '@renderer/lib/api/keys'
import { birdbrain } from '@renderer/lib/birdbrain'

export const todosQueryOptions = (caseId: string) =>
  queryOptions({
    queryKey: queryKeys.todos(caseId),
    queryFn: () => birdbrain.todos.list(caseId),
    enabled: !!caseId
  })

/**
 * The writes to one item, or to the list. Each one is pending until the list is read again, so a
 * row never shows its old state between the two. A write that failed reads the list too, which
 * drops an item that is gone.
 */
export function useTodosMutations(caseId: string) {
  const queryClient = useQueryClient()
  const onSettled = () => queryClient.invalidateQueries({ queryKey: queryKeys.todos(caseId) })

  const create = useMutation({
    mutationFn: (params: CreateTodoParams) => birdbrain.todos.create(params),
    onSettled,
    meta: { action: 'add the to-do item' }
  })
  const edit = useMutation({
    mutationFn: (params: UpdateTodoParams) => birdbrain.todos.update(params),
    onSettled,
    meta: { action: 'save the to-do item' }
  })
  // Apart from `edit`, because a click on the box while the text is being edited sends both.
  const tick = useMutation({
    mutationFn: (params: { id: string; completed: boolean }) => birdbrain.todos.update(params),
    onSettled,
    meta: { action: 'save the to-do item' }
  })
  const remove = useMutation({
    mutationFn: (id: string) => birdbrain.todos.delete(id),
    onSettled,
    meta: { action: 'delete the to-do item' }
  })

  return { create, edit, tick, remove }
}
