import { PIN_UNDER_REDACTION } from '@renderer/components/captures/annotation/pinWarning'

/**
 * Which export hides what a Redaction covers, and how. `report`: a Capture's screenshot, printed
 * with the box in solid black. `working-copy`: an uploaded image, which the report does not print,
 * and of which a Working Copy holds a copy with the box drawn in (#1195). `image-left-out`: an
 * uploaded image that copy cannot be made of, so a Working Copy leaves the image out.
 */
export type RedactionScope = 'report' | 'working-copy' | 'image-left-out'

interface RedactionText {
  // Beneath each Redaction.
  tag: string
  tooltip: string
  hint: string
  // On a pin that sits under one.
  pinWarning: string
}

// No export draws the pins of an uploaded image, and notes.md holds their notes.
const PIN_IN_WORKING_COPY =
  'Under a Redaction. A Working Copy leaves out the pin and keeps its note.'

// Not approved yet: the texts for an uploaded image (#1195). They agree with the export dialog's
// (AnnotationChoices).
export const REDACTION_TEXT: Record<RedactionScope, RedactionText> = {
  report: {
    tag: 'Hidden in report',
    tooltip: 'Redaction: hidden in the report only',
    hint: 'Drag over what the report should hide. The Capture keeps the original.',
    pinWarning: PIN_UNDER_REDACTION
  },
  'working-copy': {
    tag: 'Hidden in a Working Copy',
    tooltip: 'Redaction: hidden in a Working Copy only',
    hint: 'Drag over what a Working Copy should hide. The Case, a Case Archive and an Evidence Package keep the original.',
    pinWarning: PIN_IN_WORKING_COPY
  },
  'image-left-out': {
    tag: 'Image left out of a Working Copy',
    tooltip: 'Redaction: leaves the image out of a Working Copy',
    hint: 'A Working Copy cannot hold a redacted BMP, so it leaves the image out. The Case, a Case Archive and an Evidence Package keep it.',
    pinWarning: PIN_IN_WORKING_COPY
  }
}

/**
 * The scope of an uploaded image, from the type main read in its bytes. BMP is the one format the
 * app shows and the export's drawing library does not read (uprightPng). An export can still leave
 * out an image of another format, such as one cut short, and asks first.
 */
export const imageRedactionScope = (dataUrl: string): RedactionScope =>
  dataUrl.startsWith('data:image/bmp') ? 'image-left-out' : 'working-copy'
