import { describe, it, expect } from 'vitest'
import {
  OPERATOR_STATEMENT_TITLE,
  operatorAttribution,
  operatorLine,
  operatorStatement
} from '@shared/operatorStatement'

// What report.html prints, tags included, with the line breaks and indents its bytes hold.
const asPrinted = (options: Parameters<typeof operatorStatement>[0]): string =>
  operatorStatement(options)
    .map(({ text, strong }) => (strong ? `<strong>${text}</strong>` : text))
    .join('')

describe('operatorStatement', () => {
  it('has the title the report prints', () => {
    expect(OPERATOR_STATEMENT_TITLE).toBe('Operator statement')
  })

  it('refers to the verification run when one ran', () => {
    expect(asPrinted({ verificationRan: true })).toBe(
      'I generated this report from the Birdbrain case identified on the cover. I have not altered\n' +
        '  the captures, the manifest or the packaged artifacts, and the integrity results reproduced\n' +
        '  here are those produced by the tool at the verification run recorded under “Manifest\n' +
        '  reference”.'
    )
  })

  it('says in bold that no verification ran when none did', () => {
    expect(asPrinted({ verificationRan: false })).toBe(
      'I generated this report from the Birdbrain case identified on the cover. I have not altered\n' +
        `  the captures, the manifest or the packaged artifacts. <strong>No verification was run for this\n` +
        '  export</strong>, so the digests reproduced here are those recorded for each capture rather than\n' +
        '  values recomputed from the stored bytes at the time of export, and I make no statement about\n' +
        '  whether the stored bytes still match them.'
    )
  })
})

describe('operatorLine', () => {
  const named = (operatorRole: string, operatorOrganization: string) => ({
    operatorName: 'Riley Quinn',
    operatorRole,
    operatorOrganization
  })

  it.each([
    ['the name alone', named('', ''), 'Riley Quinn'],
    ['the role', named('Analyst', ''), 'Riley Quinn — Analyst'],
    ['the organisation', named('', 'Harbour Watch'), 'Riley Quinn — Harbour Watch'],
    ['both', named('Analyst', 'Harbour Watch'), 'Riley Quinn — Analyst, Harbour Watch']
  ])('gives %s', (_name, operator, line) => {
    expect(operatorLine(operator)).toBe(line)
    expect(operatorAttribution(operator)).toBe(`Operator: ${line}.`)
  })
})
