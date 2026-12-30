import { describe, it, expect } from 'vitest'
import {
  OPERATOR_STATEMENT_TITLE,
  operatorAttribution,
  operatorLine,
  operatorStatement
} from '@shared/operatorStatement'

// What report.html prints, tags included, with the line breaks and indents its bytes hold. The
// known answers cover a report on its own only with verification on, so every form is pinned here.
const asPrinted = (options: Parameters<typeof operatorStatement>[0]): string =>
  operatorStatement(options)
    .map(({ text, strong }) => (strong ? `<strong>${text}</strong>` : text))
    .join('')

describe('operatorStatement', () => {
  it('has the title the report prints', () => {
    expect(OPERATOR_STATEMENT_TITLE).toBe('Operator statement')
  })

  it.each([
    [true, 'the captures, the manifest or the packaged artifacts'],
    [false, 'the captures or the manifest']
  ])('refers to the verification run when one ran (packaged: %s)', (packaged, altered) => {
    expect(asPrinted({ verificationRan: true, packaged })).toBe(
      'I generated this report from the Birdbrain case identified on the cover. I have not altered\n' +
        `  ${altered}, and the integrity results reproduced\n` +
        '  here are those produced by the tool at the verification run recorded under “Manifest\n' +
        '  reference”.'
    )
  })

  it.each([
    [true, 'the captures, the manifest or the packaged artifacts'],
    [false, 'the captures or the manifest']
  ])('says in bold that no verification ran when none did (packaged: %s)', (packaged, altered) => {
    expect(asPrinted({ verificationRan: false, packaged })).toBe(
      'I generated this report from the Birdbrain case identified on the cover. I have not altered\n' +
        `  ${altered}. <strong>No verification was run for this\n` +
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
