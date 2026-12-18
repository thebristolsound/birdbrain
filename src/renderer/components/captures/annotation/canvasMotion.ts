import { animate } from 'motion'
import { REDUCE_MOTION_STORAGE_KEY } from '@renderer/hooks/useReduceMotion'

// Motion on the Konva stage, which has no CSS to carry it: a value is animated
// and written to the node on every frame.

export const ACCENT = '#4f52e0'
// The approved spring of the overhaul's motion rows.
export const SPRING = [0.34, 1.56, 0.64, 1] as const

/**
 * Read when an animation would start, as useReduceMotion reads it, so the
 * stage can be drawn where matchMedia does not exist.
 */
export function motionReduced(): boolean {
  if (localStorage.getItem(REDUCE_MOTION_STORAGE_KEY) === 'true') return true
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
}

interface Run {
  from: number
  to: number | number[]
  // Seconds, as motion takes them.
  duration: number
  ease?: 'linear' | 'easeOut' | readonly [number, number, number, number]
  delay?: number
  onUpdate: (value: number) => void
  onComplete?: () => void
}

/** Runs one value from `from` to `to`, and returns what stops it. */
export function run({ from, to, duration, ease = 'easeOut', delay, onUpdate, onComplete }: Run) {
  const controls = animate(from, to, {
    duration,
    delay,
    ease: typeof ease === 'string' ? ease : [...ease],
    onUpdate,
    onComplete
  })
  return () => controls.stop()
}
