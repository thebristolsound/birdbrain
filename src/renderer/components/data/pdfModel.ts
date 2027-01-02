import type { StoredPdfResult } from '@shared/ipc'
import { overLimitText } from '@renderer/components/data/dataFormat'
import { countText } from '@renderer/components/data/mhtmlPartsModel'
import type {
  PdfFiles,
  PdfReading,
  PdfText,
  PdfUnopened,
  PdfVersion,
  PdfVersions
} from '../../../packages/pdf-document/types'

// The words of the Data screen's PDF tab (#1190, #1191). The text and metadata are read from the stored
// file for this showing, so nothing here says that either is stored, signed or verified.

export function refusalSentence(refusal: Exclude<StoredPdfResult, PdfReading>): string {
  switch (refusal.status) {
    case 'not-found':
      return 'This file is no longer in the Case.'
    case 'missing':
      return refusal.path === null
        ? 'No stored file is recorded.'
        : `The stored file is not on disk at ${refusal.path}.`
    case 'changed':
      return 'The stored file does not match its recorded SHA-256, so it was not read.'
    case 'too-large':
      return overLimitText(refusal.size, refusal.limit, 'Birdbrain reads PDFs')
    case 'password':
      return 'This PDF needs a password, so it was not read.'
    case 'damaged':
      return 'This PDF could not be opened. It may be damaged, or use a feature Birdbrain does not support.'
    case 'timeout':
      return `Reading took more than ${refusal.seconds} seconds and was stopped.`
    case 'crashed':
      return 'Reading this PDF failed.'
  }
}

