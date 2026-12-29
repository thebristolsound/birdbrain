import { useId, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate, useSearch } from '@tanstack/react-router'
import { JoinCaseCard } from '@renderer/components/dashboard/cases/JoinCaseCard'
import { CaseStartStep } from '@renderer/components/dashboard/cases/CaseStartStep'
import { casesQueryOptions, useCasesMutations } from '@renderer/lib/api/cases'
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

// Text over a bottom border alone. That border's colour is the field's only focus mark.
const LINE_FIELD = 'rounded-none border-0 border-b bg-transparent px-0 placeholder:text-text-muted'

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
  const [nameError, setNameError] = useState('')
  const [description, setDescription] = useState('')
  const [selectedSelectors, setSelectedSelectors] = useState<string[]>([])
  const [typedOperatorName, setTypedOperatorName] = useState('')
  const [operatorNameError, setOperatorNameError] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const nameRef = useRef<HTMLInputElement>(null)
  const nameId = useId()
  const nameNoteId = useId()
  const descriptionId = useId()
  const operatorNameId = useId()
  const operatorNameNoteId = useId()
  const selectorsLabelId = useId()

  // Creating the Case refetches the list while the form is still up, so the new Case must not
  // match its own name. A list that was not read gives no warning.
  const { data: cases, isSuccess: casesRead } = useQuery(casesQueryOptions)
  const wantedName = name.trim().toLowerCase()
  const nameInUse =
    !submitting &&
    casesRead &&
    wantedName !== '' &&
    cases.some((existing) => existing.name.trim().toLowerCase() === wantedName)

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
    if (submitting) return
    if (!name.trim()) {
      setNameError('Enter a case name.')
      nameRef.current?.focus()
      return
    }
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
        {/* Card */}
        <Card className="p-8">
          <div className="mb-6 flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-accent-subtle">
              <FolderPlus className="h-5 w-5 text-accent" />
            </div>
            <h2 className="font-display text-lg font-bold text-text-primary">New Case</h2>
          </div>

          <form
            noValidate
            onSubmit={(e) => {
              e.preventDefault()
              void handleSubmit()
            }}
          >
            {/* Case Name */}
            <div className="relative mb-4">
              <Label htmlFor={nameId} className="sr-only">
                Case Name
              </Label>
              <Input
                ref={nameRef}
                id={nameId}
                data-testid="case-name-input"
                type="text"
                value={name}
                onChange={(e) => {
                  setName(e.target.value)
                  setNameError('')
                }}
                placeholder="Name the case…"
                aria-invalid={nameError ? true : undefined}
                aria-describedby={nameError || nameInUse ? nameNoteId : undefined}
                className={`${LINE_FIELD} pb-2.5 pt-1 font-display text-xl font-semibold tracking-tight`}
                autoFocus
              />
              {nameError ? (
                <p id={nameNoteId} role="alert" className="mt-1.5 text-xs text-danger-fg">
                  {nameError}
                </p>
              ) : (
                // Always drawn, because a status that arrives with its text already in it is not
                // announced by every screen reader.
                <p id={nameNoteId} role="status" className="text-xs text-warning-fg">
                  {nameInUse && (
                    <span className="mt-1.5 block">A case with this name already exists.</span>
                  )}
                </p>
              )}
            </div>

            {/* Description */}
            <div className="relative mb-6">
              <Label htmlFor={descriptionId} className="sr-only">
                Description
              </Label>
              <Textarea
                id={descriptionId}
                data-testid="case-description-input"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="Optional — scope, subjects, the tip that opened this case"
                rows={2}
                className={`${LINE_FIELD} resize-none leading-relaxed`}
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
                type="button"
                variant="ghost"
                onClick={() => navigate({ to: '/' })}
                className="gap-2 rounded-xl"
              >
                <ArrowLeft className="h-4 w-4" />
                Cancel
              </Button>
              <Button
                type="submit"
                data-testid="case-create-btn"
                disabled={submitting}
                className="rounded-xl px-6 shadow-lg shadow-accent/20"
              >
                {submitting ? 'Creating...' : 'Create Case'}
              </Button>
            </div>
          </form>
        </Card>
      </div>
    </div>
  )
}
