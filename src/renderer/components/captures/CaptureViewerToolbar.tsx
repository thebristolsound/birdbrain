import { useEffect, useRef, type ComponentType, type ReactNode } from 'react'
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
  Type,
  Undo2
} from 'lucide-react'
import type { LabelSize } from '@shared/types'
import type { AnnotationTool } from '@renderer/components/captures/annotation/useAnnotationEditor'
import type { ToolbarPosition } from '@renderer/components/captures/annotation/toolbarPosition'
import { ANNOTATION_COLORS } from '@renderer/components/captures/annotation/toolColors'
import { RedactionIcon } from '@renderer/components/captures/annotation/RedactionIcon'
import {
  REDACTION_TEXT,
  type RedactionScope
} from '@renderer/components/captures/annotation/redactionScope'
import { useReduceMotion } from '@renderer/hooks/useReduceMotion'
import { TOAST_OFFSET, TOAST_OFFSET_OVER_BAR } from '@renderer/components/ui/toaster'

type IconComponent = ComponentType<{ size?: number; strokeWidth?: number }>

// Drawn for the annotation design, on lucide's 24 x 24 grid, as RedactionIcon is.
function DrawIcon({ size = 16, strokeWidth = 2 }: { size?: number; strokeWidth?: number }) {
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
      <path d="M3 17c3-3 4.5-9 8-9 3 0 1 7 4 7s4-4 6-5" />
    </svg>
  )
}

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

// The toolbar's last button, which moves the tools: a window with the rail drawn in, or the bar.
function DockIcon({ to }: { to: ToolbarPosition }) {
  return (
    <svg
      aria-hidden
      width={16}
      height={16}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d={to === 'rail' ? 'M8.5 4v16' : 'M8 16h8'} />
    </svg>
  )
}

// Says what the button will do next.
export const DOCK_LABELS: Record<ToolbarPosition, string> = {
  rail: 'Dock tools to the side',
  bar: 'Show tools as a bar'
}

interface ToolSpec {
  tool: AnnotationTool
  label: string
  shortcut: string
  Icon: IconComponent
}

function spec(
  tool: AnnotationTool,
  label: string,
  shortcut: string,
  Icon: IconComponent
): ToolSpec {
  return { tool, label, shortcut, Icon }
}

// In the design's order, one group per run between dividers.
const TOOL_GROUPS: ToolSpec[][] = [
  [spec('hand', 'Hand', 'Space', Hand), spec('select', 'Select', 'V', MousePointer2)],
  [
    spec('rect', 'Rectangle', 'R', Square),
    spec('arrow', 'Arrow', 'A', ArrowIcon),
    spec('highlight', 'Highlight', 'H', Highlighter),
    spec('label', 'Text label', 'T', Type),
    spec('draw', 'Free-draw', 'D', DrawIcon)
  ],
  [spec('pin', 'Pin', 'P', MapPin)],
  // Its tooltip names the export that hides what it covers (REDACTION_TEXT).
  [spec('redact', 'Redaction', 'X', RedactionIcon)]
]

// The hint above the bar names the active tool's gesture. The Redaction's is in REDACTION_TEXT.
export const TOOL_HINTS: Record<Exclude<AnnotationTool, 'redact'>, string> = {
  hand: 'Drag to pan',
  select: 'Click to select. Drag to move.',
  rect: 'Drag to draw. Shift for a square.',
  arrow: 'Drag from tail to point. Shift snaps to 45°.',
  highlight: 'Drag across text',
  label: 'Click to place. Enter to finish.',
  draw: 'Drag to draw',
  pin: 'Click to drop a pin'
}

export const HIDDEN_HINT = 'Annotations hidden'
// Not approved yet: the same, when the Operator's own are switched off in Layers (#2547).
export const OWN_HIDDEN_HINT = 'Your annotations are off in Layers'

// The docked tools' rail, which the image is laid out beside.
export const TOOL_RAIL_WIDTH = 44
// One row of the bar: its 32 px buttons, 6 px of padding and a 1 px border on each side. In a
// narrow viewer the bar wraps to more rows, and the hint rises with its top.
const BAR_ROW_HEIGHT = 46
export const HIDDEN_TOOL_TOOLTIP = 'Show annotations to draw'

// Hand and Select work on hidden annotations; the drawing tools do not.
export function isDrawingTool(tool: AnnotationTool): boolean {
  return tool !== 'hand' && tool !== 'select'
}

