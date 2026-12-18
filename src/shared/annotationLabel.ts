import type { AnnotationShape } from '@shared/types'

export type Label = Extract<AnnotationShape, { kind: 'label' }>
export const MIN_LABEL_WIDTH = 60
export const LABEL_SIZES = { S: 11, M: 13, L: 16 }
export const LABEL_LINE_HEIGHT = 1.35
export const LABEL_PAD_X = 8
export const LABEL_PAD_Y = 4

// Printable ASCII advances in thousandths of an em, rounded up. Measured once with
// canvas.measureText at 600 1000px in the bundled Inter Variable (space through ~).
// Neither Chromium nor the report's SVG engine gets to choose the breaks. Reserve
// one em for other graphemes, keeping combining marks and emoji sequences together.
const advances = [
  252, 322, 523, 644, 651, 1005, 663, 326, 374, 374, 540, 673, 319, 466, 319, 379, 660, 423, 624,
  637, 667, 613, 640, 577, 641, 640, 319, 330, 673, 673, 673, 544, 1000, 728, 660, 737, 723, 606,
  588, 750, 746, 277, 580, 704, 566, 923, 760, 769, 646, 773, 653, 651, 661, 736, 728, 1021, 720,
  714, 653, 374, 379, 374, 482, 470, 352, 575, 625, 583, 625, 592, 389, 626, 613, 262, 262, 570,
  262, 901, 612, 609, 625, 625, 397, 550, 354, 613, 587, 840, 569, 589, 566, 455, 359, 455, 673
]
const graphemes = new Intl.Segmenter('en', { granularity: 'grapheme' })

export function labelLayout(label: Label) {
  const fontSize = LABEL_SIZES[label.size]
  const lineHeight = fontSize * LABEL_LINE_HEIGHT
  const limit = (label.wrapWidth ?? Infinity) - 2 * LABEL_PAD_X
  const lines: string[] = []
  let widest = 0
  for (const paragraph of label.text.replaceAll('\t', '    ').split(/\r?\n/)) {
    let line = ''
    let width = 0
    let breakAt = 0
    let breakWidth = 0
    for (const { segment } of graphemes.segment(paragraph)) {
      const advance = ((advances[segment.charCodeAt(0) - 32] ?? 1000) * fontSize) / 1000
      if (width + advance > limit && segment !== ' ') {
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
    fontSize,
    lineHeight,
    ink: ['#f97316', '#facc15', '#22c55e'].includes(label.color.toLowerCase())
      ? '#09090b'
      : '#ffffff'
  }
}
