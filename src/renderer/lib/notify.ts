import type { ReactNode } from 'react'
import { toast } from 'sonner'
import type { LogCode } from '@shared/types'
import type { RendererLogPayload } from '@shared/ipc'
import { NO_OPERATOR_NAME } from '@shared/constants'

// The single boundary where a failure becomes both durable and visible.
// Errors and warnings are logged AND toasted; success, info and attention are
// toast-only, because a durable log of "Case exported" is noise in a bug report.

// message is what the tester reads; code is what survives on disk. They are
// separate parameters precisely because the first may name a case and the
// second may not.
export interface NotifyOpts {
  code?: LogCode
  context?: RendererLogPayload['context']
  cause?: unknown
  correlationId?: string
  // The subtitle line, wrapped like a notice's below.
  description?: string
}

// The mock's toast carries a subtitle line and at most one action.
export interface NotifySuccessOpts {
  description?: string
  action?: { label: string; onClick: () => void }
  // Tells apart two notices with the same words, when each has an action of its own.
  key?: string
  // Shows the whole subtitle, for one that is a sentence. A path stays on one line.
  wrap?: boolean
  // Stands in for the medallion of the notice's kind.
  icon?: ReactNode
}

// AppToaster cuts a subtitle to one line.
const WRAPPED = { description: 'whitespace-normal!' }

// A retry loop would otherwise fire dozens of toasts and bury the app, so
// identical messages collapse onto one sonner id and repeat in place.
function toastId(message: string): string {
  let hash = 0
  for (let i = 0; i < message.length; i++) {
    hash = (hash * 31 + message.charCodeAt(i)) | 0
  }
  return `n${hash}`
}

// Only the constructor name crosses the boundary. cause.message is the prose
// vector the allowlist exists to exclude, and String(cause) is worse — for a
// thrown string it IS the prose.
function causeName(cause: unknown): string | undefined {
  if (cause === undefined) return undefined
  return cause instanceof Error ? cause.name : 'UnknownError'
}

function durable(level: 'error' | 'warn', opts: NotifyOpts): Promise<string | undefined> {
  // A missing code must NOT skip the write. notify.error(message) is the
  // advertised one-argument form, and silently dropping those entries would
  // leave the toast with no correlation id and the failure absent from the
  // bug report — breaking the guarantee that every error is both visible and
  // durable, for exactly the call sites that were least careful.
  const code = opts.code ?? 'app.unclassified_error'
  return window.birdbrain.diagnostics
    .log({ level, code, context: opts.context, error: causeName(opts.cause) })
    .catch(() => undefined)
  // The logger is best-effort; a failed log must not mask the original error.
}

function reportAction(correlationId?: string) {
  return {
    label: 'Report this',
    onClick: () =>
      window.dispatchEvent(new CustomEvent('birdbrain:report', { detail: { correlationId } }))
  }
}

// The log id is only known once the IPC round-trip resolves, but the toast has
// to appear immediately — a tester must not wait on the main process to see
// that something failed. So show the toast now with whatever id the caller
// supplied, then re-render it under the same sonner id once the real
// correlation id arrives. Without this second call, Report this dispatches
// undefined and the bug report cites no log entry at all.
function toastWithReport(kind: 'error' | 'warning', message: string, opts: NotifyOpts): void {
  const id = toastId(message)
  const show = (correlationId?: string): void => {
    const config = {
      id,
      description: opts.description,
      classNames: WRAPPED,
      // No correlation id yet means the log write is still in flight. Showing
      // an enabled Report this in that window is worse than showing none: the
      // click opens the dialog with an undefined id, and the later re-render
      // cannot reach into an already-open dialog to correct it — so the
      // tester's bundle silently fails to identify the failure they picked.
      // The toast itself appears immediately either way; only the action waits.
      action: correlationId ? reportAction(correlationId) : undefined
    }
    if (kind === 'error') toast.error(message, config)
    else toast.warning(message, config)
  }

  show(opts.correlationId)
  void durable(kind === 'error' ? 'error' : 'warn', opts).then((logged) => {
    if (logged) show(logged)
  })
}

