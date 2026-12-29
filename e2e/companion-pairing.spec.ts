import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { APIRequestContext, Page } from '@playwright/test'
import { COMPANION_EXTENSION_ID } from '@shared/constants'
import { PAIRING_ROUTES } from '@shared/companionPairing'
import {
  openCompanionSession,
  pairCompanion,
  type AppSide
} from '../tests/helpers/companionPairing'
import { test, expect } from './fixtures/electronApp'
import { CAPTURE_SERVER_BASE_URL } from './fixtures/seed'

// The built app paired from its own Settings screen (#2379), with the extension's half of the
// exchange made here over the real port. The extension's own half is covered against the same
// service in tests/extension/pairing.test.ts.

const { version: packageVersion } = JSON.parse(
  readFileSync(join(__dirname, '../package.json'), 'utf8')
) as { version: string }

const status = (version: string) =>
  `${CAPTURE_SERVER_BASE_URL}/api/status?includeCases=0&extensionVersion=${encodeURIComponent(version)}`

function overHttp(request: APIRequestContext): AppSide {
  const post =
    <A>(path: string) =>
    async (data: unknown): Promise<A | null> => {
      const res = await request.post(`${CAPTURE_SERVER_BASE_URL}${path}`, {
        headers: { Origin: `chrome-extension://${COMPANION_EXTENSION_ID}` },
        data
      })
      return res.ok() ? ((await res.json()) as A) : null
    }
  return {
    start: post(PAIRING_ROUTES.start),
    finish: post(PAIRING_ROUTES.finish),
    openSession: post(PAIRING_ROUTES.session)
  }
}

async function openBrowserExtensionSettings(page: Page): Promise<void> {
  await page.evaluate(() => {
    window.location.hash = '/settings'
  })
  await page.getByRole('tab', { name: 'Browser extension' }).click()
}

test('a browser pairs with the code in Settings, connects, and is cut off when removed', async ({
  electronApp,
  page,
  request
}) => {
  await openBrowserExtensionSettings(page)
  await page.getByRole('button', { name: 'Show a code' }).click()
  const digits = (await page.getByTestId('pairing-code').innerText()).replace(/\D/g, '')

  const app = overHttp(request)
  const companion = await pairCompanion(app, digits, 'Chrome')
  if (!companion) throw new Error('The app refused the code it shows')
  await expect(page.getByText(/^Used .+ by Chrome$/)).toBeVisible()
  await expect(page.getByTestId('pairing-code')).toHaveCount(0)

  const headers = { 'X-Birdbrain-Token': (await openCompanionSession(app, companion)) ?? '' }
  const check = async (version: string) =>
    (await (await request.get(status(version), { headers })).json()).paired

  // #631: the main process fills the connection event with the version the extension reported on
  // its status check and the app's own version. Its entry file is outside the unit runner, so this
  // drives the built app: a wrong value there would make every extension warn or none warn. The
  // bundled extension's version name is the root package version, so the app's must be too.
  expect(await electronApp.evaluate(({ app }) => app.getVersion())).toBe(packageVersion)
  await page.evaluate(() => {
    window.location.hash = '/'
  })
  await expect(page.getByTestId('dashboard')).toBeVisible()
  const advice = page.getByTestId('extension-version-advice')

  expect(await check('0.0.1')).toBe(true)
  await expect(advice).toContainText(`Extension 0.0.1 · this app ${packageVersion}`)

  // A reload at chrome://extensions reports the bundled version, inside the same connection.
  expect(await check(packageVersion)).toBe(true)
  await expect(page.getByText('Browser Extension Connected')).toBeVisible()
  await expect(advice).toHaveCount(0)

  await openBrowserExtensionSettings(page)
  await page.getByRole('button', { name: /^Remove Chrome/ }).click()
  await expect(page.getByText('No browser is paired yet.')).toBeVisible()
  expect(await check(packageVersion)).toBe(false)
})
