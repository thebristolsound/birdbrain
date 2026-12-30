import type {
  BoundTlsAbsence,
  PDF_ABSENCE_REASONS,
  SCREENSHOT_ABSENCE_REASONS,
  ScrollToLoadOutcome,
  TRANSACTION_RECORD_ABSENCE_REASONS
} from '@shared/types'

// The wording of each absence reason (#1816), written out here and not read from the model's
// tables, so a sentence changed in the model fails its test until it is changed here too. The
// Transaction Record and Bound TLS Details sentences are the accepted drawing's frames 3 and 6,
// and the PDF's `failed` is frame 2's; the drawing has no frame for the other PDF reasons or for an
// absent screenshot (#2380). Each table is keyed by its whole reason list, so a reason added to
// the schema fails to typecheck until it has wording.

export const NOTHING_MISSING_WORDING =
  'Page archive, screenshot, Transaction Record and PDF present.'
export const NOT_RECORDED_WORDING = 'Not recorded by this Capture'
export const WITHHELD_WORDING =
  "Withheld. No verified Manifest Entry matches this Capture's database record, so these records cannot be shown as signed."

export const TRANSACTION_RECORD_ABSENCE_WORDING: Record<
  (typeof TRANSACTION_RECORD_ABSENCE_REASONS)[number],
  string
> = {
  'not-taken': 'this build does not take one for this kind of Capture',
  failed: 'the recording failed. The page archive is unaffected',
  'page-not-recorded': 'the recording did not cover the page itself',
  'back-forward-cache':
    'the browser restored the page from its back-forward cache, so no request loaded it'
}

export const PDF_ABSENCE_WORDING: Record<(typeof PDF_ABSENCE_REASONS)[number], string> = {
  'not-taken': 'this build does not take one for this kind of Capture',
  failed: 'the browser failed to render one',
  'not-taken-passive': 'a Capture taken without a click takes none'
}

export const SCREENSHOT_ABSENCE_WORDING: Record<
  (typeof SCREENSHOT_ABSENCE_REASONS)[number],
  string
> = {
  failed: 'Birdbrain tried to take one and stored none',
  'turned-off': 'the Capture screenshots setting was off'
}

export const BOUND_TLS_ABSENCE_WORDING: Record<BoundTlsAbsence, string> = {
  'not-recorded': 'the browser recorded no connection for the page',
  'not-https': 'the page was not loaded over HTTPS',
  'from-cache': 'the browser served the page from its cache, over no connection',
  'not-reported': "the browser did not report the connection's details"
}

export const SCROLL_TO_LOAD_WORDING: Record<ScrollToLoadOutcome, string> = {
  'nothing-to-scroll': 'Ran · the page did not scroll · no scroll lock lifted',
  'height-cap': 'Ran · stopped at the height limit, 8,420 px · no scroll lock lifted',
  'stopped-growing': 'Ran · the page stopped growing at 8,420 px · no scroll lock lifted',
  'time-budget': 'Ran · stopped when time ran out, at 8,420 px · no scroll lock lifted'
}
