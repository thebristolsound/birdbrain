import { useState, type ReactNode } from 'react'
import { useQuery, type UseQueryResult } from '@tanstack/react-query'
import { Check, Copy, MessageSquareWarning, RefreshCw } from 'lucide-react'
import type {
  DiagnosticsSnapshot,
  KeyProtectionState,
  StorageProbeReport,
  UnreconciledDeletionReport
} from '@shared/types'
import {
  Card,
  CardContent,
  Button,
  Tabs,
  TabsList,
  TabsTrigger,
  TabsContent
} from '@renderer/components/ui'
import { cn } from '@renderer/lib/utils'
import { LogTab } from '@renderer/components/diagnostics/LogTab'
import {
  diagnosticsQueryOptions,
  exportLogs,
  openStorageRoot,
  storageProbeQueryOptions,
  unreconciledDeletionsQueryOptions
} from '@renderer/lib/api/diagnostics'
import { notify } from '@renderer/lib/notify'

// Settings → Diagnostics. Live snapshot of app environment, main-process
// responsiveness (event-loop stalls = the "pinwheel"), storage, and the
// slow-operation log. Polls while open so stalls show up as they happen.

const POLL_MS = 2000

function formatBytes(value: number): string {
  if (value <= 0) return '0 B'
  if (value < 1024) return `${value} B`
  const units = ['KB', 'MB', 'GB']
  let v = value
  let i = -1
  do {
    v /= 1024
    i += 1
  } while (v >= 1024 && i < units.length - 1)
  return `${v.toFixed(v >= 10 ? 0 : 1)} ${units[i]}`
}

function formatMs(ms: number): string {
  if (ms < 1000) return `${ms} ms`
  return `${(ms / 1000).toFixed(1)} s`
}

function formatUptime(seconds: number): string {
  if (seconds < 60) return `${seconds}s`
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`
  return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`
}

function formatCount(n: number): string {
  return n < 0 ? '—' : n.toLocaleString()
}

function formatTime(iso: string): string {
  return new Date(iso).toLocaleTimeString()
}

// Deletion entries can be days old, so the date carries as much weight as the
// clock time. An entry that carried no timestamp reads as unknown, not as now.
function formatDateTime(iso: string): string {
  if (!iso) return 'an unrecorded time'
  const parsed = new Date(iso)
  return Number.isNaN(parsed.getTime()) ? 'an unrecorded time' : parsed.toLocaleString()
}

// 'plaintext' is the mis-attestation risk this indicator exists to surface
// (#414) — it means the OS credential store was unavailable when the key was
// written, so it sits on disk in the clear.
function keyProtectionLabel(state: KeyProtectionState): {
  value: string
  tone: 'default' | 'danger'
} {
  switch (state) {
    case 'protected':
      return { value: 'Protected', tone: 'default' }
    case 'plaintext':
      return { value: 'Unprotected', tone: 'danger' }
  }
}

// Tone thresholds: <100ms lag is normal scheduling noise, ≥100ms is visible
// jank, ≥500ms is a user-perceptible freeze.
function lagTone(ms: number): 'default' | 'warning' | 'danger' {
  if (ms >= 500) return 'danger'
  if (ms >= 100) return 'warning'
  return 'default'
}

function StatBlock({
  label,
  value,
  tone = 'default'
}: {
  label: string
  value: string
  tone?: 'default' | 'warning' | 'danger'
}) {
  return (
    <div className="min-w-0 rounded-md border border-border bg-surface px-4 py-3">
      <div className="truncate text-[11px] font-medium uppercase tracking-wider text-text-muted">
        {label}
      </div>
      <div
        className={cn(
          'mt-1 truncate font-mono text-lg font-semibold tabular-nums text-text-primary',
          tone === 'warning' && 'text-warning-fg',
          tone === 'danger' && 'text-danger-fg'
        )}
      >
        {value}
      </div>
    </div>
  )
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div>
      <h3 className="mb-2 text-sm font-semibold text-text-primary">{title}</h3>
      {children}
    </div>
  )
}

// #670. scanUnreconciledDeletions reads every case, archived ones included, so
// the count covers both.
function noneFound(casesScanned: number): string {
  return casesScanned === 1
    ? 'None found in 1 Case whose Manifest chain verifies, archived Cases included.'
    : `None found in ${formatCount(casesScanned)} Cases whose Manifest chain verifies, archived ones included.`
}

