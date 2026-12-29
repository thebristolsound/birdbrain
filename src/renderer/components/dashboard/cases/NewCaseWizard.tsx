import { useId, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate, useSearch } from '@tanstack/react-router'
import { JoinCaseCard } from '@renderer/components/dashboard/cases/JoinCaseCard'
import { CaseStartStep } from '@renderer/components/dashboard/cases/CaseStartStep'
import { useCasesMutations } from '@renderer/lib/api/cases'
import { settingsQueryOptions, useSettingsMutations } from '@renderer/lib/api/settings'
import { queryKeys } from '@renderer/lib/api/keys'
import { createSelector } from '@renderer/lib/api/selectors'
import { notify } from '@renderer/lib/notify'
import { FolderPlus, ArrowLeft } from 'lucide-react'
import { Card, Button, Input, Textarea, Label } from '@renderer/components/ui'

const SELECTOR_PRESETS = [
  {
    id: 'email',
    label: 'Email Addresses',
    pattern: '[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}',
    isRegex: true
  },
  {
    id: 'crypto',
    label: 'Crypto Addresses',
    pattern: '(0x[a-fA-F0-9]{40}|[13][a-km-zA-HJ-NP-Z1-9]{25,34}|bc1[a-zA-HJ-NP-Z0-9]{39,59})',
    isRegex: true
  },
  {
    id: 'ip',
    label: 'IP Addresses',
    pattern: '\\b\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}\\b',
    isRegex: true
  },
  {
    id: 'domain',
    label: 'Domain Names',
    pattern: '\\b[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(\\.[a-zA-Z]{2,})+\\b',
    isRegex: true
  },
  {
    id: 'phone',
    label: 'Phone Numbers',
    pattern: '\\+?\\d{1,4}[-.\\s]?\\(?\\d{1,3}\\)?[-.\\s]?\\d{1,4}[-.\\s]?\\d{1,9}',
    isRegex: true
  },
  { id: 'username', label: 'Usernames', pattern: '@[a-zA-Z0-9_]{1,15}', isRegex: true }
]

const flag = (value: unknown): true | undefined =>
  value === true || value === 'true' ? true : undefined

// No flag is the start step; `blank` is the new-Case form and `join` the join card.
export function validateNewCaseSearch(search: Record<string, unknown>): {
  join?: true
  blank?: true
} {
  return { join: flag(search.join), blank: flag(search.blank) }
}

