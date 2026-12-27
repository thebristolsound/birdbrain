import { useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { motion } from 'motion/react'
import { Check, RefreshCcw, Star, Tag as TagIcon, Trash2, UserRound, X } from 'lucide-react'
import { captureFavoritesQueryOptions, useCapturesMutations } from '@renderer/lib/api/captures'
import { casesQueryOptions } from '@renderer/lib/api/cases'
import { personasQueryOptions } from '@renderer/lib/api/personas'
import { useRecaptureMutations } from '@renderer/lib/api/recapture'
import { ExportDialog } from '@renderer/components/export/ExportDialog'
import { ExportIcon } from '@renderer/components/export/exportIcon'
import { BatchTagPopover } from '@renderer/components/captures/BatchTagPopover'
import { RecaptureWithPersonaDialog } from '@renderer/components/captures/RecaptureWithPersonaDialog'
import { UNREAD_FAVORITES_LABEL } from '@renderer/components/contextmenu/entityMenu'
import { useReduceMotion } from '@renderer/hooks/useReduceMotion'
import { notify } from '@renderer/lib/notify'

interface CaptureSelectionBarProps {
  caseId: string
  // Visible selected ids, in display order. Hidden (filtered-out) selected
  // rows stay in the store but are outside this bar's count and its actions.
  selectedIds: string[]
  allSelected: boolean
  onToggleSelectAll: () => void
  onClear: () => void
  onDeleteSelection: (ids: string[]) => void
}

const ICON_BTN =
  'flex h-[26px] w-[26px] shrink-0 items-center justify-center rounded hover:bg-elevated'

function pluralCaptures(n: number) {
  return `${n} capture${n === 1 ? '' : 's'}`
}

// Inline selection bar at the top of the captures list column (#396).
// Session-8 design: Birdbrain.dc.html "Selection actions" toolbar — the
// earlier floating bottom-center pill was replaced because it collided with
// the annotator toolbar. Entrance is the bbselbar 4px drop-in + fade, 150ms.
export function CaptureSelectionBar({
  caseId,
  selectedIds,
  allSelected,
  onToggleSelectAll,
  onClear,
  onDeleteSelection
}: CaptureSelectionBarProps) {
  const reduceMotion = useReduceMotion()
  const [showTagPicker, setShowTagPicker] = useState(false)
  const [showExport, setShowExport] = useState(false)
  const [showPersonaDialog, setShowPersonaDialog] = useState(false)
  const tagButtonRef = useRef<HTMLButtonElement>(null)

  const { data: cases = [] } = useQuery(casesQueryOptions)
  const { data: favoriteIds } = useQuery(captureFavoritesQueryOptions(caseId))
  // An unread list offers no second Recapture, as no Persona does.
  const { data: personas = [] } = useQuery(personasQueryOptions)
  const { setFavoriteMany } = useCapturesMutations(caseId)
  const { enqueueCaptures } = useRecaptureMutations(caseId)

  const caseName = cases.find((c) => c.id === caseId)?.name ?? 'Case'

  function handleFavorite(favoriteIds: string[]) {
    // setFavoriteMany takes an explicit boolean: favorite everything unless
    // the whole selection is already favorited, in which case unfavorite it.
    const favorite = !selectedIds.every((id) => favoriteIds.includes(id))
    setFavoriteMany.mutate(
      { captureIds: selectedIds, favorite },
      {
        onSuccess: ({ affected }) => {
          notify.success(
            favorite
              ? `Favorited ${pluralCaptures(affected)}`
              : `Unfavorited ${pluralCaptures(affected)}`
          )
        }
      }
    )
  }

  function handleRecapture() {
    enqueueCaptures.mutate(
      { captureIds: selectedIds },
      {
        onSuccess: (result) => {
          if (result.rejected.length > 0) {
            notify.warn(
              `Recapture: ${result.accepted} queued, ${result.rejected.length} rejected (${result.rejected[0].reason})`
            )
          } else {
            notify.success(`Recapture queued — ${pluralCaptures(result.accepted)}`)
          }
        }
      }
    )
  }

  return (
    <motion.div
      role="toolbar"
      aria-label="Selection actions"
      data-testid="capture-selection-bar"
      initial={reduceMotion ? false : { opacity: 0, y: -4 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.15, ease: [0.16, 0.84, 0.32, 1] }}
      className="flex shrink-0 items-center gap-0.5 border-b border-border bg-accent-subtle px-2 py-[5px]"
    >
      <button
        onClick={onToggleSelectAll}
        title={allSelected ? 'Clear all' : 'Select all'}
        className="flex h-[26px] min-w-0 items-center gap-[7px] rounded px-2 hover:bg-elevated"
      >
        <span
          aria-hidden="true"
          className={`flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-[2px] border ${
            allSelected ? 'border-accent-fill bg-accent-fill' : 'border-control'
          }`}
        >
          <Check
            className={`h-2.5 w-2.5 text-white ${allSelected ? 'opacity-100' : 'opacity-0'}`}
            strokeWidth={3}
          />
        </span>
        <span className="truncate text-[11px] font-semibold tabular-nums text-text-primary">
          {selectedIds.length} selected
        </span>
      </button>
      <span className="flex-1" />
      <button
        onClick={() => setShowExport(true)}
        title="Export selection"
        className={`${ICON_BTN} text-text-secondary`}
      >
        <ExportIcon className="h-[13px] w-[13px]" strokeWidth={1.9} />
      </button>
      <div className="relative">
        <button
          ref={tagButtonRef}
          onClick={() => setShowTagPicker((v) => !v)}
          title="Tag selection"
          className={`${ICON_BTN} text-text-secondary`}
        >
          <TagIcon className="h-[13px] w-[13px]" strokeWidth={1.9} />
        </button>
        {showTagPicker && (
          <BatchTagPopover
            caseId={caseId}
            selectedIds={selectedIds}
            anchorRef={tagButtonRef}
            onClose={() => setShowTagPicker(false)}
          />
        )}
      </div>
      <button
        // Unread favorites cannot say whether the click favorites or unfavorites (#683).
        // aria-disabled rather than disabled, so Tab reaches the reason in the title.
        aria-disabled={!favoriteIds}
        onClick={favoriteIds && (() => handleFavorite(favoriteIds))}
        title={favoriteIds ? 'Favorite selection' : UNREAD_FAVORITES_LABEL.failed}
        className={`${ICON_BTN} text-text-secondary aria-disabled:opacity-50`}
      >
        <Star className="h-[13px] w-[13px]" strokeWidth={1.9} />
      </button>
      <button
        onClick={handleRecapture}
        title="Recapture selection"
        className={`${ICON_BTN} text-text-secondary`}
      >
        <RefreshCcw className="h-[13px] w-[13px]" strokeWidth={1.9} />
      </button>
      {personas.length > 0 && (
        // The person badge is all that tells it from Recapture; the tooltip carries the name.
        <button
          onClick={() => setShowPersonaDialog(true)}
          title="Recapture with Persona…"
          className={`${ICON_BTN} relative text-text-secondary`}
        >
          <RefreshCcw className="h-[13px] w-[13px]" strokeWidth={1.9} />
          <span
            aria-hidden="true"
            className="absolute bottom-0.5 right-0.5 flex h-2.5 w-2.5 items-center justify-center rounded-full bg-accent-fill text-white"
          >
            <UserRound className="h-[7px] w-[7px]" strokeWidth={3} />
          </span>
        </button>
      )}
      <button
        onClick={() => onDeleteSelection(selectedIds)}
        title="Delete selection"
        className={`${ICON_BTN} text-danger-fg`}
      >
        <Trash2 className="h-[13px] w-[13px]" strokeWidth={1.9} />
      </button>
      <span aria-hidden="true" className="mx-[3px] h-4 w-px shrink-0 bg-border-strong" />
      <button
        onClick={onClear}
        title="Clear selection (Esc)"
        className={`${ICON_BTN} text-text-muted`}
      >
        <X className="h-3 w-3" strokeWidth={2.2} />
      </button>
      {showExport && (
        // The guard attribute keeps the list's Escape handler from clearing
        // the selection while the dialog is up.
        <div data-selection-escape-guard="">
          <ExportDialog
            caseId={caseId}
            caseName={caseName}
            selectedCaptureIds={selectedIds}
            onClose={() => setShowExport(false)}
          />
        </div>
      )}
      <RecaptureWithPersonaDialog
        caseId={caseId}
        captureIds={selectedIds}
        open={showPersonaDialog}
        onOpenChange={setShowPersonaDialog}
      />
    </motion.div>
  )
}
