import { useState } from 'react'
import type { BirdbrainSettings } from '@shared/types'
import { Card, CardContent, Button, Label } from '@renderer/components/ui'
import { chooseStoragePath } from '@renderer/lib/api/system'

interface StorageConfigProps {
  settings: BirdbrainSettings
  onUpdate: (partial: Partial<BirdbrainSettings>) => Promise<void>
}

// Inline detail, not a durable log: the message may carry a filesystem path,
// which is fine here (the card already prints the path verbatim) but must not
// be serialised — persist failures are already durably logged path-free by the
// mutation cache's mutation.failed entry. A refused folder names each Case on
// its own line, so every line stays apart.
function describeFailure(err: unknown): string[] {
  const detail = err instanceof Error ? err.message : String(err)
  return ["Couldn't update the storage location.", ...detail.split('\n').filter(Boolean)]
}

export function StorageConfig({ settings, onUpdate }: StorageConfigProps) {
  const [actionError, setActionError] = useState<string[]>([])
  const [saving, setSaving] = useState(false)

  // The restart notice reads the saved setting, so it never advertises a change
  // that was never saved, and it stays when Settings is opened again. The main
  // process first compares the files of both folders, which takes a while on a
  // slow drive.
  const persistStoragePath = async (storagePath: string) => {
    setSaving(true)
    await onUpdate({ storagePath }).finally(() => setSaving(false))
  }

  const handleBrowse = async () => {
    setActionError([])
    try {
      const path = await chooseStoragePath()
      // null means the dialog was cancelled — not a failure, nothing to report
      if (path) await persistStoragePath(path)
    } catch (err) {
      setActionError(describeFailure(err))
    }
  }

  const handleReset = async () => {
    setActionError([])
    try {
      await persistStoragePath('')
    } catch (err) {
      setActionError(describeFailure(err))
    }
  }

  return (
    <Card>
      <CardContent className="p-[var(--d-card)]">
        <h2 className="mb-4 text-lg font-semibold text-text-primary">Storage</h2>

        <div className="space-y-4">
          <div>
            <Label>Storage Location</Label>
            <div className="flex items-center gap-2">
              <div className="flex-1 rounded bg-elevated px-3 py-2 font-mono text-sm text-text-muted">
                {settings.storagePath || 'Default'}
              </div>
              <Button variant="outline" size="sm" disabled={saving} onClick={handleBrowse}>
                Browse...
              </Button>
              {(settings.storagePath || settings.pendingStoragePath) && (
                <Button variant="ghost" size="sm" disabled={saving} onClick={handleReset}>
                  Reset
                </Button>
              )}
            </div>
          </div>

          {saving && (
            <div role="status" className="text-sm text-text-muted">
              Checking that every Case folder is in the new folder…
            </div>
          )}

          {actionError.length > 0 && (
            <div
              role="alert"
              className="space-y-1 break-words rounded bg-danger-surface border border-danger-line px-3 py-2 text-sm text-danger-fg"
            >
              {actionError.map((line, index) => (
                <p key={index}>{line}</p>
              ))}
            </div>
          )}

          {settings.pendingStoragePath && (
            <div className="space-y-1 break-words rounded bg-warning-surface border border-warning-line px-3 py-2 text-sm text-warning-fg">
              <p>
                After a restart: <span className="font-mono">{settings.pendingStoragePath}</span>
              </p>
              <p>
                Restart Birdbrain now to use it. Birdbrain compares the folders again as it starts,
                and keeps the old one if a Case has changed since.
              </p>
            </div>
          )}
        </div>
      </CardContent>
    </Card>
  )
}
