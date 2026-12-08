import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, expect } from './fixtures/electronApp'
import { CAPTURE_SERVER_BASE_URL } from './fixtures/seed'

// #631: the main process fills the connection event with the version the extension reported on
// its status check and the app's own version. Its entry file is outside the unit runner, so this
// drives the built app: a wrong value there would make every extension warn or none warn.

const { version: packageVersion } = JSON.parse(
  readFileSync(join(__dirname, '../package.json'), 'utf8')
) as { version: string }

const status = (version: string) =>
  `${CAPTURE_SERVER_BASE_URL}/api/status?includeCases=0&extensionVersion=${encodeURIComponent(version)}`
const fromExtension = { headers: { Origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop' } }

test('the dashboard warns while the connected extension reports another version', async ({
  electronApp,
  page,
  request
}) => {
  // The bundled extension's version name is the root package version, so the app's must be too.
  expect(await electronApp.evaluate(({ app }) => app.getVersion())).toBe(packageVersion)
  await expect(page.getByTestId('dashboard')).toBeVisible()
  const advice = page.getByTestId('extension-version-advice')

  expect((await request.get(status('0.0.1'), fromExtension)).status()).toBe(200)
  await expect(advice).toContainText(`Extension 0.0.1 · this app ${packageVersion}`)

  // A reload at chrome://extensions reports the bundled version, inside the same connection.
  expect((await request.get(status(packageVersion), fromExtension)).status()).toBe(200)
  await expect(page.getByText('Browser Extension Connected')).toBeVisible()
  await expect(advice).toHaveCount(0)
})
