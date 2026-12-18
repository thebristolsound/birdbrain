import type { AnnotationShape } from '@shared/types'

export type Label = Extract<AnnotationShape, { kind: 'label' }>
export const MIN_LABEL_WIDTH = 60
export const LABEL_SIZES = { S: 11, M: 13, L: 16 }
export const LABEL_LINE_HEIGHT = 1.35
export const LABEL_PAD_X = 8
export const LABEL_PAD_Y = 4

// Printable ASCII advances in thousandths of an em, rounded up. Measured once with
// canvas.measureText at 600 1000px in the bundled Inter Variable (space through ~).
// The canvas and the report break lines here, not in Chromium or the SVG engine. Only
// the open field of a wrapped label wraps as the browser does, until the edit ends.
// Reserve one em for other graphemes, keeping combining marks and emoji sequences together.
const advances = [
  252, 322, 523, 644, 651, 1005, 663, 326, 374, 374, 540, 673, 319, 466, 319, 379, 660, 423, 624,
  637, 667, 613, 640, 577, 641, 640, 319, 330, 673, 673, 673, 544, 1000, 728, 660, 737, 723, 606,
  588, 750, 746, 277, 580, 704, 566, 923, 760, 769, 646, 773, 653, 651, 661, 736, 728, 1021, 720,
  714, 653, 374, 379, 374, 482, 470, 352, 575, 625, 583, 625, 592, 389, 626, 613, 262, 262, 570,
  262, 901, 612, 609, 625, 625, 397, 550, 354, 613, 587, 840, 569, 589, 566, 455, 359, 455, 673
]
const graphemes = new Intl.Segmenter('en', { granularity: 'grapheme' })

// Characters XML 1.0 forbids: C0 controls but tab and the line ends, U+FFFE, U+FFFF and an
// unpaired surrogate. The report is SVG, and one of them stops the whole export.
/* eslint-disable no-control-regex -- these are the characters it finds */
export const XML_FORBIDDEN =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
/* eslint-enable no-control-regex */

// Line ends other than a newline. The SVG engine starts a new line at U+2028 and U+2029 itself,
// below the label's fill.
const LINE_ENDS = /\r\n?|[\u2028\u2029]/g

/** Label text as it may be stored: what XML forbids removed, and every line end a newline. */
export function cleanLabelText(text: string): string {
  return text.replace(new RegExp(XML_FORBIDDEN.source, 'g'), '').replace(LINE_ENDS, '\n')
}

function advanceOf(segment: string, fontSize: number): number {
  return ((advances[segment.charCodeAt(0) - 32] ?? 1000) * fontSize) / 1000
}

/** How wide a line of label text is in Inter at this size, as the box was laid out for it. */
export function lineWidth(line: string, fontSize: number): number {
  let width = 0
  for (const { segment } of graphemes.segment(line)) width += advanceOf(segment, fontSize)
  return width
}

export function labelLayout(label: Label) {
  const fontSize = LABEL_SIZES[label.size]
  const lineHeight = fontSize * LABEL_LINE_HEIGHT
  const limit = (label.wrapWidth ?? Infinity) - 2 * LABEL_PAD_X
  const lines: string[] = []
  let widest = 0
  const text = label.text.replaceAll('\t', '    ').replace(LINE_ENDS, '\n')
  for (const paragraph of text.split('\n')) {
    let line = ''
    let width = 0
    let breakAt = 0
    let breakWidth = 0
    for (const { segment } of graphemes.segment(paragraph)) {
      const advance = advanceOf(segment, fontSize)
      // Twice when the word carried past a space still leaves no room for this character.
      while (width + advance > limit && segment !== ' ' && line) {
        // Break at a space when possible, otherwise split a long word.
        lines.push(line.slice(0, breakAt || line.length).trimEnd())
        line = line.slice(breakAt || line.length)
        width = breakAt ? width - breakWidth : 0
        breakAt = 0
      }
      line += segment
      width += advance
      if (segment === ' ') {
        breakAt = line.length
        breakWidth = width
      }
    }
    widest = Math.max(widest, width)
    lines.push(line)
  }
  return {
    x: label.x,
    y: label.y,
    w: label.wrapWidth ?? Math.ceil(widest) + 2 * LABEL_PAD_X,
    h: Math.round(lines.length * lineHeight * 100) / 100 + 2 * LABEL_PAD_Y,
    lines,
    // Each line's width in Inter, which the report holds its drawn text to. Spaces at its end can
    // hang past the box, and are no room for the text before them.
    widths: lines.map((line) => lineWidth(line.trimEnd(), fontSize)),
    fontSize,
    lineHeight,
    ink: ['#f97316', '#facc15', '#22c55e'].includes(label.color.toLowerCase())
      ? '#09090b'
      : '#ffffff'
  }
}
