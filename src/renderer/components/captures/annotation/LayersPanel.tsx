import { motion } from 'motion/react'
import { Lock } from 'lucide-react'
import { HUE_CLASSES } from '@renderer/components/sharing/memberModel'
import { useReduceMotion } from '@renderer/hooks/useReduceMotion'
import { KEEPS_KEYS_ATTRIBUTE } from '@renderer/components/captures/annotation/keyboardShortcuts'
import { SPRING } from '@renderer/components/captures/annotation/canvasMotion'
import {
  LAYERS_FOOTER,
  LAYERS_HEADER,
  type LayerRow
} from '@renderer/components/captures/annotation/memberLayers'

// The knob's travel and its approved motion: 200 ms on the overhaul's spring.
const KNOB_OFF = 2
const KNOB_ON = 14
const KNOB_S = 0.2

interface Props {
  rows: LayerRow[]
  onSwitch: (installationId: string, hidden: boolean) => void
}

// The Layers tab of a Shared Case (#2547): each member's annotations on this Capture, with a
// switch that hides them from this Operator's view and changes nothing in the report.
export function LayersPanel({ rows, onSwitch }: Props) {
  const reduce = useReduceMotion()
  return (
    <div data-testid="layers-panel">
      <p className="px-5 py-3 text-xs text-text-muted">{LAYERS_HEADER}</p>
      <ul className="border-y border-border">
        {rows.map((row) => (
          <li
            key={row.key}
            data-testid="layers-row"
            data-kind={row.kind}
            data-member={row.key}
            className="flex items-center gap-3 border-b border-border px-5 py-3 last:border-b-0"
          >
            <span
              aria-hidden
              className={`grid h-7 w-7 shrink-0 place-items-center rounded-full border font-mono text-[10px] font-semibold ${HUE_CLASSES[row.hue].chip} ${HUE_CLASSES[row.hue].text}`}
            >
              {row.code.slice(0, 2)}
            </span>
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="flex min-w-0 items-center gap-1.5">
                <span className="truncate text-xs font-semibold text-text-primary">{row.name}</span>
                {row.kind === 'self' && (
                  <span className="rounded-full bg-elevated px-1.5 text-[10px] text-text-muted">
                    You
                  </span>
                )}
                {row.kind !== 'self' && row.kind !== 'none' && (
                  <span className="flex shrink-0 items-center gap-0.5 rounded-full border border-border px-1.5 text-[10px] text-text-muted">
                    <Lock aria-hidden className="h-2.5 w-2.5" />
                    Read-only
                  </span>
                )}
              </span>
              <span data-testid="layers-row-line" className="text-[11px] text-text-muted">
                {row.line}
              </span>
            </span>
            {row.switchable && (
              <button
                type="button"
                role="switch"
                {...{ [KEEPS_KEYS_ATTRIBUTE]: 'Space' }}
                aria-checked={!row.hidden}
                aria-label={`Show ${row.name}'s annotations`}
                onClick={() => onSwitch(row.key, !row.hidden)}
                className="relative inline-flex h-4 w-7 shrink-0 items-center rounded-full focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
              >
                <span
                  aria-hidden
                  className={`absolute inset-0 rounded-full ${row.hidden ? 'bg-control' : 'bg-accent-fill'} ${reduce ? '' : 'transition-colors duration-200'}`}
                />
                <motion.span
                  aria-hidden
                  data-testid="layers-switch-knob"
                  className="absolute top-0.5 left-0 h-3 w-3 rounded-full bg-white"
                  initial={false}
                  animate={{ x: row.hidden ? KNOB_OFF : KNOB_ON }}
                  transition={reduce ? { duration: 0 } : { duration: KNOB_S, ease: [...SPRING] }}
                />
              </button>
            )}
          </li>
        ))}
      </ul>
      <p className="px-5 py-3 text-[11px] text-text-muted">{LAYERS_FOOTER}</p>
    </div>
  )
}
