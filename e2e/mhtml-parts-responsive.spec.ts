import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, profileOf, test } from './fixtures/electronApp'
import { createCase, mhtmlPage, seedCapture, serverToken } from './fixtures/seed'
import type { MhtmlPartsListing } from '@shared/types'

// Listing the parts of an archive that holds millions of them must not hold up the main process
// (#2183). The walk takes seconds, so while it is pending the spec makes small requests one after
// another: each is answered by the main process, and one that waits for the walk waits seconds.

const PARTS = 4_000_000
const PART = '--B\n\n'
const HEADER = 'Content-Type: multipart/related; boundary=B\n\n'

type Bridge = {
  birdbrain: {
    captures: { listMhtmlParts: (id: string) => Promise<MhtmlPartsListing | null> }
    recapture: { queueStatus: () => Promise<unknown> }
  }
}

test('listing millions of parts leaves the main process answering', async ({ page }) => {
  test.setTimeout(120_000)
  const caseId = await createCase(page, 'Parts Responsiveness E2E')
  const url = 'https://example.org/many-parts'
  const captureId = await seedCapture(page, caseId, await serverToken(page), {
    slug: 'many-parts',
    url,
    mhtml: mhtmlPage(url, '<html><body><p>small</p></body></html>')
  })
  // The listing reads the file as it is now, so the large archive goes straight to disk and the
  // steps of a capture do not run over it.
  await writeFile(
    join(profileOf(page), 'captures', caseId, `${captureId}.mhtml`),
    `${HEADER}${PART.repeat(PARTS)}--B--\n`
  )

  const { listing, listingMs, waits } = await page.evaluate(async (id) => {
    const { captures, recapture } = (window as unknown as Bridge).birdbrain
    let pending = true
    const startedAt = performance.now()
    const read = captures.listMhtmlParts(id).finally(() => {
      pending = false
    })
    // Handled here so that a rejection during the loop is reported by the await below.
    read.catch(() => {})
    const waits: number[] = []
    while (pending) {
      const askedAt = performance.now()
      await recapture.queueStatus()
      waits.push(performance.now() - askedAt)
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    const listing = await read
    return { listing, listingMs: performance.now() - startedAt, waits }
  }, captureId)

  const longestWaitMs = Math.max(...waits)
  const report = JSON.stringify({ listingMs, requests: waits.length, longestWaitMs })
  console.log(`mhtml-parts-responsive: ${report}`)
  test.info().annotations.push({ type: 'mhtml-parts-responsive', description: report })

  expect(listing).toMatchObject({ status: 'listed', totalParts: PARTS, truncated: true })
  // A request that waited for the walk takes most of the listing's time, whatever the machine.
  expect(longestWaitMs).toBeLessThan(listingMs / 4)
})