export function NewCaseWizard() {
  const navigate = useNavigate()
  const { join, blank } = useSearch({ from: '/cases/new' })
  const queryClient = useQueryClient()
  const { create } = useCasesMutations()
  const { update: updateSettings } = useSettingsMutations()
  const { data: settings } = useQuery(settingsQueryOptions)
  // Unread settings do not count as no name, so the field never shows and then goes.
  const askName = settings !== undefined && !settings.operatorName?.trim()

  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [selectedSelectors, setSelectedSelectors] = useState<string[]>([])
  const [typedOperatorName, setTypedOperatorName] = useState('')
  const [operatorNameError, setOperatorNameError] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const nameId = useId()
  const descriptionId = useId()
  const operatorNameId = useId()
  const operatorNameNoteId = useId()
  const selectorsLabelId = useId()

  const toggleSelector = (id: string) => {
    setSelectedSelectors((prev) =>
      prev.includes(id) ? prev.filter((s) => s !== id) : [...prev, id]
    )
  }

  // Saved as typed, as the Operator tab saves it: the name is trimmed only to test for a blank.
  // A blank is no refusal, since the field is a reminder.
  const operatorNameSaved = async (): Promise<boolean> => {
    if (!askName || !typedOperatorName.trim()) return true
    try {
      await updateSettings.mutateAsync({ operatorName: typedOperatorName })
      // Removed, not invalidated: Settings fills its fields once, from the first identity it is
      // given, and an invalidated read still gives the old one first.
      queryClient.removeQueries({ queryKey: queryKeys.identity })
      return true
    } catch {
      setOperatorNameError('The name could not be saved.')
      return false
    }
  }

  const handleSubmit = async () => {
    if (!name.trim() || submitting) return
    setSubmitting(true)

    if (!(await operatorNameSaved())) {
      setSubmitting(false)
      return
    }

    try {
      const newCase = await create.mutateAsync({
        name: name.trim(),
        description: description.trim() || undefined,
        type: 'custom'
      })

      await updateSettings.mutateAsync({ hasCompletedOnboarding: true })

      let armed = 0
      for (const presetId of selectedSelectors) {
        const preset = SELECTOR_PRESETS.find((p) => p.id === presetId)
        if (preset) {
          await createSelector({
            caseId: newCase.id,
            pattern: preset.pattern,
            isRegex: preset.isRegex,
            label: preset.label,
            origin: 'manual'
          })
          armed++
        }
      }

      notify.success('Case created', {
        description: `“${name.trim()}” is ready — ${armed} selector${armed === 1 ? '' : 's'} armed.`
      })
      navigate({ to: '/cases/$caseId', params: { caseId: newCase.id } })
    } catch {
      setSubmitting(false)
    }
  }

  if (join)
    return (
      <div className="h-full overflow-y-auto px-6 py-12">
        <JoinCaseCard
          onBack={() => navigate({ to: '/cases/new', search: {} })}
          onJoined={(caseId) => navigate({ to: '/cases/$caseId', params: { caseId } })}
        />
      </div>
    )

  if (!blank)
    return (
      <div className="h-full overflow-y-auto px-6 py-12">
        <CaseStartStep
          onBlank={() => navigate({ to: '/cases/new', search: { blank: true } })}
          onJoin={() => navigate({ to: '/cases/new', search: { join: true } })}
        />
      </div>
    )

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-2xl py-12 px-6">
        {/* Progress indicator */}
        {/* Decorative: every field is on screen at once and nothing ever advances
            past the first pip, so announcing "step 1 of 3" would describe a
            wizard that does not exist. The mock's labelled step buttons (#1537)
            wait on real steps. */}
        <div aria-hidden="true" className="mb-8 flex items-center justify-center gap-2">
          <div className="h-2 w-8 rounded-full bg-accent" />
          <div className="h-2 w-2 rounded-full bg-elevated" />
          <div className="h-2 w-2 rounded-full bg-elevated" />
        </div>

        {/* Card */}
        <Card className="p-8">
          <div className="mb-6 flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-accent-subtle">
              <FolderPlus className="h-5 w-5 text-accent" />
            </div>
            <h2 className="font-display text-lg font-bold text-text-primary">New Case</h2>
          </div>

          {/* Case Name */}
          <div className="mb-4">
            <Label htmlFor={nameId} className="mb-1.5 text-sm font-medium text-text-secondary">
              Case Name
            </Label>
            <Input
              id={nameId}
              data-testid="case-name-input"
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Phishing Campaign Analysis"
              className="px-3 py-2 text-sm placeholder:text-text-muted"
              autoFocus
            />
          </div>

          {/* Description */}
          <div className="mb-6">
            <Label
              htmlFor={descriptionId}
              className="mb-1.5 text-sm font-medium text-text-secondary"
            >
              Description
            </Label>
            {/* Recessed fill, not the V1 note's bg-elevated (#563): the V2 handoff bundle
                (prototype/design-handoff-2026-08, style_sync_patch/SCREEN_NOTES.md "New case
                wizard") rules this textarea "6px, recessed fill", and HANDOFF.md defines
                recessed as bg-canvas + border-border-strong — it "replaces the
                elevated/surface/canvas mix". The primitive already bases on that; the call
                site adds only the wizard's 14px density and rounded-xl, which the globals.css
                radius collapse aliases to the ruled 6px. The name Input above keeps 4px. */}
            <Textarea
              id={descriptionId}
              data-testid="case-description-input"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Brief description of this case..."
              rows={3}
              className="resize-none rounded-xl px-3 py-2 text-sm placeholder:text-text-muted"
            />
          </div>

          {/* Operator Name */}
          {askName && (
            <div className="mb-6">
              <Label
                htmlFor={operatorNameId}
                className="mb-1.5 text-sm font-medium text-text-secondary"
              >
                Operator Name
              </Label>
              <Input
                id={operatorNameId}
                type="text"
                value={typedOperatorName}
                onChange={(e) => {
                  setTypedOperatorName(e.target.value)
                  setOperatorNameError('')
                }}
                placeholder="e.g. Alex Smith"
                aria-invalid={operatorNameError ? true : undefined}
                aria-describedby={operatorNameNoteId}
                className="px-3 py-2 text-sm placeholder:text-text-muted"
              />
              {operatorNameError ? (
                <p id={operatorNameNoteId} role="alert" className="mt-1.5 text-xs text-danger-fg">
                  {operatorNameError}
                </p>
              ) : (
                <p id={operatorNameNoteId} className="mt-1.5 text-xs text-text-muted">
                  Recorded with every Capture, and exports carry it. Captures are refused until a
                  name is set.
                </p>
              )}
            </div>
          )}

          {/* Initial Selectors */}
          <div className="mb-8">
            <span
              id={selectorsLabelId}
              className="mb-3 block text-sm font-medium text-text-secondary"
            >
              Initial Selectors
            </span>
            <div role="group" aria-labelledby={selectorsLabelId} className="flex flex-wrap gap-2">
              {SELECTOR_PRESETS.map((preset) => {
                const selected = selectedSelectors.includes(preset.id)
                return (
                  <button
                    key={preset.id}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => toggleSelector(preset.id)}
                    className={`rounded-lg border px-3 py-1.5 text-sm transition ${
                      selected
                        ? 'bg-accent-subtle border-accent/25 text-text-primary'
                        : 'bg-elevated border-border-strong text-text-muted hover:border-accent/30 hover:text-text-secondary'
                    }`}
                  >
                    {preset.label}
                  </button>
                )
              })}
            </div>
          </div>

          {/* Footer */}
          <div className="flex items-center justify-between border-t border-border pt-6">
            <Button
              variant="ghost"
              onClick={() => navigate({ to: '/' })}
              className="gap-2 rounded-xl"
            >
              <ArrowLeft className="h-4 w-4" />
              Cancel
            </Button>
            <Button
              data-testid="case-create-btn"
              onClick={handleSubmit}
              disabled={!name.trim() || submitting}
              className="rounded-xl px-6 shadow-lg shadow-accent/20"
            >
              {submitting ? 'Creating...' : 'Create Case'}
            </Button>
          </div>
        </Card>
      </div>
    </div>
  )
}
