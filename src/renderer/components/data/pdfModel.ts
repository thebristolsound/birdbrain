import type { StoredPdfResult } from '@shared/ipc'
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

function pageLimit({ pageCount, pages, lastPageCut }: PdfText): string | null {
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

/** What a text leaves out, a few sentences for each cause. */
export function textNotices(reading: PdfText): string[] {
  const { missingCharacterMaps, repaired, incompletePages, pages } = reading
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
  return notices
}

/** What the text and the metadata of a reading leave out. */
export function readingNotices(reading: PdfReading): string[] {
  const { metadata } = reading
  const notices = textNotices(reading)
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
const NOT_LOOKED_FOR: [label: string, value: string] = [
  'Scripts and actions',
  'Birdbrain did not look for any.'
]

/** The facts the reader worked out, with a row for a feature only when the file has it. */
export function factRows({ facts, pageCount }: PdfReading): [label: string, value: string][] {
  if (facts === null) return [NOT_LOOKED_FOR]
  const { pdfVersion, encryption, linearized, form, xfa, portfolio, signatures } = facts
  const rows: [string, string | null | false][] = [
    ['PDF version', pdfVersion ?? 'Not stated'],
    ['Pages', countText(pageCount)],
    ['Encryption', encryption === null ? 'None' : `${encryption}. It opened without a password.`],
    ['Form fields', form && 'Yes. Values filled in are not in the text.'],
    ['XFA form', xfa && 'Yes. Its contents are not read.'],
    ['Portfolio', portfolio && 'Yes. See "Files inside" for what was found.'],
    ['Signatures', signatures && 'The file is marked as signed. Birdbrain checks none here.'],
    ['Linearized', linearized && 'Yes'],
    NOT_LOOKED_FOR
  ]
  return rows.filter((row): row is [string, string] => Boolean(row[1]))
}

const versionCount = (count: number): string =>
  `${countText(count)} earlier saved ${count === 1 ? 'version' : 'versions'}`

/** What was found of a PDF's earlier versions. It says neither that a PDF is unchanged nor why one changed. */
export function versionsSummary({ found, record }: PdfVersions): string {
  if (found > 0) {
    return (
      `This file still holds ${versionCount(found)}. Signing a PDF or filling in a form usually ` +
      'adds one. An earlier version can hold text that was removed later.'
    )
  }
  if (record === 'broken') {
    return (
      "Birdbrain could not follow the file's own record of its saves, so it cannot say whether " +
      'the file holds an earlier version.'
    )
  }
  return (
    'No earlier version was found in this file. That does not show that the PDF never changed: ' +
    'a program that rewrites the whole file leaves no earlier version in it.'
  )
}

/** Why there may be more versions than are listed. */
export function versionsNotices({ found, versions, stopped, record }: PdfVersions): string[] {
  const notices: string[] = []
  if (found > 0 && record === 'broken') {
    notices.push(
      "The file's own record of its saves could not be followed to its start, so there may be " +
        'earlier versions that are not counted here.'
    )
  }
  if (record === 'limit') {
    notices.push(
      'The file records more saves than this tab follows, so there may be earlier versions that ' +
        'are not counted here.'
    )
  }
  if (stopped !== null) {
    const why = {
      count: 'This tab reads no more versions than are listed',
      text: 'The text of the versions is longer than this tab reads',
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
    `${versionName(version.number, versions)}, an earlier one: ` +
    `the first ${countText(version.size)} bytes of this file, read as a PDF of their own. ` +
    'The properties and facts beside it are those of the latest version.'
  )
}

export function unopenedVersion({ status }: PdfUnopened): string {
  return status === 'password'
    ? 'This version opens only with a password, so its text was not read.'
    : 'Birdbrain could not open this version as a PDF, so its text was not read.'
}

/** Where Birdbrain looked for files. */
export const FILES_SCOPE =
  "Birdbrain looks in the PDF's list of attachments and in the file comments on its pages, as last " +
  'saved. A PDF can hold files elsewhere, or list two files under the same key, which show here as ' +
  'one. So this list can be short.'

/** Said over the files found: what their sizes and hashes are, and what was not done. */
export const FILES_MEASURED =
  'Each size and SHA-256 is of an unpacked file, computed now. When the PDF lists two files under ' +
  'the same key, they can be those of the one whose name is not shown. Damage in the PDF can change ' +
  'them too. Either can happen without a notice. Birdbrain stores and opens none of the files.'

/** Why the list of files may lack one, or a file its size and hash. */
export function filesNotices({ files, cut, pagesLeftOut, damaged, stopped }: PdfFiles): string[] {
  const notices: string[] = []
  if (damaged) {
    notices.push('The reader met damage while it looked for files, so one may be missing here.')
  }
  if (cut) notices.push(`Only the first ${countText(files.length)} files are listed.`)
  else if (pagesLeftOut) {
    notices.push('Not every page was looked at for file comments, so a file may be missing here.')
  }
  if (stopped === 'size') {
    notices.push(
      'The files unpacked come to more bytes than this tab unpacks, so the rest were not unpacked.'
    )
  }
  if (stopped === 'time') {
    notices.push('Unpacking the files took too long, so the rest were not unpacked.')
  }
  return notices
}

export const FILE_WITHOUT_CONTENT = {
  unreadable: 'Its content could not be read. It may be missing, damaged, or too large to unpack.',
  'not-reached': 'Not unpacked, so its size and SHA-256 are not known.'
} as const

export const FILE_DAMAGED =
  'The reader met damage when it unpacked this file, so its size and SHA-256 may be wrong.'