// #622. Every sentence here is bounded by what the scan actually established:
// the chain verified, the row is present, the files were never looked at. Per
// ADR-0004, verification establishes only the property actually tested — so the
// copy must not drift into "the capture is intact" or "the delete failed".
function ManifestReconciliation({ report }: { report: UnreconciledDeletionReport | undefined }) {
  if (!report) {
    return <p className="text-xs text-text-muted">Checking case manifests against the database…</p>
  }

  if (!report.available) {
    return (
      <p className="text-xs text-text-muted">
        Not run: the database or the signing key was not available.
      </p>
    )
  }

  return (
    <div className="space-y-2">
      {report.findings.length === 0 && report.casesScanned > 0 && report.unscanned.length === 0 ? (
        <p className="text-xs text-text-muted">
          {noneFound(report.casesScanned)} Every Capture{' '}
          {report.casesScanned === 1 ? 'its Manifest records' : 'those Manifests record'} as deleted
          is gone from the database.
        </p>
      ) : report.findings.length === 0 ? (
        // No findings, but the scan did not cover everything, so the clean bill
        // above would be a claim about cases it never read. The unscanned list
        // below says which.
        <p className="text-xs text-text-muted">{noneFound(report.casesScanned)}</p>
      ) : (
        <>
          <ul className="space-y-1.5">
            {report.findings.map((finding) => (
              <li key={`${finding.caseId}-${finding.manifestIndex}`} className="text-xs">
                <div className="flex items-baseline gap-2">
                  <span className="shrink-0 font-mono tabular-nums text-warning-fg">
                    #{finding.manifestIndex}
                  </span>
                  <span className="min-w-0 flex-1 truncate font-mono text-text-secondary">
                    {finding.captureId}
                  </span>
                  <span className="min-w-0 shrink truncate text-text-muted">
                    {finding.caseName}
                  </span>
                </div>
                <div className="text-text-muted">
                  Recorded deleted {formatDateTime(finding.entryTimestamp)}
                  {finding.operatorName ? ` by ${finding.operatorName}` : ''}
                  {finding.reason ? ` — ${finding.reason}` : ''}
                </div>
                {finding.caseArchived && (
                  <div className="text-text-muted">
                    This Case is archived, so the Case list does not show it.
                  </div>
                )}
              </li>
            ))}
          </ul>
          <p className="text-xs text-text-muted">
            What this establishes: the case manifest chain verifies, and it carries a deletion entry
            for {report.findings.length === 1 ? 'that capture' : 'each capture above'}, whose row is
            still in the database. What it does not: whether the capture&rsquo;s files are still on
            disk — this check never reads them.
          </p>
          <p className="text-xs text-text-muted">
            To reconcile, delete the Capture again from its Case. That signs a new deletion entry
            and removes the row; the first entry stays in the Manifest.
          </p>
        </>
      )}
      {report.unscanned.length > 0 && (
        <ul className="space-y-1">
          {report.unscanned.map((unscanned) => (
            <li key={unscanned.caseId} className="flex items-baseline gap-2 text-xs">
              <span className="shrink-0 text-danger-fg">Not scanned</span>
              <span className="min-w-0 shrink truncate text-text-secondary">
                {unscanned.caseName}
              </span>
              <span className="min-w-0 flex-1 truncate text-text-muted">{unscanned.reason}</span>
            </li>
          ))}
        </ul>
      )}
      {report.unscanned.length > 0 && (
        <p className="text-xs text-text-muted">
          Nothing is claimed about deletions in{' '}
          {report.unscanned.length === 1 ? 'that Case' : 'those Cases'}.
        </p>
      )}
    </div>
  )
}

