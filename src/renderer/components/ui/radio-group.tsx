import type { ComponentProps } from 'react'
import { RadioGroup as RadioGroupPrimitive } from 'radix-ui'

// Radix moves focus on these keys without selecting, which would leave the group's tab stop on
// an option that is not the chosen one.
const FOCUS_ONLY_KEYS = ['Home', 'End', 'PageUp', 'PageDown']

/**
 * One choice out of a few, as one Tab stop whose arrow keys select. Name it with `aria-label` or
 * `aria-labelledby`.
 */
function RadioGroup({ onMouseDown, ...props }: ComponentProps<typeof RadioGroupPrimitive.Root>) {
  return (
    <RadioGroupPrimitive.Root
      data-slot="radio-group"
      onMouseDown={(event) => {
        onMouseDown?.(event)
        // A press beside the options would focus the group itself, which shows no focus ring and
        // does not answer the arrow keys.
        if (event.target === event.currentTarget) event.preventDefault()
      }}
      {...props}
    />
  )
}

function RadioGroupItem({
  onMouseDown,
  onKeyDown,
  ...props
}: ComponentProps<typeof RadioGroupPrimitive.Item>) {
  return (
    <RadioGroupPrimitive.Item
      data-slot="radio-group-item"
      onMouseDown={(event) => {
        onMouseDown?.(event)
        // Radix waits for the focus that follows a press. An option that already has focus gets
        // none, and the next Tab into the group would then stop short of the selected option.
        if (event.currentTarget === document.activeElement) event.preventDefault()
      }}
      onKeyDown={(event) => {
        onKeyDown?.(event)
        if (FOCUS_ONLY_KEYS.includes(event.key)) event.preventDefault()
      }}
      {...props}
    />
  )
}

export { RadioGroup, RadioGroupItem }
