import { test as base, _electron, type ElectronApplication, type Page } from '@playwright/test'
import { mkdtemp, rm, access } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'
// @ts-expect-error - build script with no type declarations; the tsconfigs exclude scripts/
import { prepareProfile, profileLaunch } from '../../scripts/dev-seed/profile.mjs'
// @ts-expect-error - build script with no type declarations; the tsconfigs exclude scripts/
import { seedProfile } from '../../scripts/dev-seed/launch.mjs'

type ElectronFixtures = {
  electronApp: ElectronApplication
  page: Page
}

type ElectronOptions = {
  /**
   * Launch with no settings.json at all, so the app latches `isFreshInstall`
   * for itself and runs its first-launch work — which since #405 includes
   * seeding the bundled demonstration case. Off by default: the pre-written
   * settings.json is what gets every other spec past the operator-name gate.
   */
  freshInstall: boolean
  /**
   * Launch on the profile `pnpm dev:seed` opens on: onboarding completed, an ordinary Case and a
   * two-member Shared Case already in it. Off by default.
   */
  seeded: boolean
  /**
   * Let the launch start Shared Case sync. Off by default: a seeded Shared Case would otherwise
   * start a transport against n0's public relays at launch (BIRDBRAIN_E2E_SHARING_OFF,
   * syncService.ts).
   */
  sharing: boolean
}

/**
 * Launches the built app on the profile at `userData`, with `env` on top of the launch's own
 * variables. Launched via package.json `main` resolution (args: ['.']) so the test exercises
 * the same code path electron-builder uses in production (asar / asarUnpack / preload).
 * profileLaunch also gives each launch a fresh Chromium profile (localStorage, IndexedDB).
 * The two-instance spec (shared-case-sync.spec.ts) launches twice through this.
 * `chromiumArgs` follow the launch's own arguments, such as `--log-net-log=<path>`.
 */
export async function launchBirdbrain(
  userData: string,
  env: Record<string, string> = {},
  chromiumArgs: string[] = []
): Promise<ElectronApplication> {
  const mainPath = join(__dirname, '../../out/main/index.js')

  try {
    await access(mainPath)
  } catch {
    throw new Error(
      `Electron main entrypoint not found at "${mainPath}". ` +
        'Make sure the application is built (e.g. run your build script) before running E2E tests.'
    )
  }

  const launch = profileLaunch(userData)
  const app = await _electron.launch({
    args: ['.', ...launch.args, ...chromiumArgs],
    cwd: join(__dirname, '../..'),
    // The VPN check reads 'seen' unless a spec sets the switch itself, so a runner's own
    // network never raises the VPN warning in a spec that is not about it.
    env: { BIRDBRAIN_E2E_VPN: 'seen', ...process.env, ...launch.env, ...env }
  })
  profiles.set(app, userData)
  return app
}

// The profile folder of each launch, for a spec that has only the app or its page.
const profiles = new WeakMap<ElectronApplication | Page, string>()

/** The profile folder behind a launch, or behind the page `readyPage` returned for it. */
export function profileOf(source: ElectronApplication | Page): string {
  const userData = profiles.get(source)
  if (!userData) throw new Error('Not launched by launchBirdbrain, or not a page from readyPage')
  return userData
}

/** The app's first window once its renderer reports ready. */
export async function readyPage(app: ElectronApplication): Promise<Page> {
  const page = await app.firstWindow()
  await page.waitForLoadState('domcontentloaded')
  await page.waitForSelector('[data-testid="app-ready"]', { timeout: 15000 })
  profiles.set(page, profileOf(app))
  return page
}

export const test = base.extend<ElectronFixtures & ElectronOptions>({
  freshInstall: [false, { option: true }],
  seeded: [false, { option: true }],
  sharing: [false, { option: true }],

  electronApp: async ({ freshInstall, seeded, sharing }, use) => {
    const tempDir = await mkdtemp(join(tmpdir(), 'birdbrain-test-'))

    // The operator name clears the #116 capture gate and the signing key the #414 gate; both are
    // explained in scripts/dev-seed/profile.mjs. A fresh-install spec gets no settings.json, so
    // the app latches `isFreshInstall` for itself.
    await prepareProfile(
      tempDir,
      freshInstall ? undefined : { operatorName: 'E2E Test Operator', completedOnboarding: seeded }
    )
    if (seeded) await seedProfile(join(__dirname, '../..'), tempDir)

    const app = await launchBirdbrain(tempDir, { BIRDBRAIN_E2E_SHARING_OFF: sharing ? '0' : '1' })

    try {
      await use(app)
    } finally {
      await app.close().catch(() => {})
      await rm(tempDir, { recursive: true, force: true }).catch(() => {})
    }
  },

  page: async ({ electronApp }, use) => {
    await use(await readyPage(electronApp))
  }
})

export { expect } from '@playwright/test'
