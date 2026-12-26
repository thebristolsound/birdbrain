import type { Node as PMNode } from '@tiptap/pm/model'
import type { Editor } from '@tiptap/react'
import { clipToHost } from '@renderer/components/notes/selection/useNoteSelection'

/**
 * What a leaf contributes to a selected passage. A Mention gives its stored
 * label without the chip's sigil or its 30-character cut: neither is in any
 * captured page, so a Selector holding them would match nothing (#884).
 */
function selectionLeafText(node: PMNode): string {
  if (node.type.name === 'hardBreak') return '\n'
  if (node.type.name !== 'mention') return ''
  return node.attrs.label || node.attrs.targetType || ''
}

/**
 * The note's own text for a native range, read from the document rather than
 * from the rendered page. The positions lean outward, so a range that starts
 * or ends inside a chip takes in the whole Mention.
 */
export function noteRangeText({ view }: Editor, range: Range): string {
  // posAtDOM needs nodes the editor drew, and the selection's host is wider.
  const inside = clipToHost(range, view.dom)
  if (inside.collapsed) return ''
  const from = view.posAtDOM(inside.startContainer, inside.startOffset, -1)
  const to = view.posAtDOM(inside.endContainer, inside.endOffset, 1)
  return view.state.doc.textBetween(from, to, '\n', selectionLeafText)
}
