import { afterEach, beforeEach, expect, it, vi } from 'vitest'
// @ts-expect-error - build script with no type declarations; the tsconfigs exclude scripts/
import { startBudget } from '../scripts/package-smoke-budget.mjs'

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

it('gives a wait its own limit while the budget covers it', () => {
  const timeLeft = startBudget(270_000)
  vi.advanceTimersByTime(180_000)
  expect(timeLeft(90_000)).toBe(90_000)
})

it('cuts a wait to what is left of the budget', () => {
  const timeLeft = startBudget(270_000)
  vi.advanceTimersByTime(200_000)
  expect(timeLeft(90_000)).toBe(70_000)
  expect(timeLeft()).toBe(70_000)
})

it('never answers 0 or less, which a timeout reads as no limit', () => {
  const timeLeft = startBudget(270_000)
  vi.advanceTimersByTime(270_000)
  expect(timeLeft(90_000)).toBe(1)
  vi.advanceTimersByTime(60_000)
  expect(timeLeft()).toBe(1)
})
