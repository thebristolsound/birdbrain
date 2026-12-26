import type { ComponentPropsWithRef } from 'react'
import { Tooltip } from '@renderer/components/ui'

// Radix describes a trigger by its open tooltip. Here that text is already the mark's name, so
// the description is dropped or a screen reader would read it twice.
function Mark(props: ComponentPropsWithRef<'span'>) {
  return (
    <span
      {...props}
      aria-describedby={undefined}
      className="inline-flex h-3.5 w-3.5 shrink-0 cursor-help items-center justify-center rounded-full border border-border-strong font-mono text-[10px] font-bold text-text-muted"
    >
      i
    </span>
  )
}

// The "i" beside a line, holding the detail behind it. The text is its tooltip and its accessible
// name.
export function InfoTip({ text }: { text: string }) {
  return (
    <Tooltip content={text}>
      <Mark tabIndex={0} role="img" aria-label={text} />
    </Tooltip>
  )
}