// The design system's spring, for the ring that moves to the chosen color.
const SPRING = [0.34, 1.56, 0.64, 1] as const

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
  side?: 'top' | 'bottom' | 'right'
}) {
  const reduce = useReduceMotion()
  const motionClass = reduce
    ? ''
    : 'transition-[opacity,translate] duration-[180ms] ease-out group-hover:delay-[350ms]'
  return (
    <span
      aria-hidden
      data-testid="annotation-tooltip"
      className={`pointer-events-none absolute z-30 flex items-center gap-1.5 whitespace-nowrap rounded-md border border-border-strong bg-elevated px-2 py-1 text-[11px] text-text-primary opacity-0 shadow-[var(--shadow-menu)] group-hover:opacity-100 group-has-[:focus-visible]:opacity-100 ${TOOLTIP_PLACE[side]} ${motionClass}`}
    >
      {label}
      {shortcut && <Kbd>{shortcut}</Kbd>}
    </span>
  )
}

// Each side slides 4 pixels in from the control as the tooltip fades in.
const TOOLTIP_PLACE = {
  top: 'bottom-full left-1/2 mb-2 -translate-x-1/2 translate-y-1 group-hover:translate-y-0 group-has-[:focus-visible]:translate-y-0',
  bottom:
    'top-full left-1/2 mt-2 -translate-x-1/2 -translate-y-1 group-hover:translate-y-0 group-has-[:focus-visible]:translate-y-0',
  right:
    'left-full top-1/2 ml-2 -translate-y-1/2 -translate-x-1 group-hover:translate-x-0 group-has-[:focus-visible]:translate-x-0'
}

// A dimmed tool stays pressable, so pressing it can point at the eye; it is marked disabled for
// assistive technology instead.
function toolButtonClass(active: boolean, reduce: boolean, dimmed = false): string {
  return [
    'relative flex h-8 w-8 shrink-0 items-center justify-center rounded-md',
    dimmed ? 'cursor-not-allowed opacity-35' : '',
    reduce || dimmed
      ? ''
      : 'transition-[background-color,color,scale] duration-150 active:scale-[0.92] active:duration-[120ms]',
    active
      ? 'text-accent'
      : dimmed
        ? 'text-text-muted'
        : 'text-text-muted hover:bg-hover hover:text-text-primary'
  ].join(' ')
}

function Divider({ across = false }: { across?: boolean }) {
  return (
    <span
      aria-hidden
      className={`shrink-0 bg-border ${across ? 'my-1 h-px w-5' : 'mx-1 h-5 w-px'}`}
    />
  )
}

function eyeFor(visible: boolean) {
  return visible
    ? { eyeLabel: 'Hide annotations', EyeIcon: Eye }
    : { eyeLabel: 'Show annotations', EyeIcon: EyeOff }
}

interface BarProps {
  position: ToolbarPosition
  onTogglePosition: () => void
  // The bar rises from the edge when annotating starts, and a short way when it comes off the rail.
  fromRail?: boolean
  onBarHeight?: (height: number) => void
  tool: AnnotationTool
  setTool: (t: AnnotationTool) => void
  color: string
  setColor: (c: string) => void
  // No color for a pin or a Redaction, nor for selected annotations that take none.
  offersColor: boolean
  strokeWidth: number
  setStrokeWidth: (w: number) => void
  showStroke?: boolean
  size?: LabelSize
  setSize?: (size: LabelSize) => void
  overlayVisible: boolean
  // The Operator's own annotations are switched off in Layers, which dims the drawing tools too.
  ownHidden?: boolean
  setOverlayVisible: (next: boolean) => void
  // Preview report is on, and nothing draws.
  previewing: boolean
  // How many times a dimmed tool was pressed; each nudges the eye.
  eyeNudges: number
  onDimmedTool: () => void
  styleOpen: boolean
  setStyleOpen: (open: boolean) => void
  // Which export hides what a Redaction covers, for the tool's tooltip.
  redactionScope?: RedactionScope
  // Every tool, the style button and the eye dimmed, as while the stored annotations are loading;
  // the dock button still moves the tools.
  disabled?: boolean
}

/**
 * The tools while annotating: a bar centered 16 pixels above the viewer's bottom edge, or a rail
 * 44 pixels wide down the viewer's left side. The rail is laid out beside the image, not over it.
 */
