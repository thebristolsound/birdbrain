// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { screen } from '@testing-library/react'
import { WINDOW_CONTROLS_RIGHT_PROPERTY } from '@renderer/lib/windowControls'
import { fakeBridge } from './fakeBridge'
import { stubMatchMedia } from '../components/matchMediaStub'

describe('the recovery page (recovery.html)', () => {
  it('renders the recovery window into its root, in the system theme', async () => {
    document.body.innerHTML = '<div id="root"></div>'
    stubMatchMedia(true)
    fakeBridge({
      dbRecovery: {
        state: vi.fn(async () => ({
          databasePath: '~/birdbrain.db',
          snapshots: [],
          copiesFolderExists: false
        }))
      }
    })
    await import('@renderer/recovery')
    expect(await screen.findByText('Birdbrain could not read its database')).toBeTruthy()
    expect(document.documentElement.classList.contains('dark')).toBe(true)
    expect(document.documentElement.style.getPropertyValue(WINDOW_CONTROLS_RIGHT_PROPERTY)).toBe(
      '0px'
    )
  })
})
