// @vitest-environment jsdom
// #631: the dashboard card adds one advisory under the connected row when the connected
// extension is another copy than the one this app bundles, worded for either direction.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { ExtensionBanner } from '@renderer/components/dashboard/ExtensionBanner'
import { fakeBridge } from '../renderer/fakeBridge'
import { stubMatchMedia } from './matchMediaStub'

const openFolder = vi.fn()
beforeEach(() => {
  stubMatchMedia()
  openFolder.mockReset()
  fakeBridge({ extension: { openFolder } })
})
afterEach(cleanup)

const ADVICE =
  "The extension's version does not match this app. Reload it at chrome://extensions. If the " +
  'versions still differ, load the extension folder below, then remove any other Birdbrain entry.'

it('says the versions differ, names both, and links the extension folder', async () => {
  render(<ExtensionBanner connected versions={{ version: '0.9.2', appVersion: '0.9.4' }} />)
  expect(screen.getByText('Browser Extension Connected')).toBeTruthy()
  const advice = screen.getByTestId('extension-version-advice')
  expect(advice.textContent).toContain(ADVICE)
  expect(within(advice).getByText('chrome://extensions').className).toContain('font-mono')
  expect(within(advice).getByText('Extension 0.9.2 · this app 0.9.4')).toBeTruthy()
  fireEvent.click(within(advice).getByRole('button', { name: 'Open extension folder' }))
  expect(openFolder).toHaveBeenCalledOnce()
})

it('says when the extension reported no version', () => {
  render(<ExtensionBanner connected versions={{ version: null, appVersion: '0.9.4' }} />)
  const advice = screen.getByTestId('extension-version-advice')
  expect(advice.textContent).toContain(ADVICE)
  expect(within(advice).getByText('Extension version not reported · this app 0.9.4')).toBeTruthy()
})

it('shows a folder that would not open under the advice', async () => {
  openFolder.mockRejectedValue(new Error('not found'))
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  render(<ExtensionBanner connected versions={{ version: '0.9.2', appVersion: '0.9.4' }} />)
  fireEvent.click(screen.getByRole('button', { name: 'Open extension folder' }))
  const alert = await screen.findByRole('alert')
  expect(screen.getByTestId('extension-version-advice').contains(alert)).toBe(true)
  log.mockRestore()
})

it.each([
  ['matching versions', true, { version: '0.9.4', appVersion: '0.9.4' }],
  ['no versions yet', true, null],
  ['an extension that is not connected', false, { version: '0.9.2', appVersion: '0.9.4' }]
])('adds no advice for %s', (_, connected, versions) => {
  render(<ExtensionBanner connected={connected} versions={versions} />)
  expect(screen.queryByTestId('extension-version-advice')).toBeNull()
})
