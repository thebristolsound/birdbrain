import type { ExportContentsSummary } from '@shared/types'

/** The preflight's contents of a Case that holds no files and no notes. */
export const NO_CONTENTS: ExportContentsSummary = {
  pageArchives: { files: 0, bytes: 0 },
  screenshots: {
    captureCount: 0,
    stored: { files: 0, bytes: 0 },
    recorded: { files: 0, bytes: 0 }
  },
  noteCount: { withPins: 0, withoutPins: 0 }
}