function noticeConfig(
  message: string,
  { description, action, key, wrap, icon }: NotifySuccessOpts
) {
  // The subtitle joins the id because it can name a distinct result (two exports'
  // paths): keyed on the title alone, the second would overwrite the first.
  const id = toastId([message, description, key].filter((part) => part !== undefined).join('\n'))
  return { id, description, action, icon, classNames: wrap ? WRAPPED : undefined }
}

export const notify = {
  error(message: string, opts: NotifyOpts = {}): void {
    toastWithReport('error', message, opts)
  },

  warn(message: string, opts: NotifyOpts = {}): void {
    toastWithReport('warning', message, opts)
  },

  success(message: string, opts: NotifySuccessOpts = {}): void {
    toast.success(message, noticeConfig(message, opts))
  },

  // A result to look at, whose parts main has logged already, so it writes no entry of its own.
  attention(message: string, opts: NotifySuccessOpts = {}): void {
    toast.warning(message, noticeConfig(message, opts))
  },

  info(message: string, opts: NotifySuccessOpts = {}): void {
    toast.info(message, noticeConfig(message, opts))
  }
}

// Every string the old `message` parameter used to carry now lives only here:
// visible in toasts and the Log tab, never serialised. Record<LogCode, string>
// makes a new code a compile error until it has a label, which is what keeps
// this list and LOG_CODES from drifting apart.
const CODE_LABELS: Record<LogCode, string> = {
  'app.session_start': 'Session started',
  'app.uncaught_exception': 'Birdbrain hit an unexpected error',
  'app.unhandled_rejection': 'A background task failed',
  // A process ending, beside app.window_unresponsive's process that is alive and stuck.
  'app.render_process_gone': 'A page process stopped',
  'app.child_process_gone': 'A helper process stopped',
  'app.storage_init_failed': "Couldn't open the storage folder. Using the default location.",
  'app.storage_change_refused':
    'The storage folder was not changed: Birdbrain could not confirm that the new one holds every Case folder. Choose it again in Settings → Storage to see why.',
  'app.egress_apply_failed': "Couldn't send the Wayback pane through the Egress",
  'app.vpn_check_failed': "Couldn't read this computer's routing table to check for a VPN",
  'capture.failed': 'Capture failed',
  'capture.screenshot_dropped': 'Screenshot too large to store',
  'capture.server_started': 'Capture server started',
  'capture.extraction_failed': "Couldn't extract data from the page",
  'ipc.handler_threw': 'An internal request failed',
  'ipc.request_refused': 'The app turned down a request',
  'ipc.request_threw': 'A request failed with an unexpected error',
  'query.failed': "Couldn't load data",
  'mutation.failed': 'Something went wrong. Please try again.',
  'react.render_error': 'This part of the app failed to render',
  'app.unclassified_error': 'Something went wrong',
  'app.startup_failed': 'Birdbrain could not start',
  'app.bug_report_failed': 'Could not save the diagnostic report',
  'app.installation_id': 'Installation identified',
  'app.extension_sync_failed': "Couldn't prepare the extension folder for this version",
  'app.extension_sweep_failed': "Couldn't clear an old copy of the extension folder",
  // Fires when the advertised copy is consistent and its stamp is not this
  // version's, which includes a folder this build replaced but could not stamp
  // (pinned by `advertises the new copy under the previous stamp when only the
  // stamp write fails`), so the wording claims nothing about which bytes are
  // there. The
  // advice is quit-then-relaunch rather than "reload it" because retrying the
  // copy is what needs Chrome's handles released; a reload re-reads the same
  // path (#1493 rounds 3 to 5).
  'app.extension_version_stale':
    'The extension folder couldn\'t be fully refreshed. Quit Chrome, relaunch Birdbrain, then load the folder "Open extension folder" shows.',
  // --- appended: labels for the real console.* call sites Task 1 migrated ---
  'captureServer.selector_create_failed': "Couldn't create the selector",
  'captureServer.tag_apply_failed': "Couldn't apply the tag",
  'captureServer.note_create_failed': "Couldn't create the note",
  'captureServer.self_test_cleanup_failed': "Couldn't clean up after the pipeline self-test",
  'captureServer.self_test_sandbox_kept':
    'Kept the pipeline self-test case: something other than the self-test wrote to it',
  'captureServer.self_test_storage_unavailable':
    'Kept a pipeline self-test case: the capture storage folder could not be read',
  'captureServer.self_test_temp_root_removed':
    'Removed a temporary folder left by the pipeline self-test',
  // Errno-neutral on purpose: one label serves two surfaces. In the Log tab it
  // reads a boot EADDRINUSE entry; as a toast it can only follow a successful
  // bind, because boot fails before setLoggerWindow and exits — so a label
  // naming the port as in use would be wrong in the only case it can toast.
  // The entry's errorCode carries the errno either way.
  'captureServer.listen_failed': "The capture server's listener failed",
  'captureLifecycle.tls_refetch_failed': "Couldn't re-fetch the site's certificate chain",
  'captureLifecycle.selector_match_failed': "Couldn't check a Capture against Selectors",
  'captureLifecycle.reprocess_failed': "Couldn't reprocess this capture",
  'captureLifecycle.duplicate_reconcile_failed':
    "The duplicate was created, but its trusted-time status couldn't be refreshed",
  'captureLifecycle.duplicate_cleanup_failed':
    "The duplicate failed, and its copied files couldn't be removed",
  'captureLifecycle.delete_purge_failed':
    "The capture was deleted, but its files couldn't be removed yet",
  'captureLifecycle.delete_recovery_failed':
    "Couldn't put back or remove the files of an interrupted capture delete",
  'backgroundRenderer.trim_failed': "Couldn't trim the screenshot",
  'backgroundRenderer.scroll_reset_failed': "Couldn't scroll the page back after loading it",
  'backgroundRenderer.transaction_record_failed':
    'A background Capture was stored without its Transaction Record',
  'backgroundRenderer.cleanup_failed': "Couldn't clean up the background capture",
  'backgroundRenderer.pdf_failed': 'A background Capture was stored without its PDF',
  'backgroundRenderer.consent_blocker_disable_failed':
    "Couldn't turn off the cookie-notice blocker",
  'backgroundRenderer.consent_blocker_enable_failed': "Couldn't turn on the cookie-notice blocker",
  'backgroundRenderer.render_completed': 'Rendered a page in the background',
  'backgroundRenderer.render_failed': 'A background render stopped before it finished',
  'backgroundRenderer.job_stored': 'Stored a background capture',
  'backgroundRenderer.job_skipped':
    'Skipped a background capture: its address or its link source was refused',
  'backgroundRenderer.job_failed': 'A background capture failed',
  'backgroundRenderer.job_cancelled': 'Cancelled a background capture',
  'backgroundRenderer.job_phase_failed': "Couldn't record a background capture's progress",
  'backgroundRenderer.job_queue_failed': "Couldn't read or update the background capture queue",
  'backgroundRenderer.job_memory_held': 'A background capture is waiting for free memory',
  'backgroundRenderer.job_view_failed': "Couldn't show a background capture's state",
  'consentBlocker.filter_engine_failed': "Couldn't load the cookie-notice filter lists",
  'selectorLifecycle.retroactive_match_failed':
    "Couldn't match a Selector against existing Captures",
  'serverToken.token_persist_failed': "Couldn't save the extension connection token",
  'companionPairing.read_failed': "Couldn't read the paired browsers. Pair each one again.",
  'companionPairing.file_invalid': 'The list of paired browsers was invalid. Pair each one again.',
  'companionPairing.last_used_write_failed': "Couldn't save when a paired browser was last used",
  'companionPairing.request_failed': "Couldn't answer a browser's pairing request",
  'companionRelay.finished': "The Companion read a tab's address and title",
  'companionRelay.failed': 'A Companion session failed',
  'companionRelay.closed_by_companion': 'The Companion ended a session early',
  'companionRelay.timed_out': 'A Companion session stopped answering',
  'settings.schema_invalid':
    'Saved settings were invalid. Using defaults, except the Egress and timestamping choice.',
  'thumbnails.generate_failed': "Couldn't generate a thumbnail",
  'timestampWorker.stamp_failed': "Couldn't get a trusted timestamp for an Exhibit",
  'timestampWorker.queue_failed': "Couldn't finish the queue of pending trusted timestamps",
  'timestampWorker.status_refresh_failed':
    "The trusted timestamp was recorded, but the Capture's trusted-time status couldn't be refreshed",
  'timestampWorker.receipt_stamp_failed':
    "Couldn't get a trusted timestamp for a sync receipt in a shared case",
  'trustedTime.shared_case_walk_failed':
    "Couldn't read other members' records in a Shared Case. Trusted time shows only timestamps this computer recorded.",
  'trustedTime.local_chain_unreadable':
    "Couldn't read a Case's signed records. Its trusted-time status may be out of date.",
  'app.webview_attach_refused': "A page view was blocked by the app's security policy",
  'app.webview_requests_blocked': "Birdbrain blocked requests outside a page view's allow-list",
  'app.quit_note_lost': 'Birdbrain went on without a note change it could not save',
  'db.snapshot_created': 'Saved a database snapshot before upgrading',
  'db.snapshot_prune_failed': "Couldn't remove an old database snapshot",
  'db.snapshot_restore_failed': "Couldn't restore the database snapshot",
  'db.snapshot_restore_left_no_database':
    "Couldn't restore the database snapshot, and the database file is no longer readable",
  'db.restore_rejected': 'Restore refused. The database was not changed.',
  'db.restore_replace_failed': "Couldn't replace the database with the restored file",
  'db.restore_snapshot_move_failed':
    "Restored the database, but couldn't add its pre-migration snapshot to the list",
  'db.reopen_failed': "Couldn't reopen the database.",
  'db.startup_unreadable': 'Birdbrain could not read its database at startup',
  'db.startup_recovery_failed': "Couldn't restore a database copy at startup",
  'db.startup_restored': 'Restored a database copy at startup',
  'db.startup_readable': 'The database could be read again at startup, and nothing was replaced',
  'db.startup_restore_ended_earlier': 'A database restore failed on an earlier start',
  'db.startup_started_as_is': 'Started on the database as it is after a failed restore',
  'db.startup_missing': 'The database file was missing at startup',
  'db.startup_started_empty': 'Started with an empty database after the file went missing',
  'db.startup_first_launch_finished': 'Finished a first launch that had stopped early',
  'db.startup_log_kept': 'Kept a copy of the database log in the db-snapshots folder at startup',
  'db.intact_check_in_place': "Checked the database in place: it couldn't be copied for the check",
  'signingKey.unprotected_key_acknowledged':
    "This installation's signing key is not protected at rest. See Settings → Diagnostics.",
  'signingKey.generation_declined': 'Birdbrain quit: the signing key warning was not acknowledged.',
  'signingKey.re_encrypt_suggested':
    'The OS credential store has a newer key than the one protecting the signing key',
  'settings.unreadable_timestamping_fail_closed':
    "Couldn't read saved settings. Timestamping stays off unless switched on, and only Shared Case sync is sent unless an Egress is chosen.",
  'settings.unreadable_write_refused':
    "Couldn't read saved settings. The change applies until Birdbrain quits but was not saved.",
  'settings.fresh_install_seed_failed': "Couldn't save initial settings",
  'settings.retired_fields_cleanup_failed':
    "Couldn't remove retired AI settings from the settings file",
  'settings.ignore_patterns_invalid':
    'Some saved ignored URL patterns are invalid. See Settings → Capture.',
  'demoCase.seeded': 'Added the demonstration case',
  'demoCase.fixture_missing': 'The demonstration case is not bundled with this build',
  'demoCase.seed_failed': "Couldn't add the demonstration case",
  'demoCase.latch_failed': "Couldn't record that the demonstration case was set up",
  'demoCase.artifact_cleanup_failed':
    "The demonstration case was removed, but its files couldn't be deleted",
  'exhibits.backfill_failed': "Couldn't finish the exhibit migration for a case",
  'db.deleted_pin_text_failed': "Couldn't clear the note of a deleted pin in a case",
  'db.pin_notes_failed': "Couldn't add the notes of a case's pins to its Notes",
  'db.pin_notes_written': 'Added the notes of existing pins to Notes',
  'db.pin_notes_differ': 'Found pins whose own text differs from their note in Notes',
  'db.member_annotations_unreadable': "Couldn't read another member's annotations on a capture",
  'exhibits.backfill_deferred': NO_OPERATOR_NAME.replace(/^No /, 'Exhibit migration waits for an '),
  'exhibits.renumber_unconfirmed_id':
    "Left an exhibit unnumbered: the case's records do not confirm which entry it is",
  'exhibits.thumbnail_unconfirmed_id':
    "Left an exhibit's thumbnail unrecorded: the case's records do not confirm which entry it is",
  'exhibits.derivation_failed': "Couldn't record what was read from an exhibit",
  'exhibits.derivation_unrecovered':
    "Couldn't match a file named in the case's records to what is stored",
  'exhibits.report_unchecked': "Couldn't check whether a committed file is a tool report",
  'exhibits.path_unrepaired': "Couldn't repair the file location of an imported exhibit",
  'staging.path_unrepaired': "Couldn't repair the file location of an imported pooled file",
  'staging.upload_failed': "Couldn't add a file to the Staging Pool",
  'staging.commit_failed': "Couldn't commit a pooled file to the case",
  'staging.discard_failed': "Couldn't delete a pooled file; it stays in the pool",
  'persona.orphan_partition_clear_failed':
    "Couldn't check for or stop background captures under a persona no longer on file",
  'persona.orphan_sweep_skipped':
    'Skipped the check for captures under a missing persona because the data folders differ',
  'searchFields.build_failed': "Couldn't index a capture's links and headers for search",
  'searchFields.check_failed': "Couldn't check a search hit against the stored capture",
  'searchFields.ensure_failed': "Couldn't index this case's links and headers for search",
  'searchFields.search_failed': "Couldn't search this case's links and headers",
  'searchFields.source_missing':
    "Couldn't find a capture's stored page to index its links and headers for search",
  'searchFields.unreviewed_failed': "Couldn't list this case's unreviewed captures",
  'sharing.stream_failed': 'An incoming sharing request failed',
  'sharing.first_session_failed': "Joined the Case, but the first sync didn't complete",
  'sharing.older_member':
    "A teammate's Birdbrain is older and sent no annotations on images this sync",
  'sharing.binding_unavailable': "Shared Cases can't run on this computer",
  'sharing.accept_failed': 'Stopped accepting connections from teammates',
  'sharing.connection_failed': "A teammate's connection failed before it started",
  'sharing.sync_off': 'Automatic sync is off: sharing is not available on this computer',
  'sharing.sync_start_failed': "Sharing didn't start; the next round tries again",
  'sharing.case_sync_failed': "Couldn't sync a Shared Case; the next round tries again",
  'sharing.member_left_unreadable': "Couldn't read when a member left a shared case",
  'launchedBrowser.launch_failed': "Couldn't launch the browser",
  'launchedBrowser.egress_bypass':
    'Ended the Capture Session: a response in the launched browser did not come from an address ' +
    'and port Birdbrain found for the Egress proxy',
  'launchedBrowser.target_unwatched':
    'Ended the Capture Session: a tab in the launched browser could not be watched',
  'launchedBrowser.egress_changed': 'Ended the Capture Session: the Egress changed',
  'launchedBrowser.stop_failed': 'The launched browser did not exit after Birdbrain killed it',
  'launchedBrowser.extension_failed': "Birdbrain's extension did not load in the launched browser",
  'launchedBrowser.profile_remove_failed': "Couldn't delete the launched browser's profile",
  'launchedBrowser.target_setup_failed': "Couldn't set up a tab in the launched browser",
  'launchedBrowser.version_save_failed': "Couldn't save the launched browser's version",
  'launchedBrowser.profiles_swept': 'Deleted leftover launched browser profiles',
  'launchedBrowser.profile_sweep_failed': "Couldn't delete a leftover launched browser profile",
  'launchedBrowser.leftover_running': 'A launched browser from an earlier run may still be open',
  'launchedBrowser.capture_failed': 'A Capture in the launched browser failed',
  'launchedBrowser.capture_part_failed':
    'A Capture in the launched browser was stored without its Transaction Record or PDF',
  'launchedBrowser.shortcut_failed': 'The capture shortcut could not be registered',
  'launchedBrowser.selector_check_failed':
    "Couldn't check a page in the launched browser against the Case's Selectors",
  'app.window_unresponsive': 'The window, or a page shown in it, stopped responding',
  'app.window_call_stack': 'Recorded the code the window was running when it stopped responding',
  'app.window_responsive': 'The window, or a page shown in it, is responding again'
}

export function labelForCode(code: LogCode): string {
  return CODE_LABELS[code]
}
