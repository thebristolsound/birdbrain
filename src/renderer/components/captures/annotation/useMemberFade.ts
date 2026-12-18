import { useEffect, useState } from 'react'
import { useReduceMotion } from '@renderer/hooks/useReduceMotion'
import { run } from '@renderer/components/captures/annotation/canvasMotion'

// A member switched off in Layers fades out in 250 ms, and back in when switched on (#2547).
const FADE_S = 0.25

/**
 * How far each member's annotations show, 0 to 1, by installation id: 0 for a member switched
 * off, 1 for one switched on, and the value between while one fades. A member seen for the first
 * time shows at once, and with reduced motion so does every switch.
 */
export function useMemberFade(
  ids: readonly string[],
  hidden: readonly string[]
): Record<string, number> {
  const reduce = useReduceMotion()
  const target = (id: string) => (hidden.includes(id) ? 0 : 1)
  const targets = ids.map((id) => `${id}:${target(id)}`).join(' ')
  // Each member's strength when no fade runs: the target the last one reached.
  const [settled, setSettled] = useState<Record<string, number>>({})
  // The strength of a member whose fade is running, or was cut short.
  const [fading, setFading] = useState<Record<string, number>>({})

  const stale = ids.filter((id) => !(id in settled) || (reduce && settled[id] !== target(id)))
  if (stale.length > 0) {
    setSettled((held) => ({ ...held, ...Object.fromEntries(stale.map((id) => [id, target(id)])) }))
  }

  useEffect(() => {
    if (reduce) return
    const stops: Array<() => void> = []
    for (const id of ids) {
      const to = target(id)
      const from = fading[id] ?? settled[id] ?? to
      if (from === to) continue
      stops.push(
        run({
          from,
          to,
          duration: FADE_S,
          onUpdate: (value) => setFading((held) => ({ ...held, [id]: value })),
          onComplete: () => {
            setSettled((held) => ({ ...held, [id]: to }))
            setFading((held) => {
              const rest = { ...held }
              delete rest[id]
              return rest
            })
          }
        })
      )
    }
    return () => stops.forEach((stop) => stop())
    // The targets string holds every id and its target; a fade starts from where the render that
    // changed them left each member.
  }, [targets, reduce])

  return Object.fromEntries(
    ids.map((id) => [id, reduce ? target(id) : (fading[id] ?? settled[id] ?? target(id))])
  )
}
