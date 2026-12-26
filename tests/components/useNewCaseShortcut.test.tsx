// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider
} from '@tanstack/react-router'
import { validateNewCaseSearch } from '@renderer/components/dashboard/cases/NewCaseWizard'
import { useNewCaseShortcut } from '@renderer/hooks/useNewCaseShortcut'
import { useAppStore } from '@renderer/stores/appStore'

const CASE_OVERVIEW = '/cases/case-1/overview'

function Root() {
  useNewCaseShortcut()
  return (
    <>
      <input data-testid="text-input" />
      <input data-testid="checkbox" type="checkbox" />
      <textarea data-testid="textarea" />
      <select data-testid="select" />
      <div contentEditable suppressContentEditableWarning>
        <p data-testid="editor-text">Draft</p>
        <span contentEditable={false} data-testid="editor-chip">
          Mention
        </span>
      </div>
      <Outlet />
    </>
  )
}

async function mountAt(path: string) {
  const root = createRootRoute({ component: Root })
  const dashboard = createRoute({
    getParentRoute: () => root,
    path: '/',
    component: () => <div data-testid="page" />
  })
  const overview = createRoute({
    getParentRoute: () => root,
    path: '/cases/$caseId/overview',
    component: () => <div data-testid="page" />
  })
  const newCase = createRoute({
    getParentRoute: () => root,
    path: '/cases/new',
    validateSearch: validateNewCaseSearch,
    component: () => <div data-testid="page" />
  })
  const router = createRouter({
    routeTree: root.addChildren([dashboard, overview, newCase]),
    history: createMemoryHistory({ initialEntries: [path] })
  })
  const view = render(<RouterProvider router={router} />)
  await screen.findByTestId('page')
  return { router, unmount: view.unmount }
}

type Router = Awaited<ReturnType<typeof mountAt>>['router']

async function press(init: KeyboardEventInit = {}, target: Element = document.body) {
  const event = new KeyboardEvent('keydown', {
    key: 'n',
    ctrlKey: true,
    bubbles: true,
    cancelable: true,
    ...init
  })
  await act(async () => {
    target.dispatchEvent(event)
  })
  return event
}

async function expectNavigates(router: Router, init: KeyboardEventInit = {}, target?: Element) {
  const event = await press(init, target)
  await waitFor(() => expect(router.state.location.pathname).toBe('/cases/new'))
  expect(event.defaultPrevented).toBe(true)
}

// The handler decides synchronously, so an ignored chord also leaves the event's default alone.
async function expectIgnored(router: Router, init: KeyboardEventInit = {}, target?: Element) {
  const before = router.state.location.href
  const event = await press(init, target)
  expect(event.defaultPrevented).toBe(false)
  expect(router.state.location.href).toBe(before)
}

beforeEach(() => {
  useAppStore.setState({ openDialogCount: 0, commandPaletteOpen: false })
})

afterEach(() => {
  cleanup()
  document.querySelectorAll('[data-selection-escape-guard]').forEach((el) => el.remove())
  useAppStore.setState({ openDialogCount: 0, commandPaletteOpen: false })
})

describe('useNewCaseShortcut', () => {
  describe.each([
    ['the dashboard', '/'],
    ['inside a Case', CASE_OVERVIEW]
  ])('from %s', (_where, path) => {
    it.each<[string, KeyboardEventInit]>([
      ['Ctrl+N', { ctrlKey: true, key: 'n' }],
      ['Cmd+N', { ctrlKey: false, metaKey: true, key: 'n' }],
      ['Ctrl+N with Caps Lock on', { ctrlKey: true, key: 'N' }],
      ['Cmd+N with Caps Lock on', { ctrlKey: false, metaKey: true, key: 'N' }]
    ])('%s opens the new-case route', async (_chord, init) => {
      const { router } = await mountAt(path)
      await expectNavigates(router, init)
    })
  })

  it.each<[string, KeyboardEventInit]>([
    ['N alone', { ctrlKey: false }],
    ['another key', { key: 'm' }],
    ['a held key', { repeat: true }],
    ['Ctrl+Shift+N', { shiftKey: true, key: 'N' }],
    ['Ctrl+Alt+N', { altKey: true }],
    ['AltGr reported without Alt', { modifierAltGraph: true }]
  ])('ignores %s', async (_chord, init) => {
    const { router } = await mountAt('/')
    await expectIgnored(router, init)
  })

  it('ignores an event another handler already took', async () => {
    const { router } = await mountAt('/')
    const take = (e: Event) => e.preventDefault()
    document.body.addEventListener('keydown', take)
    try {
      await press()
    } finally {
      document.body.removeEventListener('keydown', take)
    }
    expect(router.state.location.pathname).toBe('/')
  })

  it.each(['text-input', 'textarea', 'select', 'editor-text', 'editor-chip'])(
    'ignores the chord while focus is in the %s',
    async (testId) => {
      const { router } = await mountAt(CASE_OVERVIEW)
      await expectIgnored(router, {}, screen.getByTestId(testId))
    }
  )

  it('works while a checkbox has the focus, since nothing is being typed', async () => {
    const { router } = await mountAt(CASE_OVERVIEW)
    await expectNavigates(router, {}, screen.getByTestId('checkbox'))
  })

  it('ignores the chord while a dialog is open, and works once it closes', async () => {
    const { router } = await mountAt('/')
    act(() => useAppStore.setState({ openDialogCount: 1 }))
    await expectIgnored(router)
    act(() => useAppStore.setState({ openDialogCount: 0 }))
    await expectNavigates(router)
  })

  it('ignores the chord while the command palette is open, and works once it closes', async () => {
    const { router } = await mountAt('/')
    act(() => useAppStore.setState({ commandPaletteOpen: true }))
    await expectIgnored(router)
    act(() => useAppStore.setState({ commandPaletteOpen: false }))
    await expectNavigates(router)
  })

  it('ignores the chord while a guarded menu is open, and works once it closes', async () => {
    const { router } = await mountAt('/')
    const menu = document.createElement('div')
    menu.setAttribute('data-selection-escape-guard', '')
    document.body.append(menu)
    await expectIgnored(router)
    menu.remove()
    await expectNavigates(router)
  })

  it.each(['blank', 'join'])('leaves the wizard on its %s step', async (step) => {
    const { router } = await mountAt(`/cases/new?${step}=true`)
    const { href, state } = router.state.location
    await press()
    expect(router.state.location.href).toBe(href)
    expect(router.state.location.search).toMatchObject({ [step]: true })
    // The same history entry, so Back still leaves the wizard.
    expect(router.state.location.state.__TSR_index).toBe(state.__TSR_index)
  })

  it('stops listening once unmounted', async () => {
    const { router, unmount } = await mountAt('/')
    unmount()
    await expectIgnored(router)
  })
})
