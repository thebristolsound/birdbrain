import type { ComponentType, ReactNode } from 'react'
import { motion } from 'motion/react'
import { useSonner } from 'sonner'
import {
  ArrowLeft,
  Eye,
  EyeOff,
  Hand,
  Highlighter,
  MapPin,
  Minus,
  MousePointer2,
  Pencil,
  Plus,
  Redo2,
  Square,
  Trash2,
  Undo2
} from 'lucide-react'
import type { AnnotationTool } from '@renderer/components/captures/annotation/useAnnotationEditor'
import { useReduceMotion } from '@renderer/hooks/useReduceMotion'

type IconComponent = ComponentType<{ size?: number; strokeWidth?: number }>

// The two icons drawn for the annotation design, on lucide's 24 x 24 grid.
function ArrowIcon({ size = 16, strokeWidth = 2 }: { size?: number; strokeWidth?: number }) {
  return (
    <svg
      aria-hidden
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M6 18 18 6M9 6h9v9" />
    </svg>
  )
}

function RedactionIcon({ size = 16, strokeWidth = 2 }: { size?: number; strokeWidth?: number }) {
  return (
    <svg
      aria-hidden
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <rect x="3" y="6" width="18" height="12" rx="1.5" />
      <path d="M7 18 13 6M12 18 18 6" />
    </svg>
  )
}

interface ToolSpec {
  tool: AnnotationTool
  label: string
  tooltip: string
  shortcut: string
  Icon: IconComponent
}

function spec(
  tool: AnnotationTool,
  label: string,
  shortcut: string,
  Icon: IconComponent,
  tooltip = label
): ToolSpec {
  return { tool, label, tooltip, shortcut, Icon }
}

// In the design's order, one group per run between dividers.
const TOOL_GROUPS: ToolSpec[][] = [
  [spec('hand', 'Hand', 'Space', Hand), spec('select', 'Select', 'V', MousePointer2)],
  [
    spec('rect', 'Rectangle', 'R', Square),
    spec('arrow', 'Arrow', 'A', ArrowIcon),
    spec('highlight', 'Highlight', 'H', Highlighter)
  ],
  [spec('pin', 'Pin', 'P', MapPin)],
  [spec('redact', 'Redaction', 'X', RedactionIcon, 'Redaction: hidden in the report only')]
]

// The hint above the bar names the active tool's gesture.
export const TOOL_HINTS: Record<AnnotationTool, string> = {
  hand: 'Drag to pan',
  select: 'Click to select. Drag to move.',
  rect: 'Drag to draw. Shift for a square.',
  arrow: 'Drag from tail to point. Shift snaps to 45°.',
  highlight: 'Drag across text',
  pin: 'Click to drop a pin',
  redact: 'Drag over what the report should hide. The Capture keeps the original.'
}

export const HIDDEN_HINT = 'Annotations hidden'
export const HIDDEN_TOOL_TOOLTIP = 'Show annotations to draw'

// Hand and Select work on hidden annotations; the drawing tools do not.
export function isDrawingTool(tool: AnnotationTool): boolean {
  return tool !== 'hand' && tool !== 'select'
}

const COLORS = ['#ef4444', '#f59e0b', '#22c55e', '#3b82f6', '#a855f7', '#000000', '#ffffff']

const RISE = [0.16, 0.84, 0.32, 1] as const

function Kbd({ children }: { children: ReactNode }) {
  return (
    <kbd className="rounded-sm border border-border-strong px-1 font-mono text-[10px] leading-4 text-text-muted">
      {children}
    </kbd>
  )
}

/**
 * A control's name and key, shown 350 ms into a hover or on keyboard focus. Hidden from the
 * accessibility tree: the control carries the name as its label and the key as
 * `aria-keyshortcuts`.
 */
export function Tooltip({
  label,
  shortcut,
  side = 'top'
}: {
  label: string
  shortcut?: string
  side?: 'top' | 'bottom'
}) {
  const reduce = useReduceMotion()
  const place =
    side === 'top'
      ? 'bottom-full mb-2 translate-y-1 group-hover:translate-y-0 group-has-[:focus-visible]:translate-y-0'
      : 'top-full mt-2 -translate-y-1 group-hover:translate-y-0 group-has-[:focus-visible]:translate-y-0'
  const motionClass = reduce
    ? ''
    : 'transition-[opacity,translate] duration-[180ms] ease-out group-hover:delay-[350ms]'
  return (
    <span
      aria-hidden
      data-testid="annotation-tooltip"
      className={`pointer-events-none absolute left-1/2 z-30 flex -translate-x-1/2 items-center gap-1.5 whitespace-nowrap rounded-md border border-border-strong bg-elevated px-2 py-1 text-[11px] text-text-primary opacity-0 shadow-[var(--shadow-menu)] group-hover:opacity-100 group-has-[:focus-visible]:opacity-100 ${place} ${motionClass}`}
    >
      {label}
      {shortcut && <Kbd>{shortcut}</Kbd>}
    </span>
  )
}

