/**
 * The filler of the engine's evaluation Case: the search evaluation's page `i`, unchanged
 * underneath, with what real pages repeat laid over it (engine plan, E14). Each block sits on a
 * set share of the pages, so a sweep of the engine's thresholds meets repeated text.
 *
 * Deterministic: page `i` of a variant is the same on every run.
 */

import { fillerPage, type FillerPage } from '../retrieval-eval/filler'
import { escapeHtml, link } from './markup'
import type { EvalVariant } from './planted'

/** The share of filler pages that hold each block. Navigation and a site footer are on all. */
export const FILLER_SHARES = {
  /** Far above any passage-group ceiling the sweep is meant to choose. */
  footer: 0.3,
  /** An address on the common webmail host, above any common-host share worth setting. */
  webmail: 0.2,
  /** One of the variant's cookie notices. */
  cookies: 0.45,
  /** One of the variant's syndicated blocks. */
  syndicated: 0.16
}

/** A fixed number from 0 to 1 for page `index`; each salt gives an unrelated series. */
function roll(index: number, salt: number): number {
  let mixed = Math.imul(index + 1, 0x9e3779b1) ^ Math.imul(salt, 0x85ebca6b)
  mixed = Math.imul(mixed ^ (mixed >>> 16), 0x21f0aaad)
  mixed = Math.imul(mixed ^ (mixed >>> 15), 0x735a2d97)
  return ((mixed ^ (mixed >>> 15)) >>> 0) / 4294967296
}

/** The entry of `list` a page gets when its roll falls under `share`, each equally likely. */
function drawn<T>(list: readonly T[], rolled: number, share: number): T | null {
  return rolled < share ? list[Math.floor((rolled / share) * list.length)] : null
}

function insertAt(html: string, marker: string, before: string, after = ''): string {
  const parts = html.split(marker)
  if (parts.length !== 2) throw new Error(`A filler page must hold ${marker} once`)
  return `${parts[0]}${before}${marker}${after}${parts[1]}`
}

/** Engine filler page `index` (0-based). */
export function engineFillerPage(variant: EvalVariant, index: number): FillerPage {
  const page = fillerPage(index)
  const host = new URL(page.url).host
  const { cookies, syndicated, navigation } = variant.filler
  const menu = navigation.map((label) =>
    link(`https://${host}/${label.toLowerCase().replace(/\W+/g, '-')}`, label)
  )
  const notice = drawn(cookies, roll(index, 1), FILLER_SHARES.cookies)
  const block = drawn(syndicated, roll(index, 2), FILLER_SHARES.syndicated)
  const foot = [`<p>${escapeHtml(`${host}, page ${index + 1}`)}</p>`]
  if (roll(index, 3) < FILLER_SHARES.webmail) {
    foot.push(`<p>Corrections: reader${index + 1}@${variant.webmail.common}</p>`)
  }
  if (roll(index, 4) < FILLER_SHARES.footer) foot.push(`<p>${escapeHtml(variant.footer)}</p>`)

  const head = [`<nav>${menu.join(' ')}</nav>`]
  if (notice) head.push(`<aside>${escapeHtml(notice)}</aside>`)

  const html = insertAt(
    insertAt(page.html, '<main>', `${head.join('\n    ')}\n    `),
    '</main>',
    block ? `  <aside>${escapeHtml(block)}</aside>\n    ` : '',
    `\n    <footer>${foot.join('\n      ')}</footer>`
  )
  return { ...page, html }
}
