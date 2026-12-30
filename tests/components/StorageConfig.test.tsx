// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { Mock } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { useState } from 'react'
import type { ReactNode } from 'react'
import type { BirdbrainSettings } from '@shared/types'

// Strips the animation-only props (they are not valid DOM attributes) and
// forwards the rest — Button renders through motion.button, so dropping props
// here would silently drop its onClick.
vi.mock('motion/react', async () => {
  const React = await import('react')
  const motion = new Proxy(
    {},
    {
      get: (_, tag: string) =>
        React.forwardRef<HTMLElement, Record<string, unknown> & { children?: ReactNode }>(
          ({ children, ...props }, ref) => {
            const {
              initial,
              animate,
              exit,
              transition,
              whileTap,
              whileHover,
              layout,
              ...domProps
            } = props
            void initial
            void animate
            void exit
            void transition
            void whileTap
            void whileHover
            void layout
            // forwardRef wraps P in PropsWithoutRef, which collapses an index-signature
            // props type through Omit and widens children to unknown. Narrow it back.
            return React.createElement(tag, { ...domProps, ref }, children as ReactNode)
          }
        )
    }
  )
  return { motion, AnimatePresence: ({ children }: { children: ReactNode }) => children }
})

import { StorageConfig } from '@renderer/components/settings/StorageConfig'
import { fakeBridge } from '../renderer/fakeBridge'

const RESTART_NOTICE = /restart birdbrain now/i
// The main process saves a folder only when every Case folder is in it (#2338), and compares
// again at the restart, because what is captured in between still goes to the folder in use.
const NOTICE_TEXT =
  'After a restart: /home/tester/NewRoot' +
  'Restart Birdbrain now to use it. Birdbrain compares the folders again as it starts, and keeps ' +
  'the old one if a Case has changed since.'
const FAILURE = /couldn't update the storage location/i

// StorageConfig reads only storagePath (non-empty so Reset renders), but the
// fixture is complete and checked with `satisfies` rather than cast, so a new
// required field on BirdbrainSettings fails here instead of hiding.
const settings = {
  captureScreenshots: true,
  dedupeWindowSeconds: 5,
  ignoredUrlPatterns: [],
  storagePath: '/home/tester/Birdbrain',
  pendingStoragePath: '',
  theme: 'light',
  reduceMotion: false,
  density: 'compact',
  operatorName: '',
  operatorRole: '',
  operatorOrganization: '',
  tsaUrl: 'http://tsa.example.test',
  tsaEnabled: true,
  autoCaptureMode: 'notify',
  lastActiveCaseId: null,
  lastActiveSection: 'overview',
  hasCompletedOnboarding: true,
  detailsPanelCollapsed: false,
  custodySectionOpen: false,
  tooltipsSeen: {},
  onboardingChapters: {},
  isFreshInstall: false,
  demoCaseSeeded: false,
  launchedBrowserExecutable: '',
  launchedBrowserVersions: {},
  releaseChannel: 'stable',
  autoCheckForUpdates: false,
  egress: { kind: 'direct' },
  sharingRelayUrl: '',
  vpnWarningMutedNetworks: []
} satisfies BirdbrainSettings

let chooseStoragePath: ReturnType<typeof vi.fn>
let onUpdate: Mock<(partial: Partial<BirdbrainSettings>) => Promise<void>>

beforeEach(() => {
  chooseStoragePath = vi.fn(async () => '/home/tester/NewRoot')
  onUpdate = vi.fn(async () => {})
  fakeBridge({ settings: { chooseStoragePath } })
})

afterEach(() => {
  cleanup()
})

function renderConfig(initial: Partial<BirdbrainSettings> = {}) {
  // Settings come back through the props, as they do from the settings query.
  function Host() {
    const [current, setCurrent] = useState<BirdbrainSettings>({ ...settings, ...initial })
    const update = async (partial: Partial<BirdbrainSettings>) => {
      await onUpdate(partial)
      setCurrent({ ...current, pendingStoragePath: '/home/tester/NewRoot' })
    }
    return <StorageConfig settings={current} onUpdate={update} />
  }
  return render(<Host />)
}

