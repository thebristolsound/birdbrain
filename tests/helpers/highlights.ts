import { LAUNCHED_CAPTURE_BODY } from './launchedBrowser'

// The schema-9 value of a `capture` entry (#2952): a screenshot that shows the Selector highlights.
// Shared by the known-answer and too-old tests. Nothing in the app writes it yet.
export function withHighlights(
  fields: Record<string, unknown>,
  highlights: unknown = true
): Record<string, unknown> {
  const inventory = fields.inventory as { screenshot: object }
  return {
    ...fields,
    inventory: { ...inventory, screenshot: { ...inventory.screenshot, highlights } },
    schemaVersion: 9
  }
}

// The launched entry manifestSchema7.test.ts freezes, with highlights in its screenshot. Its digest
// is frozen in manifestSchema9.test.ts.
export const HIGHLIGHTS_CAPTURE_BODY = withHighlights(LAUNCHED_CAPTURE_BODY)
