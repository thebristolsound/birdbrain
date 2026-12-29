import { readFileSync } from 'fs'
import { mkdtemp, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import type { BirdbrainAPI } from '@shared/birdbrainApi'
import type { ElectronApplication, Page } from '@playwright/test'
import { test, expect } from './fixtures/electronApp'
import { createCase, seedCapture, serverToken } from './fixtures/seed'

// #634: lays out the exported documents and checks their geometry. #633 shipped because the unit
// tests read the documents as strings. Nothing here depends on what the documents say.

const LIMITS = {
  // The narrowest box multi-word text may wrap in: 30pt. The #633 column was 20pt.
  minBox: 40,
  // Text on three lines or more fills at least this share of its box. A text run that a grid turned
  // into its own item has no element box, so only its line fragments show the column it is in.
  minFill: 0.5,
  // CSS pixels of rounding allowed at an edge.
  tolerance: 1
}

// Wider than the 8.5in page, so the narrow-screen fold in REPORT_PAGE_CSS stays off.
const WINDOW = { width: 1000, height: 1400 }

type Violation = {
  rule: 'narrow-box' | 'shattered-text' | 'overflow' | 'escape' | 'nothing-measured'
  where: string
}

/** Runs inside the document, from its source text, so it can use nothing outside itself. */
function checkLayout({ minBox, minFill, tolerance }: typeof LIMITS): Violation[] {
  const violations: Violation[] = []
  const report = (rule: Violation['rule'], el: Element, text = el.textContent ?? '') => {
    const excerpt = text.trim().replace(/\s+/g, ' ').slice(0, 40)
    const path = [el.parentElement, el].flatMap((e) => (e ? [`${e.tagName}.${e.className}`] : []))
    violations.push({ rule, where: `${path.join(' > ')} "${excerpt}"` })
  }

  let texts = 0
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
  while (walker.nextNode()) {
    const { data, parentElement } = walker.currentNode as Text
    if (!parentElement || !/\S\s+\S/.test(data)) continue
    const range = document.createRange()
    range.selectNodeContents(walker.currentNode)
    const fragments = [...range.getClientRects()].filter(({ width }) => width > 0)
    if (fragments.length === 0) continue
    if (parentElement.closest('.sheet')) texts++

    let box = parentElement
    while (getComputedStyle(box).display === 'inline') box = box.parentElement!
    const { paddingLeft, paddingRight } = getComputedStyle(box)
    const available = box.clientWidth - parseFloat(paddingLeft) - parseFloat(paddingRight)
    const lines = new Set(fragments.map(({ top }) => Math.round(top))).size
    const extent =
      Math.max(...fragments.map(({ right }) => right)) -
      Math.min(...fragments.map(({ left }) => left))
    if (available < minBox) report('narrow-box', box, data)
    if (lines >= 3 && extent < available * minFill) report('shattered-text', parentElement, data)
  }

  const sheets = [...document.querySelectorAll('.sheet')]
  for (const el of [document.documentElement, ...sheets]) {
    if (el.scrollWidth > el.clientWidth + tolerance) report('overflow', el)
  }
  for (const sheet of sheets) {
    const outer = sheet.getBoundingClientRect()
    for (const el of sheet.querySelectorAll('*')) {
      const { width, height, left, right, top, bottom } = el.getBoundingClientRect()
      if (width === 0 && height === 0) continue
      if (
        left < outer.left - tolerance ||
        right > outer.right + tolerance ||
        top < outer.top - tolerance ||
        bottom > outer.bottom + tolerance
      ) {
        report('escape', el)
      }
    }
  }

  if (sheets.length === 0 || texts === 0) report('nothing-measured', document.body)
  return violations
}

/** Lays `file` out in a hidden window, with `css` after its own stylesheet, and checks it. */
function layoutViolations(app: ElectronApplication, file: string, css = ''): Promise<Violation[]> {
  const script = `
    document.head.append(Object.assign(document.createElement('style'), {
      textContent: ${JSON.stringify(css)}
    }));
    (${checkLayout.toString()})(${JSON.stringify(LIMITS)})`
  return app.evaluate(
    async ({ BrowserWindow }, { file, script, size }) => {
      const win = new BrowserWindow({ show: false, ...size })
      try {
        await win.loadFile(file)
        return await win.webContents.executeJavaScript(script)
      } finally {
        win.destroy()
      }
    },
    { file, script, size: WINDOW }
  )
}

function readStoredZipEntries(path: string): Map<string, Buffer> {
  const zip = readFileSync(path)
  const entries = new Map<string, Buffer>()
  let offset = 0
  while (offset < zip.length && zip.readUInt32LE(offset) === 0x04034b50) {
    const compressedSize = zip.readUInt32LE(offset + 18)
    const nameLength = zip.readUInt16LE(offset + 26)
    const extraLength = zip.readUInt16LE(offset + 28)
    const nameStart = offset + 30
    const dataStart = nameStart + nameLength + extraLength
    const name = zip.subarray(nameStart, nameStart + nameLength).toString('utf-8')
    entries.set(name, zip.subarray(dataStart, dataStart + compressedSize))
    offset = dataStart + compressedSize
  }
  return entries
}

/** A Case with one Capture whose URL, title and pin note are long enough to wrap. */
async function seedCase(page: Page): Promise<void> {
  const caseId = await createCase(page, 'Report layout with a Case name that takes several words')
  const screenshot = await page.evaluate(() => {
    const canvas = Object.assign(document.createElement('canvas'), { width: 600, height: 400 })
    canvas.getContext('2d')!.fillRect(0, 0, 600, 400)
    return canvas.toDataURL('image/png').split(',')[1]
  })
  const captureId = await seedCapture(page, caseId, await serverToken(page), {
    slug: 'report-layout',
    url: `https://example.com/${'unbroken-path-segment'.repeat(12)}?q=${'a1b2c3'.repeat(20)}`,
    title: 'A page title of ordinary words that runs on '.repeat(5).trim(),
    screenshot
  })
  await page.evaluate(async (id) => {
    const { birdbrain } = window as unknown as { birdbrain: BirdbrainAPI }
    const pin = await birdbrain.annotations.upsertPin({
      captureId: id,
      body: 'A note of ordinary words that runs on '.repeat(5).trim()
    })
    await birdbrain.annotations.save({
      captureId: id,
      shapes: [{ kind: 'pin', id: pin.id, pinId: pin.id, x: 250, y: 150, number: pin.number }],
      imageWidth: 600,
      imageHeight: 400
    })
  }, captureId)
}

/** Exports the Case on screen as an Evidence Package and returns the files the package holds. */
async function exportPackage(
  electronApp: ElectronApplication,
  page: Page,
  path: string
): Promise<Map<string, Buffer>> {
  await electronApp.evaluate(({ dialog }, filePath) => {
    dialog.showSaveDialog = () => Promise.resolve({ canceled: false, filePath })
  }, path)
  await page.getByTestId('topbar-case-name').click()
  await page.getByRole('menuitem', { name: 'Export…', exact: true }).click()
  await page.getByTestId('export-submit').click()
  await expect(page.getByText(`· ${path}`)).toBeVisible({ timeout: 15000 })
  return readStoredZipEntries(path)
}

// Each rule breaks the exported report in one way that the check has to see.
const DEFECTS: { name: string; css: string; rule: Violation['rule']; where: string }[] = [
  {
    // Today's step number is out of the flow, so the bold title takes the 20pt cell.
    name: 'the #633 grid with the step number of today',
    css: '.steps > li { display: grid; grid-template-columns: 20pt 1fr; }',
    rule: 'narrow-box',
    where: 'LI. > STRONG.'
  },
  {
    // #633 as it shipped: the number took the first cell, which put the prose in the 20pt column.
    name: 'the #633 grid with the step number it had',
    css: `.steps > li { display: grid; grid-template-columns: 20pt 1fr; }
      .steps > li::before { position: static; }`,
    rule: 'shattered-text',
    where: 'OL.steps rule-top > LI.'
  },
  {
    name: 'a title that does not wrap',
    css: '.exhibit-title { white-space: nowrap; }',
    rule: 'overflow',
    where: 'SECTION.sheet exhibit'
  },
  {
    name: 'an element positioned outside its section',
    css: '.exhibit-tag { position: absolute; top: 0; }',
    rule: 'escape',
    where: 'SPAN.exhibit-tag'
  },
  {
    name: 'a document that shows no section',
    css: '.sheet { display: none; }',
    rule: 'nothing-measured',
    where: 'BODY.'
  }
]

test('the exported documents lay out inside their sheets, with no shattered text', async ({
  electronApp,
  page
}) => {
  test.setTimeout(60000)
  const dir = await mkdtemp(join(tmpdir(), 'birdbrain-report-layout-'))
  try {
    await seedCase(page)
    const entries = await exportPackage(electronApp, page, join(dir, 'evidence.zip'))
    for (const name of ['report.html', 'certification.html']) {
      await test.step(name, async () => {
        const html = entries.get(name)
        if (!html) throw new Error(`the package holds no ${name}`)
        await writeFile(join(dir, name), html)
        expect(await layoutViolations(electronApp, join(dir, name))).toEqual([])
      })
    }

    for (const { name, css, rule, where } of DEFECTS) {
      await test.step(`the check reports ${name}`, async () => {
        expect(await layoutViolations(electronApp, join(dir, 'report.html'), css)).toContainEqual({
          rule,
          where: expect.stringContaining(where)
        })
      })
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