describe('StorageConfig failure surfacing', () => {
  it('surfaces a rejected persist from Browse and withholds the restart notice', async () => {
    onUpdate.mockRejectedValue(new Error('EACCES: permission denied'))
    renderConfig()

    fireEvent.click(screen.getByText('Browse...'))

    expect(await screen.findByText(FAILURE)).toBeTruthy()
    expect(onUpdate).toHaveBeenCalledWith({ storagePath: '/home/tester/NewRoot' })
    // The write never persisted, so a restart notice would advertise a change
    // that did not happen.
    expect(screen.queryByText(RESTART_NOTICE)).toBeNull()
  })

  it('surfaces a rejected persist from Reset and withholds the restart notice', async () => {
    onUpdate.mockRejectedValue(new Error('disk I/O error'))
    renderConfig()

    fireEvent.click(screen.getByText('Reset'))

    expect(await screen.findByText(FAILURE)).toBeTruthy()
    expect(onUpdate).toHaveBeenCalledWith({ storagePath: '' })
    expect(screen.queryByText(RESTART_NOTICE)).toBeNull()
  })

  it('gives each Case of a refusal its own line, with no restart notice', async () => {
    const cases = ['Harbour (a1): not in the new folder', 'Quarry (b2): page.mhtml is missing']
    onUpdate.mockRejectedValue(
      new Error(['The new folder does not hold every Case folder.', ...cases].join('\n'))
    )
    renderConfig()

    fireEvent.click(screen.getByText('Browse...'))

    const alert = await screen.findByRole('alert')
    expect([...alert.children].map((line) => line.textContent)).toEqual([
      "Couldn't update the storage location.",
      'The new folder does not hold every Case folder.',
      ...cases
    ])
    expect(screen.queryByText(RESTART_NOTICE)).toBeNull()
  })

  it('surfaces a rejected folder dialog without attempting a write', async () => {
    chooseStoragePath.mockRejectedValue(new Error('dialog host gone'))
    renderConfig()

    fireEvent.click(screen.getByText('Browse...'))

    expect(await screen.findByText(FAILURE)).toBeTruthy()
    expect(onUpdate).not.toHaveBeenCalled()
    expect(screen.queryByText(RESTART_NOTICE)).toBeNull()
  })

  it('stays silent when the folder dialog is cancelled', async () => {
    // null is the dialog's cancel signal, not an error — no message, no write.
    chooseStoragePath.mockResolvedValue(null)
    renderConfig()

    fireEvent.click(screen.getByText('Browse...'))

    await waitFor(() => expect(chooseStoragePath).toHaveBeenCalledOnce())
    expect(onUpdate).not.toHaveBeenCalled()
    expect(screen.queryByText(FAILURE)).toBeNull()
    expect(screen.queryByText(RESTART_NOTICE)).toBeNull()
  })

  it('shows the restart notice after a successful save and clears a prior failure', async () => {
    onUpdate.mockRejectedValueOnce(new Error('EACCES: permission denied'))
    renderConfig()

    fireEvent.click(screen.getByText('Browse...'))
    expect(await screen.findByText(FAILURE)).toBeTruthy()

    fireEvent.click(screen.getByText('Browse...'))

    const notice = (await screen.findByText(RESTART_NOTICE)).parentElement!
    expect(notice.textContent).toBe(NOTICE_TEXT)
    // The notice has no icon, so its text carries the warning colour itself.
    expect(notice.className).toContain('text-warning-fg')
    expect(screen.queryByText(FAILURE)).toBeNull()
  })

  it('shows the same notice after a successful Reset', async () => {
    renderConfig()

    fireEvent.click(screen.getByText('Reset'))

    const notice = (await screen.findByText(RESTART_NOTICE)).parentElement!
    expect(onUpdate).toHaveBeenCalledWith({ storagePath: '' })
    expect(notice.textContent).toBe(NOTICE_TEXT)
    expect(screen.queryByText(FAILURE)).toBeNull()
  })

  it('shows the folder in use and the one that waits, before any click', () => {
    renderConfig({ pendingStoragePath: '/home/tester/NewRoot' })
    expect(screen.getByText('/home/tester/Birdbrain')).toBeTruthy()
    expect(screen.getByText('/home/tester/NewRoot')).toBeTruthy()
  })

  it('offers Reset while a change waits with the default folder in use', () => {
    renderConfig({ storagePath: '', pendingStoragePath: '/home/tester/NewRoot' })
    expect(screen.getByText('Reset')).toBeTruthy()
  })
})
