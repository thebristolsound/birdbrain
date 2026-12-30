import type { CompanionAdmissionRequest } from '@main/services/captureLifecycle'

// What the Companion's engine hands the Capture Lifecycle for one page: every file it can take, and
// no Transaction Record. The bytes are invented, because admission parses none of them.
export function companionRequest(
  caseId: string,
  overrides: Partial<CompanionAdmissionRequest> = {}
): CompanionAdmissionRequest {
  return {
    route: 'companion',
    caseId,
    url: 'https://example.com/companion',
    title: 'Companion page',
    timestamp: '2026-12-30T10:00:00.000Z',
    mhtml: Buffer.from('MIME-Version: 1.0\r\n\r\ncompanion page'),
    screenshot: Buffer.from('companion screenshot bytes'),
    textContent: 'companion text',
    pdf: Buffer.from('%PDF-1.7 companion bytes'),
    browserVersion: 'Chrome/159.0.0.0',
    userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/159.0.0.0',
    extensionVersion: '1.4.0',
    inventory: {
      mhtml: { present: true, pinnedImages: 0, pinnedImagesNotLoaded: 0 },
      transactionRecord: { present: false, reason: 'page-not-recorded' },
      screenshot: {
        present: true,
        scaled: false,
        truncated: true,
        trimmed: false,
        contentWidth: 1184,
        contentHeight: 40000,
        width: 1184,
        height: 16384
      },
      pdf: { present: true, afterCollection: true }
    },
    scrollToLoad: {
      requested: true,
      ran: true,
      outcome: 'stopped-growing',
      endHeight: 40000,
      scrollLockLifted: false
    },
    ...overrides
  }
}