export function CaptureViewerToolbar(props: BarProps) {
  const { position, fromRail = false, onBarHeight } = props
  const rise = fromRail ? 12 : 24
  const reduce = useReduceMotion()
  const barRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const bar = barRef.current
    if (!bar || !onBarHeight) return
    const observer = new ResizeObserver(() => onBarHeight(bar.offsetHeight))
    observer.observe(bar)
    return () => observer.disconnect()
  }, [onBarHeight])
  if (position === 'rail') {
    return (
      <motion.div
        role="toolbar"
        aria-label="Annotation tools"
        aria-orientation="vertical"
        data-testid="annotation-rail"
        initial={reduce ? false : { opacity: 0, x: -8 }}
        animate={{ opacity: 1, x: 0 }}
        exit={reduce ? undefined : { opacity: 0, x: -8 }}
        transition={reduce ? { duration: 0 } : { duration: 0.24, ease: RISE }}
        style={{ width: TOOL_RAIL_WIDTH }}
        className="absolute inset-y-0 left-0 z-20 flex flex-col items-center gap-0.5 border-r border-border bg-surface px-1.5 py-2"
      >
        <ToolbarContents {...props} />
      </motion.div>
    )
  }
  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-4 z-20 flex justify-center px-3">
      <motion.div
        ref={barRef}
        role="toolbar"
        aria-label="Annotation tools"
        data-testid="annotation-bar"
        initial={reduce ? false : { opacity: 0, y: rise }}
        animate={{ opacity: 1, y: 0 }}
        exit={reduce ? undefined : { opacity: 0, y: rise }}
        transition={reduce ? { duration: 0 } : { duration: 0.32, ease: RISE }}
        className="pointer-events-auto flex min-h-[46px] max-w-full flex-wrap items-center justify-center gap-x-0.5 gap-y-1 rounded-lg border border-border-strong bg-elevated px-[7px] py-[6px] shadow-[var(--shadow-menu)]"
      >
        <ToolbarContents {...props} />
      </motion.div>
    </div>
  )
}