// #1184. The query keeps its last answer while it refetches and after it fails, so both
// states are read before the data: only a check that finished may say "Writable".
function StorageFolderCheck({ probe }: { probe: UseQueryResult<StorageProbeReport> }) {
  const { data, error, isFetching } = probe

  if (isFetching) {
    return <p className="mt-1 text-xs text-text-muted">Checking whether this folder is writable…</p>
  }

  if (error || !data) {
    return (
      <p className="mt-1 break-words text-xs text-warning-fg">
        Could not check whether this folder is writable: {error?.message || 'no answer'}
      </p>
    )
  }

  return (
    <>
      {data.writable ? (
        <p className="mt-1 text-xs text-text-muted">
          Writable: Birdbrain wrote, read back and removed a small test file here.
        </p>
      ) : (
        <p className="mt-1 break-words text-xs text-danger-fg">
          Not writable: {data.error.message}
        </p>
      )}
      {data.unusedConfiguredRoot !== null && (
        <p className="mt-1 break-words text-xs text-warning-fg">
          Birdbrain is using {data.storageRoot}, not {data.unusedConfiguredRoot}, the folder chosen
          under Settings → Storage. It switches at the next start, if it can open or create that
          folder.
        </p>
      )}
    </>
  )
}

export function DiagnosticsPanel() {
  const [copied, setCopied] = useState(false)
  const [exporting, setExporting] = useState(false)

  async function handleExportLogs() {
    setExporting(true)
    try {
      const result = await exportLogs()
      if (result) notify.success('Logs exported')
    } catch (error) {
      notify.error('Could not export logs', { cause: error })
    } finally {
      setExporting(false)
    }
  }
  const { data, refetch, isFetching } = useQuery({
    ...diagnosticsQueryOptions,
    refetchInterval: POLL_MS
  })
  // Its own query, never merged into the polled snapshot (#622): this one reads
  // and signature-verifies every case manifest, so it runs on mount and on
  // Refresh only.
  const { data: reconciliation, refetch: refetchReconciliation } = useQuery(
    unreconciledDeletionsQueryOptions
  )
  // Also its own query: it writes to the storage folder, so it runs on mount and on
  // Refresh only, and its error text stays out of what handleCopy exports (#1184).
  const storageProbe = useQuery(storageProbeQueryOptions)

  async function handleCopy() {
    if (!data) return
    // The clipboard is an export path, and it is one keystroke from a chat
    // window or an issue tracker — so it gets the same redaction the bug-report
    // bundle gets, not the raw snapshot. storageRoot and dbPath are absolute
    // paths carrying the operator's username, and slowOps[].detail is a
    // captured page URL. The panel may show them on screen (that is the
    // operator looking at their own machine); copying them out is different.
    //
    // The unreconciled-deletion findings (#622) are deliberately absent: they
    // carry case names, capture ids and operator names — investigation data,
    // not environment facts — and nothing in a bug report needs them.
    try {
      await navigator.clipboard.writeText(
        JSON.stringify(
          {
            ...data,
            storage: {
              ...data.storage,
              storageRoot: data.storage.storageRoot ? '‹path›' : '',
              dbPath: data.storage.dbPath ? data.storage.dbPath.split(/[\\/]/).pop() : ''
            },
            slowOps: data.slowOps.map((op) => ({ ...op, detail: '' }))
          },
          null,
          2
        )
      )
    } catch (cause) {
      // React does not await onClick, so an uncaught rejection here escapes
      // unhandled with the button unchanged, and the operator can paste the
      // previous clipboard into a bug report as this snapshot (#921).
      notify.error("Couldn't copy the diagnostics report to your clipboard", { cause })
      return
    }
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  if (!data) {
    return <p className="text-sm text-text-muted">Collecting diagnostics…</p>
  }

  const snap: DiagnosticsSnapshot = data
  const schemaMismatch = snap.data.schemaVersion !== snap.data.latestSchemaVersion

  // notify, not local state: the panel owns no error region, and it is the
  // surface an operator is already on when diagnosing an environment fault.
  // The reason may name the storage path and stays in the toast — the ban is on
  // durable and exportable copies, not on screen. The button below already
  // prints storageRoot verbatim, RendererLogPayload has no message field, and
  // redactSnapshot rewrites the path in anything that leaves the app.
  async function handleOpenStorageRoot() {
    try {
      await openStorageRoot()
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      notify.error(`Couldn't open the storage folder — ${reason}`, { cause: err })
    }
  }

  return (
    <Card>
      <CardContent className="p-[var(--d-card)]">
        <div className="mb-4 flex items-center justify-between">
          <h2 className="font-display text-[10px] font-semibold uppercase tracking-wider text-text-faint">
            Diagnostics
          </h2>
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" onClick={handleExportLogs} disabled={exporting}>
              {exporting ? 'Exporting…' : 'Export logs'}
            </Button>
            <Button
              variant="outline"
              size="sm"
              className="gap-1.5"
              onClick={() =>
                window.dispatchEvent(new CustomEvent('birdbrain:report', { detail: {} }))
              }
            >
              <MessageSquareWarning className="h-3.5 w-3.5" />
              Report a problem
            </Button>
          </div>
        </div>

        <Tabs defaultValue="snapshot">
          <TabsList className="mb-4">
            <TabsTrigger value="snapshot">Snapshot</TabsTrigger>
            <TabsTrigger value="log">Log</TabsTrigger>
          </TabsList>

          <TabsContent value="snapshot" className="space-y-6">
            <div className="flex justify-end gap-2">
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  void refetch()
                  void refetchReconciliation()
                  void storageProbe.refetch()
                }}
                disabled={isFetching}
                className="gap-1.5"
              >
                <RefreshCw className={cn('h-3.5 w-3.5', isFetching && 'animate-spin')} />
                Refresh
              </Button>
              <Button variant="ghost" size="sm" onClick={handleCopy} className="gap-1.5">
                {copied ? (
                  <Check className="h-3.5 w-3.5 text-success-fg" />
                ) : (
                  <Copy className="h-3.5 w-3.5" />
                )}
                {copied ? 'Copied' : 'Copy report'}
              </Button>
            </div>
            <Section title="Environment">
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                <StatBlock label="Version" value={snap.app.version} />
                <StatBlock label="Platform" value={`${snap.app.platform} ${snap.app.arch}`} />
                <StatBlock label="Install" value={snap.app.installFormat} />
                <StatBlock label="Uptime" value={formatUptime(snap.uptimeSeconds)} />
              </div>
              <p className="mt-2 text-xs text-text-muted">
                Electron {snap.app.electron} · Chromium {snap.app.chrome} · Node {snap.app.node}
              </p>
            </Section>

            {snap.refusedLaunches.length > 0 && (
              <Section title="Launches while already open">
                <p className="mb-2 text-xs text-text-muted">
                  Birdbrain was already open, so each of these launches handed over to it and
                  closed.
                </p>
                <ul className="space-y-1">
                  {snap.refusedLaunches.map((launch, i) => (
                    <li key={`${launch.at}-${i}`} className="flex justify-between gap-2 text-xs">
                      <span className="text-text-muted">{formatDateTime(launch.at)}</span>
                      <span className="font-mono text-text-secondary">
                        Version {launch.version} · {launch.installFormat}
                      </span>
                    </li>
                  ))}
                </ul>
              </Section>
            )}

            <Section title="Key protection at rest">
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                <StatBlock
                  label="Signing key"
                  value={keyProtectionLabel(snap.keyProtection.signingKey).value}
                  tone={keyProtectionLabel(snap.keyProtection.signingKey).tone}
                />
              </div>
              {snap.keyProtection.signingKey === 'plaintext' && (
                <p className="mt-2 text-xs text-text-muted">
                  Stored unencrypted: no OS credential store was available when it was made.
                  Anything that can read this user&rsquo;s files can sign with it.
                </p>
              )}
            </Section>

            <Section title="Trusted timestamping">
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                <StatBlock
                  label="Timestamp authority requests"
                  value={snap.trustedTimestamping.enabled ? 'Enabled' : 'Disabled'}
                />
              </div>
              {/* No enabled-state copy here. Three rounds of review each found the
                  sentence describing what is disclosed either over- or understating
                  it, so it is cut rather than patched a fourth time; Settings →
                  Operator is the one place that describes the disclosure. The
                  declined copy names only new captures: tokens obtained before the
                  switch went off still assert trusted time in the badge and in every
                  export. */}
              {!snap.trustedTimestamping.enabled && (
                <p className="mt-2 text-xs text-text-muted">
                  Nothing is sent to the timestamp authority. New Captures stay unstamped until you
                  turn it on under Settings → Operator.
                </p>
              )}
            </Section>

            <Section title="Responsiveness">
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                <StatBlock
                  label="Event-loop lag"
                  value={formatMs(snap.eventLoop.currentLagMs)}
                  tone={lagTone(snap.eventLoop.currentLagMs)}
                />
                <StatBlock
                  label="Max lag (60s)"
                  value={formatMs(snap.eventLoop.maxLagLastMinuteMs)}
                  tone={lagTone(snap.eventLoop.maxLagLastMinuteMs)}
                />
                <StatBlock label="Freezes logged" value={String(snap.eventLoop.stalls.length)} />
                <StatBlock label="Slow ops logged" value={String(snap.slowOps.length)} />
              </div>
              {snap.eventLoop.stalls.length > 0 && (
                <ul className="mt-2 space-y-1">
                  {snap.eventLoop.stalls.slice(0, 8).map((s, i) => (
                    <li key={`${s.at}-${i}`} className="flex justify-between text-xs">
                      <span className="text-text-muted">{formatTime(s.at)}</span>
                      <span className="font-mono text-danger-fg">app frozen {formatMs(s.ms)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </Section>

            <Section title="Recent slow operations">
              {snap.slowOps.length === 0 ? (
                <p className="text-xs text-text-muted">None recorded.</p>
              ) : (
                <ul className="space-y-1">
                  {snap.slowOps.slice(0, 10).map((op, i) => (
                    <li key={`${op.at}-${i}`} className="flex items-baseline gap-2 text-xs">
                      <span className="shrink-0 text-text-muted">{formatTime(op.at)}</span>
                      <span className="shrink-0 rounded bg-elevated px-1.5 py-0.5 text-text-secondary">
                        {op.kind}
                      </span>
                      <span className="min-w-0 flex-1 truncate text-text-muted">{op.detail}</span>
                      <span
                        className={cn(
                          'shrink-0 font-mono tabular-nums',
                          op.ms >= 1000
                            ? 'text-danger-fg'
                            : op.ms >= 250
                              ? 'text-warning-fg'
                              : 'text-text-secondary'
                        )}
                      >
                        {formatMs(op.ms)}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </Section>

            <Section title="Storage & data">
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                <StatBlock label="Database" value={formatBytes(snap.storage.dbSizeBytes)} />
                <StatBlock label="WAL" value={formatBytes(snap.storage.walSizeBytes)} />
                <StatBlock
                  label="Schema"
                  value={`v${snap.data.schemaVersion}${schemaMismatch ? ` / v${snap.data.latestSchemaVersion}` : ''}`}
                  tone={schemaMismatch ? 'warning' : 'default'}
                />
                <StatBlock label="Captures" value={formatCount(snap.data.captures)} />
              </div>
              <p className="mt-2 text-xs text-text-muted">
                {formatCount(snap.data.cases)} cases · {formatCount(snap.data.notes)} notes ·{' '}
                {formatCount(snap.data.selectors)} selectors ·{' '}
                {formatCount(snap.data.extractedData)} extracted indicators
              </p>
              <button
                type="button"
                onClick={() => void handleOpenStorageRoot()}
                className="mt-1 block max-w-full truncate font-mono text-xs text-accent hover:text-accent-hover"
                title="Open storage folder"
              >
                {snap.storage.storageRoot}
              </button>
              <StorageFolderCheck probe={storageProbe} />
            </Section>

            <Section title="Unreconciled deletions">
              <ManifestReconciliation report={reconciliation} />
            </Section>

            <Section title="Processes">
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-left text-text-muted">
                      <th className="py-1 pr-4 font-medium">Type</th>
                      <th className="py-1 pr-4 font-medium">PID</th>
                      <th className="py-1 pr-4 font-medium">CPU</th>
                      <th className="py-1 font-medium">Memory</th>
                    </tr>
                  </thead>
                  <tbody>
                    {snap.processes.map((p) => (
                      <tr key={p.pid} className="border-t border-border text-text-secondary">
                        <td className="py-1 pr-4">{p.type}</td>
                        <td className="py-1 pr-4 font-mono tabular-nums">{p.pid}</td>
                        <td className="py-1 pr-4 font-mono tabular-nums">{p.cpuPercent}%</td>
                        <td className="py-1 font-mono tabular-nums">{p.memoryMB} MB</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Section>
          </TabsContent>

          <TabsContent value="log">
            <LogTab />
          </TabsContent>
        </Tabs>
      </CardContent>
    </Card>
  )
}
