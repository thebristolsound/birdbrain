import type { StoredPdfResult } from '@shared/ipc'
import { countText } from '@renderer/components/data/mhtmlPartsModel'
import type { PdfReading } from '../../../packages/pdf-document/types'

// The words of the Data screen's PDF tab (#1190). The text and metadata are read from the stored
// file for this showing, so nothing here says that either is stored, signed or verified.

export const PDF_TAB_HINT = 'read when shown'

const DETAILS = "The file's details are in Properties."

export function refusalSentence(refusal: Exclude<StoredPdfResult, PdfReading>): string {
  switch (refusal.status) {
    case 'not-found':
      return 'This file is no longer in the Case.'
    case 'missing':
      return refusal.path === null
        ? `No stored file is recorded for this row. ${DETAILS}`
        : `The stored file is not on disk at ${refusal.path}. ${DETAILS}`
    case 'changed':
      return `The stored file no longer has the SHA-256 recorded for it, so it was not read. ${DETAILS}`
    case 'too-large':
      return `The stored file is ${countText(refusal.size)} bytes, over the ${countText(refusal.limit)}-byte limit this tab reads. ${DETAILS}`
    case 'password':
      return `This PDF opens only with a password, so it was not read. ${DETAILS}`
    case 'damaged':
      return `Birdbrain could not open this file as a PDF. It is damaged, or uses something the reader does not support. ${DETAILS}`
    case 'timeout':
      return `The reader did not finish in ${refusal.seconds} seconds and was stopped. ${DETAILS}`
    case 'crashed':
      return `The reader stopped before it had read this PDF. ${DETAILS}`
  }
}

function pageLimit({ pageCount, pages, lastPageCut }: PdfReading): string | null {
  const read = countText(pages.length)
  const total = countText(pageCount)
  if (lastPageCut) {
    return `The text is longer than this tab reads. It stops part of the way through page ${read} of ${total}.`
  }
  return pages.length < pageCount ? `Only the first ${read} of ${total} pages were read.` : null
}

const NAMED_PAGES = 10

function pageList(numbers: number[]): string {
  const named = numbers.slice(0, NAMED_PAGES).map(countText).join(', ')
  const more = numbers.length - NAMED_PAGES
  return `${numbers.length === 1 ? 'page' : 'pages'} ${named}${more > 0 ? ` and ${countText(more)} more` : ''}`
}

/** Said over every reading: what the text never holds, and that a fault can go unnoticed. */
export const TEXT_SCOPE =
  'The text in the visible area of each page. Comments, stamps and other annotations are not ' +
  'included. Damage in the file, or a font that does not say correctly which letters it shows, ' +
  'can remove or change text without a notice here.'

/** What the reading leaves out, a few sentences for each cause. */
export function readingNotices(reading: PdfReading): string[] {
  const { missingCharacterMaps, repaired, incompletePages, pages, metadata } = reading
  const notices: string[] = []
  if (repaired) {
    notices.push(
      'The text may be incomplete. The reader met damage when it opened this file and worked ' +
        'around it, so pages or text may be missing.'
    )
  }
  if (incompletePages.length > 0) {
    notices.push(
      'The text may be incomplete. The reader met damage, or something it does not support, on ' +
        `${pageList(incompletePages)}. Text there may be missing or wrong, and so may text on ` +
        'another page that uses the same part of the file.'
    )
  }
  if (missingCharacterMaps.length > 0) {
    notices.push(
      'The text is incomplete. This PDF has text that needs a character map the reader does not ' +
        `carry: ${missingCharacterMaps.join(', ')}. That text is missing here.`
    )
  }
  const unread = pages.filter((page) => page === null).length
  if (unread > 0) {
    notices.push(
      `The text is incomplete. ${unread === 1 ? '1 page' : `${countText(unread)} pages`} could ` +
        'not be read, and the file may hold more pages than are counted here.'
    )
  }
  const limit = pageLimit(reading)
  if (limit) notices.push(limit)
  if (metadata?.cut) {
    notices.push('The metadata is longer than this tab reads. The rest is left out.')
  }
  if (metadata?.damaged) {
    notices.push(
      'The metadata may be incomplete. The reader met damage when it read it, so some of it may ' +
        'be missing or wrong.'
    )
  }
  if (metadata?.fieldsLeftOut) {
    notices.push(
      'The metadata is incomplete. The file has a property whose value is of a kind the reader ' +
        'does not take, and it is left out.'
    )
  }
  return notices
}

/** Whether every page was read, with no loss reported, and none holds text, as in a scan. */
export function hasNoText(reading: PdfReading): boolean {
  const { pageCount, pages, missingCharacterMaps, repaired, incompletePages } = reading
  return (
    missingCharacterMaps.length === 0 &&
    !repaired &&
    incompletePages.length === 0 &&
    pages.length === pageCount &&
    pages.every((page) => page !== null && page.trim() === '')
  )
}

/** The facts the reader worked out, with a row for a feature only when the file has it. */
export function factRows({ facts, pageCount }: PdfReading): [label: string, value: string][] {
  if (facts === null) return []
  const { pdfVersion, encryption, linearized, form, xfa, portfolio, signatures } = facts
  const rows: [string, string | null | false][] = [
    ['PDF version', pdfVersion ?? 'Not stated'],
    ['Pages', countText(pageCount)],
    ['Encryption', encryption === null ? 'None' : `${encryption}. It opened without a password.`],
    ['Form fields', form && 'Yes. Values filled in are not in the text.'],
    ['XFA form', xfa && 'Yes. Its contents are not read.'],
    ['Portfolio', portfolio && 'Yes. The files inside it are not read.'],
    ['Signatures', signatures && 'The file is marked as signed. Birdbrain checks none here.'],
    ['Linearized', linearized && 'Yes']
  ]
  return rows.filter((row): row is [string, string] => Boolean(row[1]))
}