function ToolbarContents({
  position,
  onTogglePosition,
  tool,
  setTool,
  color,
  setColor,
  offersColor,
  strokeWidth,
  setStrokeWidth,
  showStroke,
  size,
  setSize,
  overlayVisible,
  ownHidden = false,
  setOverlayVisible,
  previewing,
  eyeNudges,
  onDimmedTool,
  styleOpen,
  setStyleOpen,
  redactionScope = 'report',
  disabled: locked = false
}: BarProps) {
  const reduce = useReduceMotion()
  const { eyeLabel, EyeIcon } = eyeFor(overlayVisible)
  const rail = position === 'rail'
  const side = rail ? 'right' : 'top'
  const next: ToolbarPosition = rail ? 'bar' : 'rail'

  return (
    <>
      {TOOL_GROUPS.map((group, i) => (
        <div key={group[0].tool} className={`flex items-center gap-0.5 ${rail ? 'flex-col' : ''}`}>
          {i > 0 && <Divider across={rail} />}
          {group.map(({ tool: key, label, shortcut, Icon }) => {
            const tooltip = key === 'redact' ? REDACTION_TEXT[redactionScope].tooltip : label
            const active = tool === key
            // The preview draws nothing: its drawing tools are off, not dimmed to point at the eye.
            const off = previewing && isDrawingTool(key)
            const dimmed = !off && (!overlayVisible || ownHidden) && isDrawingTool(key)
            return (
              <span key={key} className="group relative">
                <button
                  type="button"
                  aria-label={label}
                  aria-pressed={active}
                  aria-keyshortcuts={shortcut}
                  disabled={off || locked}
                  aria-disabled={dimmed || undefined}
                  onClick={() => {
                    if (dimmed) onDimmedTool()
                    else setTool(active && key === 'hand' ? 'select' : key)
                  }}
                  className={toolButtonClass(active, reduce, dimmed || off || locked)}
                >
                  {active && (
                    <motion.span
                      aria-hidden
                      // One per position: the tint slides between tools, not from the bar to the rail.
                      layoutId={`annotation-active-tool-${position}`}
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
                  label={dimmed ? HIDDEN_TOOL_TOOLTIP : tooltip}
                  shortcut={dimmed || off ? undefined : shortcut}
                  side={side}
                />
              </span>
            )
          })}
        </div>
      ))}

      {/* On the rail the swatch, the eye and the dock button sit together at its foot. */}
      <div
        className={rail ? 'mt-auto flex flex-col items-center gap-1' : 'flex items-center gap-0.5'}
      >
        {!rail && <Divider />}

        <span className="group relative">
          <button
            type="button"
            aria-label="Color and stroke"
            aria-expanded={styleOpen}
            disabled={locked}
            onClick={() => setStyleOpen(!styleOpen)}
            className={`flex shrink-0 items-center rounded-md text-text-muted enabled:hover:bg-hover enabled:hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-35 ${rail ? 'w-8 flex-col gap-0.5 py-1 text-[10px]' : 'h-8 gap-1.5 px-1.5 text-[11px]'} ${styleOpen ? 'bg-hover' : ''}`}
          >
            <span
              className="h-4 w-4 rounded-full border-2 border-card"
              style={{ backgroundColor: color, boxShadow: '0 0 0 1px var(--color-border-strong)' }}
            />
            <span className="tabular-nums">{size ?? `${strokeWidth} px`}</span>
          </button>
          {!styleOpen && <Tooltip label="Color and stroke" side={side} />}
          {styleOpen && (
            <motion.div
              data-testid="annotation-style-panel"
              initial={reduce ? false : rail ? { opacity: 0, x: -6 } : { opacity: 0, y: 6 }}
              animate={{ opacity: 1, x: 0, y: 0 }}
              transition={reduce ? { duration: 0 } : { duration: 0.15, ease: RISE }}
              className={`absolute w-56 rounded-lg border border-border-strong bg-elevated p-3 shadow-[var(--shadow-menu)] ${rail ? 'bottom-0 left-full ml-3' : 'bottom-full left-1/2 mb-3 -translate-x-1/2'}`}
            >
              {offersColor && (
                <>
                  <div className="mb-2 text-[10px] font-semibold uppercase tracking-wider text-text-muted">
                    Color
                  </div>
                  <div className="mb-3 flex items-center gap-[9px]">
                    {ANNOTATION_COLORS.map(({ name, value }) => {
                      const selected = value === color
                      return (
                        <button
                          key={value}
                          type="button"
                          aria-label={name}
                          aria-current={selected ? 'true' : undefined}
                          onClick={() => setColor(value)}
                          className={`relative h-[18px] w-[18px] shrink-0 rounded-full ${reduce ? '' : 'transition-[scale] duration-[140ms] ease-[cubic-bezier(.34,1.56,.64,1)] hover:scale-115'}`}
                        >
                          {selected && (
                            <motion.span
                              aria-hidden
                              layoutId={`annotation-color-ring-${position}`}
                              transition={
                                reduce ? { duration: 0 } : { duration: 0.14, ease: SPRING }
                              }
                              className="absolute -inset-[3px] rounded-full border-2 border-accent"
                            />
                          )}
                          <span
                            className="absolute inset-0 rounded-full"
                            style={{
                              backgroundColor: value,
                              boxShadow: 'inset 0 0 0 1px rgb(0 0 0 / 0.15)'
                            }}
                          />
                        </button>
                      )
                    })}
                  </div>
                </>
              )}
              {size && (
                <>
                  <div className="mb-2 text-[10px] font-semibold uppercase tracking-wider text-text-muted">
                    Size
                  </div>
                  <div className="flex rounded-md border border-border bg-surface p-0.5">
                    {(['S', 'M', 'L'] as const).map((value) => (
                      <button
                        key={value}
                        type="button"
                        aria-pressed={size === value}
                        onClick={() => setSize?.(value)}
                        className="flex-1 rounded py-1 text-xs text-text-secondary hover:bg-hover aria-pressed:bg-elevated aria-pressed:font-semibold aria-pressed:text-text-primary"
                      >
                        {value}
                      </button>
                    ))}
                  </div>
                  <p className="mt-2 text-[11px] text-text-muted">
                    Label text adapts to stay readable.
                  </p>
                </>
              )}
              {(showStroke ?? !size) && (
                <>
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
                </>
              )}
            </motion.div>
          )}
        </span>

        {!rail && <Divider />}

        <span className="group relative">
          <button
            type="button"
            aria-label={eyeLabel}
            aria-pressed={!overlayVisible}
            disabled={previewing || locked}
            aria-keyshortcuts="Shift+A"
            data-nudges={eyeNudges}
            onClick={() => setOverlayVisible(!overlayVisible)}
            className={toolButtonClass(false, reduce, locked)}
          >
            <EyeNudge key={eyeNudges} nudged={eyeNudges > 0} reduce={reduce}>
              <EyeIcon size={16} strokeWidth={2} />
            </EyeNudge>
          </button>
          <Tooltip label={eyeLabel} shortcut="Shift A" side={side} />
        </span>

        {!rail && <Divider />}

        <span className="group relative">
          <button
            type="button"
            aria-label={DOCK_LABELS[next]}
            onClick={onTogglePosition}
            className={toolButtonClass(false, reduce)}
          >
            <DockIcon to={next} />
          </button>
          <Tooltip label={DOCK_LABELS[next]} side={side} />
        </span>
      </div>
    </>
  )
}

/**
 * Points at the eye when a dimmed tool is pressed: it shakes sideways for 320 ms, tinted in the
 * accent. Remounted per press, so each press plays it again. Under reduced motion only the tint
 * shows, for the same time.
 */
function EyeNudge({
  nudged,
  reduce,
  children
}: {
  nudged: boolean
  reduce: boolean
  children: ReactNode
}) {
  return (
    <motion.span
      className="relative flex h-8 w-8 items-center justify-center"
      initial={false}
      animate={nudged && !reduce ? { x: [0, -3, 3, -2, 2, 0] } : undefined}
      transition={{ duration: 0.32, ease: 'easeOut' }}
    >
      {children}
      {nudged && (
        <motion.span
          aria-hidden
          data-testid="annotation-eye-nudge"
          className="absolute inset-0 flex items-center justify-center rounded-md bg-accent-subtle text-accent"
          initial={{ opacity: 1 }}
          animate={{ opacity: [1, 1, 0] }}
          transition={{ duration: 0.32, times: [0, 0.75, 1] }}
        >
          {children}
        </motion.span>
      )}
    </motion.span>
  )
}

/** Hides and shows the annotations while reading, as the eye in the tools does while annotating. */
export function AnnotationsEyeButton({
  visible,
  disabled,
  onToggle
}: {
  visible: boolean
  disabled: boolean
  onToggle: () => void
}) {
  const { eyeLabel: label, EyeIcon: Icon } = eyeFor(visible)
  return (
    <span className="group relative shrink-0">
      <button
        type="button"
        data-testid="reading-eye-button"
        aria-label={label}
        aria-pressed={!visible}
        aria-keyshortcuts="Shift+A"
        onClick={onToggle}
        disabled={disabled}
        className="flex h-7 w-7 items-center justify-center rounded-md text-text-muted hover:bg-hover hover:text-text-primary disabled:pointer-events-none disabled:opacity-50"
      >
        <Icon size={16} strokeWidth={2} />
      </button>
      {!disabled && <Tooltip label={label} shortcut="Shift A" side="bottom" />}
    </span>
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
/** How far above the image box's bottom edge the hint, and what steps in for it, sits. */
export function hintBottom(docked: boolean, barHeight = BAR_ROW_HEIGHT): number {
  return docked ? TOAST_OFFSET : TOAST_OFFSET_OVER_BAR + barHeight - BAR_ROW_HEIGHT
}

export function ToolHint({
  tool,
  overlayVisible,
  ownHidden = false,
  drawing,
  docked,
  barHeight = BAR_ROW_HEIGHT,
  labelHint,
  selectedCount = 0,
  redactionScope = 'report'
}: {
  tool: AnnotationTool
  overlayVisible: boolean
  ownHidden?: boolean
  drawing: boolean
  // With the tools on the rail the hint drops to where the bar would be.
  docked: boolean
  barHeight?: number
  labelHint?: string
  selectedCount?: number
  redactionScope?: RedactionScope
}) {
  const toolHint = tool === 'redact' ? REDACTION_TEXT[redactionScope].hint : TOOL_HINTS[tool]
  const reduce = useReduceMotion()
  const { toasts } = useSonner()
  if (drawing || toasts.length > 0) return null
  // Hiding puts any drawing tool down, so while hidden the hint says why none will draw.
  const text = !overlayVisible
    ? HIDDEN_HINT
    : ownHidden
      ? OWN_HIDDEN_HINT
      : (labelHint ?? (selectedCount > 1 ? selectionHint(selectedCount) : toolHint))
  return (
    <motion.div
      className="pointer-events-none absolute inset-x-0 z-20 flex justify-center px-3"
      initial={false}
      animate={{ bottom: hintBottom(docked, barHeight) }}
      transition={reduce ? { duration: 0 } : { duration: 0.28, ease: 'easeOut' }}
    >
      <motion.div
        key={text}
        role="status"
        data-testid="annotation-hint"
        initial={reduce ? false : { opacity: 0, y: 6 }}
        animate={{ opacity: 1, y: 0 }}
        exit={reduce ? undefined : { opacity: 0, y: 6 }}
        transition={reduce ? { duration: 0 } : { duration: 0.22, ease: RISE }}
        className="flex min-h-[30px] items-center rounded-[15px] border border-border bg-elevated px-3.5 py-1 text-center text-xs text-text-secondary shadow-[var(--shadow-menu)]"
      >
        {text}
      </motion.div>
    </motion.div>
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
  // Back leaves the editor as Done does, so it waits with it.
  backWaiting?: boolean
  canUndo: boolean
  canRedo: boolean
  onUndo: () => void
  onRedo: () => void
  canDelete: boolean
  onDelete: () => void
  previewing: boolean
  // Absent where the report does not print the picture, such as an image Exhibit (#2552): the
  // switch is left out, since it would preview a report that never shows it.
  onPreviewChange?: (next: boolean) => void
  // Off until the stored annotations load: before then the preview would draw an empty layer.
  canPreview: boolean
  scale: number
  zoomIn: () => void
  zoomOut: () => void
  fit: () => void
  onDone: () => void
  // Whether the annotations are saved, shown before Done (#2535).
  saveStatus?: ReactNode
  // A save has failed, so Done waits until the work is safe.
  waiting?: boolean
}

/** The viewer's header while annotating: history and zoom, and Done to go back to reading. */
export function AnnotatingHeader({
  title,
  onBack,
  backWaiting = false,
  canUndo,
  canRedo,
  onUndo,
  onRedo,
  canDelete,
  onDelete,
  previewing,
  onPreviewChange,
  canPreview,
  scale,
  zoomIn,
  zoomOut,
  fit,
  onDone,
  saveStatus,
  waiting = false
}: HeaderProps) {
  const reduce = useReduceMotion()
  return (
    <motion.div
      data-testid="annotating-header"
      initial={reduce ? false : { opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={reduce ? { duration: 0 } : { duration: 0.22 }}
      className="flex min-h-11 shrink-0 flex-wrap items-center gap-x-1.5 gap-y-1 border-b border-border px-3 py-1.5 @xl/viewer:gap-x-2.5"
    >
      <HeaderIconButton label="Back" onClick={onBack} disabled={backWaiting}>
        <ArrowLeft className="h-3.5 w-3.5" />
      </HeaderIconButton>
      {/* The title keeps room for the badge: in a narrow viewer the controls wrap below it. */}
      <div className="flex min-w-0 flex-1 basis-32 items-center gap-2">
        <span className="min-w-0 truncate text-sm font-medium text-text-primary">{title}</span>
        <span className="flex shrink-0 items-center gap-1 rounded-full bg-accent-subtle px-2 py-0.5 text-[11px] font-medium text-accent">
          <Pencil aria-hidden className="h-3 w-3" />
          Annotating
        </span>
      </div>
      {/* Its own item, so in a narrow viewer it stays by the title and the controls wrap below. */}
      {onPreviewChange && (
        <div className="ml-auto flex shrink-0 items-center gap-1.5 @xl/viewer:gap-2.5">
          <span className="group relative shrink-0">
            <button
              type="button"
              role="switch"
              aria-checked={previewing}
              aria-label="Preview report"
              disabled={!canPreview}
              onClick={() => onPreviewChange(!previewing)}
              className="flex h-7 items-center gap-2 rounded-md px-1.5 text-xs text-text-secondary enabled:hover:bg-hover enabled:hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-35"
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
        </div>
      )}
      <div className="ml-auto flex shrink-0 items-center gap-1.5 @xl/viewer:gap-2.5">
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
        {saveStatus}
        <span className="group relative shrink-0">
          <button
            type="button"
            aria-keyshortcuts="Escape"
            onClick={onDone}
            disabled={waiting}
            className={`flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-control bg-card px-2.5 text-xs font-medium text-text-primary enabled:hover:bg-hover disabled:cursor-not-allowed disabled:opacity-50 ${reduce ? '' : 'transition-opacity duration-200'}`}
          >
            Done
            <Kbd>Esc</Kbd>
          </button>
          {waiting && <Tooltip label="Waiting to save" side="bottom" />}
        </span>
      </div>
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
