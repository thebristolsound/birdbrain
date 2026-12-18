import { useLayoutEffect, useRef, useState } from 'react'
import {
  cleanLabelText,
  labelLayout,
  LABEL_PAD_X,
  LABEL_PAD_Y,
  type Label
} from '@shared/annotationLabel'

interface Props {
  label: Label
  scale: number
  at: { x: number; y: number }
  onFinish: (text: string) => void
  onCancel: () => void
}

export function LabelField({ label, scale, at, onFinish, onCancel }: Props) {
  const ref = useRef<HTMLTextAreaElement>(null)
  const [text, setText] = useState(label.text)
  const { w, h, fontSize, lineHeight, ink } = labelLayout({ ...label, text })
  useLayoutEffect(() => {
    ref.current?.focus({ preventScroll: true })
    ref.current?.select()
  }, [])
  return (
    <textarea
      aria-label="Label text"
      ref={ref}
      rows={1}
      wrap={label.wrapWidth ? 'soft' : 'off'}
      className="absolute z-10 resize-none overflow-hidden rounded-[4px] border-0 font-body font-semibold outline-2 outline-offset-2 outline-accent"
      style={{
        left: at.x,
        top: at.y,
        transformOrigin: 'top left',
        transform: `scale(${scale})`,
        width: label.wrapWidth ?? Math.max(32, w + 2),
        height: Math.ceil(h),
        padding: `${LABEL_PAD_Y}px ${LABEL_PAD_X}px`,
        backgroundColor: label.color,
        color: ink,
        fontSize,
        lineHeight: `${lineHeight}px`
      }}
      value={text}
      // Pasted text can hold characters the report's SVG cannot carry; they never enter.
      onChange={(event) => setText(cleanLabelText(event.target.value))}
      onBlur={(event) => onFinish(cleanLabelText(event.currentTarget.value))}
      onKeyDown={(event) => {
        event.stopPropagation()
        if (event.nativeEvent.isComposing) return
        if ((event.key === 'Enter' && !event.shiftKey) || event.key === 'Escape') {
          event.preventDefault()
          if (event.key === 'Escape' && label.text) onCancel()
          else onFinish(text)
        }
      }}
    />
  )
}