function toolButtonClass(active: boolean, reduce: boolean): string {
  return [
    'relative flex h-8 w-8 shrink-0 items-center justify-center rounded-md',
    'disabled:cursor-not-allowed disabled:opacity-35',
    reduce
      ? ''
      : 'transition-[background-color,color,scale] duration-150 active:scale-[0.92] active:duration-[120ms] disabled:active:scale-100',
    active
      ? 'text-accent'
      : 'text-text-muted enabled:hover:bg-hover enabled:hover:text-text-primary'
  ].join(' ')
}

function Divider() {
  return <span aria-hidden className="mx-1 h-5 w-px shrink-0 bg-border" />
}

interface BarProps {
  tool: AnnotationTool
  setTool: (t: AnnotationTool) => void
  color: string
  setColor: (c: string) => void
  strokeWidth: number
  setStrokeWidth: (w: number) => void
  overlayVisible: boolean
  setOverlayVisible: (next: boolean) => void
  // Preview report is on, and nothing draws.
  previewing: boolean
  styleOpen: boolean
  setStyleOpen: (open: boolean) => void
}

/** The tools while annotating: a bar centered 16 pixels above the viewer's bottom edge. */
export function CaptureViewerToolbar({
  tool,
  setTool,
  color,
  setColor,
  strokeWidth,
  setStrokeWidth,
  overlayVisible,
  setOverlayVisible,
  previewing,
  styleOpen,
  setStyleOpen
}: BarProps) {
  const reduce = useReduceMotion()
  const EyeIcon = overlayVisible ? Eye : EyeOff
  const eyeLabel = overlayVisible ? 'Hide annotations' : 'Show annotations'

  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-4 z-20 flex justify-center px-3">
      <motion.div
        role="toolbar"
        aria-label="Annotation tools"
        data-testid="annotation-bar"
        initial={reduce ? false : { opacity: 0, y: 24 }}
        animate={{ opacity: 1, y: 0 }}
        exit={reduce ? undefined : { opacity: 0, y: 24 }}
        transition={reduce ? { duration: 0 } : { duration: 0.32, ease: RISE }}
        className="pointer-events-auto flex h-[46px] max-w-full items-center gap-0.5 rounded-lg border border-border-strong bg-elevated px-[7px] shadow-[var(--shadow-menu)]"
      >
        {TOOL_GROUPS.map((group, i) => (
          <div key={group[0].tool} className="flex items-center gap-0.5">
            {i > 0 && <Divider />}
            {group.map(({ tool: key, label, tooltip, shortcut, Icon }) => {
              const active = tool === key
              const disabled = (!overlayVisible || previewing) && isDrawingTool(key)
              const hiddenOnly = disabled && !previewing
              return (
                <span key={key} className="group relative">
                  <button
                    type="button"
                    aria-label={label}
                    aria-pressed={active}
                    aria-keyshortcuts={shortcut}
                    disabled={disabled}
                    onClick={() => setTool(active && key === 'hand' ? 'select' : key)}
                    className={toolButtonClass(active, reduce)}
                  >
                    {active && (
                      <motion.span
                        aria-hidden
                        layoutId="annotation-active-tool"
                        transition={
                          reduce ? { duration: 0 } : { duration: 0.32, ease: [0.22, 1.2, 0.36, 1] }
                        }
                        className="absolute inset-0 rounded-md bg-accent-subtle"
                      />
                    )}
                    <span className="relative">
                      <Icon size={16} strokeWidth={2} />
                    </span>
                  </button>
                  <Tooltip
                    label={hiddenOnly ? HIDDEN_TOOL_TOOLTIP : tooltip}
                    shortcut={disabled ? undefined : shortcut}
                  />
                </span>
              )
            })}
          </div>
        ))}

        <Divider />

        <span className="group relative">
          <button
            type="button"
            aria-label="Color and stroke"
            aria-expanded={styleOpen}
            onClick={() => setStyleOpen(!styleOpen)}
            className={`flex h-8 shrink-0 items-center gap-1.5 rounded-md px-1.5 text-[11px] text-text-muted enabled:hover:bg-hover enabled:hover:text-text-primary ${styleOpen ? 'bg-hover' : ''}`}
          >
            <span
              className="h-4 w-4 rounded-full border-2 border-card"
              style={{ backgroundColor: color, boxShadow: '0 0 0 1px var(--color-border-strong)' }}
            />
            <span className="tabular-nums">{strokeWidth} px</span>
          </button>
          {!styleOpen && <Tooltip label="Color and stroke" />}
          {styleOpen && (
            <motion.div
              data-testid="annotation-style-panel"
              initial={reduce ? false : { opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              transition={reduce ? { duration: 0 } : { duration: 0.15, ease: RISE }}
              className="absolute bottom-full left-1/2 mb-3 w-60 -translate-x-1/2 rounded-lg border border-border-strong bg-elevated p-3 shadow-[var(--shadow-menu)]"
            >
              <div className="mb-2 text-[10px] font-semibold uppercase tracking-wider text-text-muted">
                Color
              </div>
              <div className="mb-3 flex items-center gap-1.5">
                {COLORS.map((c) => {
                  const selected = c === color
                  return (
                    <button
                      key={c}
                      type="button"
                      aria-label={`Color ${c}`}
                      aria-current={selected ? 'true' : undefined}
                      onClick={() => setColor(c)}
                      className={[
                        'h-5 w-5 rounded-full border border-border',
                        selected ? 'ring-2 ring-accent ring-offset-1 ring-offset-elevated' : ''
                      ].join(' ')}
                      style={{ backgroundColor: c }}
                    />
                  )
                })}
              </div>
              <div className="mb-2 text-[10px] font-semibold uppercase tracking-wider text-text-muted">
                Stroke
              </div>
              <label className="flex items-center gap-2 text-xs text-text-muted">
                <span>Stroke</span>
                <input
                  type="range"
                  min={1}
                  max={10}
                  value={strokeWidth}
                  onChange={(e) => setStrokeWidth(Number(e.target.value))}
                  className="w-24 accent-accent"
                />
                <span className="tabular-nums text-text-secondary">{strokeWidth} px</span>
              </label>
            </motion.div>
          )}
        </span>

        <Divider />

        <span className="group relative">
          <button
            type="button"
            aria-label={eyeLabel}
            aria-pressed={!overlayVisible}
            disabled={previewing}
            onClick={() => setOverlayVisible(!overlayVisible)}
            className={toolButtonClass(false, reduce)}
          >
            <EyeIcon size={16} strokeWidth={2} />
          </button>
          <Tooltip label={eyeLabel} />
        </span>
      </motion.div>
    </div>
  )
}

function selectionHint(count: number): string {
  return `${count} selected. Drag to move. Delete removes.`
}

/**
 * The active tool's gesture, in a pill above the bar, or what several selected annotations take.
 * It steps aside while a shape is being drawn and while a toast shows, which sits in the same
 * place.
 */
export function ToolHint({
  tool,
  overlayVisible,
  drawing,
  selectedCount = 0
}: {
  tool: AnnotationTool
  overlayVisible: boolean
  drawing: boolean
  selectedCount?: number
}) {
  const reduce = useReduceMotion()
  const { toasts } = useSonner()
  if (drawing || toasts.length > 0) return null
  // Hiding puts any drawing tool down, so while hidden the hint says why none will draw.
  const text = !overlayVisible
    ? HIDDEN_HINT
    : selectedCount > 1
      ? selectionHint(selectedCount)
      : TOOL_HINTS[tool]
  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-[74px] z-20 flex justify-center px-3">
      <motion.div
        key={text}
        role="status"
        data-testid="annotation-hint"
        initial={reduce ? false : { opacity: 0, y: 6 }}
        animate={{ opacity: 1, y: 0 }}
        exit={reduce ? undefined : { opacity: 0, y: 6 }}
        transition={reduce ? { duration: 0 } : { duration: 0.22, ease: RISE }}
        className="flex h-[30px] items-center rounded-full border border-border bg-elevated px-3.5 text-xs text-text-secondary shadow-[var(--shadow-menu)]"
      >
        {text}
      </motion.div>
    </div>
  )
}

