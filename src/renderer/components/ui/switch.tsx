import type { ComponentProps } from 'react'
import { motion } from 'motion/react'
import { useReduceMotion } from '@renderer/hooks/useReduceMotion'
import { cn } from '@renderer/lib/utils'

// The knob's travel in its 28 px track, and its motion: 200 ms with a slight overshoot.
const KNOB_OFF = 2
const KNOB_ON = 14
const KNOB_MOTION = { duration: 0.2, ease: [0.34, 1.56, 0.64, 1] as const }

interface SwitchProps extends Omit<ComponentProps<'button'>, 'onChange' | 'role' | 'type'> {
  checked: boolean
  onChange: (checked: boolean) => void
}

/** An on and off switch. Name it with `aria-label` or `aria-labelledby`. */
export function Switch({ checked, onChange, className, ...props }: SwitchProps) {
  const reduce = useReduceMotion()
  return (
    <button
      {...props}
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={() => onChange(!checked)}
      className={cn(
        'relative inline-flex h-4 w-7 shrink-0 items-center rounded-full focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent',
        className
      )}
    >
      <span
        aria-hidden
        className={cn(
          'absolute inset-0 rounded-full',
          checked ? 'bg-accent-fill' : 'bg-control',
          !reduce && 'transition-colors duration-200'
        )}
      />
      <motion.span
        aria-hidden
        data-testid="switch-knob"
        className="absolute top-0.5 left-0 h-3 w-3 rounded-full bg-white"
        initial={false}
        animate={{ x: checked ? KNOB_ON : KNOB_OFF }}
        transition={reduce ? { duration: 0 } : KNOB_MOTION}
      />
    </button>
  )
}