function pageLimit({ pageCount, pages, lastPageCut }: PdfText): string | null {
  const read = countText(pages.length)
  const total = countText(pageCount)
  if (lastPageCut) {
    return `The text is too long to show in full. It stops partway through page ${read} of ${total}.`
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
  'Visible text of each page, read from the file now and not checked. It leaves out comments, ' +
  'stamps and form values. Damage or a faulty font can change it without a warning.'

/** What a text leaves out, a few sentences for each cause. */
export function textNotices(reading: PdfText): string[] {
  const { missingCharacterMaps, repaired, incompletePages, pages } = reading
  const notices: string[] = []
  if (repaired) {
    notices.push('This PDF is damaged. Pages or text may be missing.')
  }
  if (incompletePages.length > 0) {
    notices.push(
      `Text may be missing or wrong on ${pageList(incompletePages)}, which Birdbrain could not ` +
        'fully read. Other pages can be affected too.'
    )
  }
  if (missingCharacterMaps.length > 0) {
    notices.push(
      'Some text is missing. It uses character maps that Birdbrain does not have: ' +
        `${missingCharacterMaps.join(', ')}.`
    )
  }
  const unread = pages.filter((page) => page === null).length
  if (unread > 0) {
    notices.push(
      `${unread === 1 ? '1 page' : `${countText(unread)} pages`} could not be read. The file may ` +
        'have more pages than are counted here.'
    )
  }
  const limit = pageLimit(reading)
  if (limit) notices.push(limit)
  return notices
}

/** What the text and the metadata of a reading leave out. */
export function readingNotices(reading: PdfReading): string[] {
  const { metadata } = reading
  const notices = textNotices(reading)
  if (metadata?.cut) {
    notices.push('The PDF properties are too long to show in full.')
  }
  if (metadata?.damaged) {
    notices.push('The PDF properties are damaged. Some may be missing or wrong.')
  }
  if (metadata?.fieldsLeftOut) {
    notices.push('A PDF property is not shown, because Birdbrain cannot read its type of value.')
  }
  return notices
}

/** Whether every page was read, with no loss reported, and none holds text, as in a scan. */
export function hasNoText(reading: PdfText): boolean {
  const { pageCount, pages, missingCharacterMaps, repaired, incompletePages } = reading
  return (
    missingCharacterMaps.length === 0 &&
    !repaired &&
    incompletePages.length === 0 &&
    pages.length === pageCount &&
    pages.every((page) => page !== null && page.trim() === '')
  )
}

// Said of every PDF that was read, since without it a reader could take it that none is there.
const NOT_LOOKED_FOR: [label: string, value: string] = ['Scripts and actions', 'Not searched for']

// Facts that change what the text means, which show without opening anything.
const NOTABLE = new Set(['Encryption', 'Form fields', 'XFA form', 'Portfolio', 'Signatures'])

/**
 * The facts read from the file, with a row for a feature only when the file has it. `notable` ones
 * say that the file holds something the text does not show, or how it was protected.
 */
export function factRows(reading: PdfReading): {
  notable: [label: string, value: string][]
  other: [label: string, value: string][]
} {
  const rows = allFactRows(reading)
  const isNotable = ([label, value]: [string, string]) => NOTABLE.has(label) && value !== 'None'
  return { notable: rows.filter(isNotable), other: rows.filter((row) => !isNotable(row)) }
}

function allFactRows({ facts, pageCount }: PdfReading): [label: string, value: string][] {
  if (facts === null) return [NOT_LOOKED_FOR]
  const { pdfVersion, encryption, linearized, form, xfa, portfolio, signatures } = facts
  const rows: [string, string | null | false][] = [
    ['PDF version', pdfVersion ?? 'Not stated'],
    ['Pages', countText(pageCount)],
    ['Encryption', encryption === null ? 'None' : `${encryption}. Opens without a password.`],
    ['Form fields', form && 'Yes. Filled-in values are not in the text.'],
    ['XFA form', xfa && 'Yes. Birdbrain does not read it.'],
    ['Portfolio', portfolio && 'Yes. See Files inside.'],
    ['Signatures', signatures && 'Marked as signed. Birdbrain does not check the signature.'],
    ['Linearized', linearized && 'Yes'],
    NOT_LOOKED_FOR
  ]
  return rows.filter((row): row is [string, string] => Boolean(row[1]))
}

const versionCount = (count: number): string =>
  `${countText(count)} earlier ${count === 1 ? 'version' : 'versions'}`

/** What was found of a PDF's earlier versions. It says neither that a PDF is unchanged nor why one changed. */
export function versionsSummary({ found, record }: PdfVersions): string {
  if (found > 0) {
    return (
      `${versionCount(found)} found in this file. An earlier version can hold text that was ` +
      'removed later. Signing a PDF or filling in a form also adds one.'
    )
  }
  if (record === 'broken') {
    return "The PDF's save history is damaged, so Birdbrain cannot tell if there are earlier versions."
  }
  return (
    'No earlier version found. The PDF may still have been changed: saving it as a whole new ' +
    'file leaves no earlier version.'
  )
}

/** Why there may be more versions than are listed. */
export function versionsNotices({ found, versions, stopped, record }: PdfVersions): string[] {
  const notices: string[] = []
  if (found > 0 && record === 'broken') {
    notices.push("The PDF's save history is damaged, so there may be more versions.")
  }
  if (record === 'limit') {
    notices.push(
      'The PDF was saved more times than Birdbrain follows, so there may be more versions.'
    )
  }
  if (stopped !== null) {
    const why = {
      count: 'Birdbrain reads only the latest versions',
      text: 'The versions hold more text than Birdbrain reads',
      time: 'Reading the versions took too long'
    }[stopped]
    const listed =
      versions.length === 0
        ? 'none is listed'
        : `only the latest ${countText(versions.length)} of ${countText(found)} earlier versions ` +
          `${versions.length === 1 ? 'is' : 'are'} listed`
    notices.push(`${why}, so ${listed}.`)
  }
  return notices
}

/** A version's place among those found, the file as it is now being the last. */
export function versionName(number: number, { found }: PdfVersions): string {
  return `Version ${countText(number)} of ${countText(found + 1)}`
}

export const versionSpan = ({ size }: PdfVersion): string =>
  `The first ${countText(size)} bytes of the file`

/** Said over the text of an earlier version. */
export function versionScope(version: PdfVersion, versions: PdfVersions): string {
  return (
    `This is ${versionName(version.number, versions).toLowerCase()}: the first ` +
    `${countText(version.size)} bytes of the file, read as a separate PDF. ` +
    'The details on the right are for the latest version.'
  )
}

export function unopenedVersion({ status }: PdfUnopened): string {
  return status === 'password'
    ? 'This version needs a password, so its text was not read.'
    : 'This version could not be opened as a PDF.'
}

/** Where Birdbrain looked for files. */
export const FILES_SCOPE =
  "Birdbrain looks in the PDF's attachment list and in file comments on its pages, in the latest " +
  'version. A PDF can hold files in other places, which are not listed.'

/** Said over the files found: what their sizes and hashes are, and what was not done. */
export const FILES_MEASURED =
  'Sizes and hashes are computed now from the unpacked files and are not recorded. If the PDF ' +
  'lists two files under one key, one name shows, and its size and hash can belong to the other ' +
  'file. Damage can also change them. Neither gives a warning. Birdbrain does not store or open ' +
  'these files.'

export const NO_FILES_FOUND =
  'No files found in the attachment list or page comments. A PDF can hold files in other places.'

/** Why the list of files may lack one, or a file its size and hash. */
export function filesNotices({ files, cut, pagesLeftOut, damaged, stopped }: PdfFiles): string[] {
  const notices: string[] = []
  if (damaged) {
    notices.push('The PDF is damaged, so a file may be missing from this list.')
  }
  if (cut) notices.push(`Only the first ${countText(files.length)} files are listed.`)
  else if (pagesLeftOut) {
    notices.push('Not every page was searched, so a file may be missing from this list.')
  }
  if (stopped === 'size') {
    notices.push('The files are larger than Birdbrain unpacks, so some have no size or hash.')
  }
  if (stopped === 'time') {
    notices.push('Unpacking took too long, so some files have no size or hash.')
  }
  return notices
}

export const FILE_WITHOUT_CONTENT = {
  unreadable: 'This file could not be read. It may be missing, damaged or too large.',
  'not-reached': 'Not unpacked. Size and SHA-256 are not known.'
} as const

export const FILE_DAMAGED = 'This file is damaged, so its size and SHA-256 may be wrong.'