function HeaderIconButton({
  label,
  title,
  onClick,
  disabled,
  children
}: {
  label: string
  title?: string
  onClick: () => void
  disabled?: boolean
  children: ReactNode
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={title ?? label}
      onClick={onClick}
      disabled={disabled}
      className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-text-muted hover:bg-hover hover:text-text-primary disabled:opacity-35 disabled:hover:bg-transparent"
    >
      {children}
    </button>
  )
}

interface HeaderProps {
  title: string
  onBack: () => void
  canUndo: boolean
  canRedo: boolean
  onUndo: () => void
  onRedo: () => void
  canDelete: boolean
  onDelete: () => void
  previewing: boolean
  onPreviewChange: (next: boolean) => void
  scale: number
  zoomIn: () => void
  zoomOut: () => void
  fit: () => void
  onDone: () => void
}

/** The viewer's header while annotating: history and zoom, and Done to go back to reading. */
export function AnnotatingHeader({
  title,
  onBack,
  canUndo,
  canRedo,
  onUndo,
  onRedo,
  canDelete,
  onDelete,
  previewing,
  onPreviewChange,
  scale,
  zoomIn,
  zoomOut,
  fit,
  onDone
}: HeaderProps) {
  const reduce = useReduceMotion()
  return (
    <motion.div
      data-testid="annotating-header"
      initial={reduce ? false : { opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={reduce ? { duration: 0 } : { duration: 0.22 }}
      className="flex h-11 shrink-0 items-center gap-1.5 border-b border-border px-3 @xl/viewer:gap-2.5"
    >
      <HeaderIconButton label="Back" onClick={onBack}>
        <ArrowLeft className="h-3.5 w-3.5" />
      </HeaderIconButton>
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <span className="min-w-0 truncate text-sm font-medium text-text-primary">{title}</span>
        <span className="flex shrink-0 items-center gap-1 rounded-full bg-accent-subtle px-2 py-0.5 text-[11px] font-medium text-accent">
          <Pencil aria-hidden className="h-3 w-3" />
          Annotating
        </span>
      </div>
      <span className="group relative shrink-0">
        <button
          type="button"
          role="switch"
          aria-checked={previewing}
          aria-label="Preview report"
          onClick={() => onPreviewChange(!previewing)}
          className="flex h-7 items-center gap-2 rounded-md px-1.5 text-xs text-text-secondary hover:bg-hover hover:text-text-primary"
        >
          <span
            aria-hidden
            className={`relative inline-flex h-4 w-7 shrink-0 items-center rounded-full ${previewing ? 'bg-accent-fill' : 'bg-control'} ${reduce ? '' : 'transition-colors'}`}
          >
            <span
              className={`inline-block h-3 w-3 rounded-full bg-white ${previewing ? 'translate-x-[14px]' : 'translate-x-0.5'} ${reduce ? '' : 'transition-transform'}`}
            />
          </span>
          <span className="hidden @xl/viewer:inline">Preview report</span>
        </button>
        <Tooltip label="As report.html will show it" side="bottom" />
      </span>
      <Divider />
      <HeaderIconButton label="Undo" title="Undo (Ctrl+Z)" onClick={onUndo} disabled={!canUndo}>
        <Undo2 size={16} strokeWidth={2} />
      </HeaderIconButton>
      <HeaderIconButton
        label="Redo"
        title="Redo (Ctrl+Shift+Z)"
        onClick={onRedo}
        disabled={!canRedo}
      >
        <Redo2 size={16} strokeWidth={2} />
      </HeaderIconButton>
      <HeaderIconButton
        label="Delete selected shape"
        title="Delete selected (Del/Backspace)"
        onClick={onDelete}
        disabled={!canDelete}
      >
        <Trash2 size={16} strokeWidth={2} />
      </HeaderIconButton>
      <Divider />
      <HeaderIconButton label="Zoom out" title="Zoom out (−)" onClick={zoomOut}>
        <Minus size={16} strokeWidth={2} />
      </HeaderIconButton>
      <button
        type="button"
        aria-label="Fit"
        title="Fit width (0)"
        onClick={fit}
        className="h-7 min-w-[3rem] shrink-0 rounded-md px-1.5 text-xs tabular-nums text-text-secondary hover:bg-hover hover:text-text-primary"
      >
        {Math.round(scale * 100)}%
      </button>
      <HeaderIconButton label="Zoom in" title="Zoom in (+)" onClick={zoomIn}>
        <Plus size={16} strokeWidth={2} />
      </HeaderIconButton>
      <Divider />
      <button
        type="button"
        aria-keyshortcuts="Escape"
        onClick={onDone}
        className="flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-control bg-card px-2.5 text-xs font-medium text-text-primary hover:bg-hover"
      >
        Done
        <Kbd>Esc</Kbd>
      </button>
    </motion.div>
  )
}

/** Starts annotating. Its tooltip names the key, as each tool's does. */
export function AnnotateButton({ onClick, disabled }: { onClick: () => void; disabled: boolean }) {
  return (
    <span className="group relative shrink-0">
      <button
        type="button"
        data-testid="annotate-button"
        aria-label="Annotate"
        aria-keyshortcuts="E"
        onClick={onClick}
        disabled={disabled}
        className="flex h-7 items-center gap-1.5 rounded-md bg-accent-fill px-2 text-xs font-medium text-white hover:bg-accent-fill-hover disabled:pointer-events-none disabled:opacity-50 @xl/viewer:px-[11px]"
      >
        <Pencil aria-hidden className="h-3.5 w-3.5" />
        <span className="hidden @xl/viewer:inline">Annotate</span>
      </button>
      {!disabled && <Tooltip label="Annotate" shortcut="E" side="bottom" />}
    </span>
  )
}
