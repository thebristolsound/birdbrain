import { Lock } from 'lucide-react'
import { Switch } from '@renderer/components/ui'
import { HUE_CLASSES } from '@renderer/components/sharing/memberModel'
import { KEEPS_KEYS_ATTRIBUTE } from '@renderer/components/captures/annotation/keyboardShortcuts'
import {
  LAYERS_FOOTER,
  LAYERS_HEADER,
  type LayerRow
} from '@renderer/components/captures/annotation/memberLayers'

interface Props {
  rows: LayerRow[]
  onSwitch: (installationId: string, hidden: boolean) => void
}

// The Layers tab of a Shared Case (#2547): each member's annotations on this Capture, with a
// switch that hides them from this Operator's view and changes nothing in the report.
export function LayersPanel({ rows, onSwitch }: Props) {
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
              <Switch
                {...{ [KEEPS_KEYS_ATTRIBUTE]: 'Space' }}
                aria-label={`Show ${row.name}'s annotations`}
                checked={!row.hidden}
                onChange={(shown) => onSwitch(row.key, !shown)}
              />
            )}
          </li>
        ))}
      </ul>
      <p className="px-5 py-3 text-[11px] text-text-muted">{LAYERS_FOOTER}</p>
    </div>
  )
}
