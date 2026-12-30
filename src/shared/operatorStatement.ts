// The statement report.html makes in the Operator's name, and the line that names the Operator.
// The report prints both from here, and the Export dialog shows them before the export (#2594), so
// the two cannot be worded apart.

/** The heading of the statement in the report and in the dialog. */
export const OPERATOR_STATEMENT_TITLE = 'Operator statement'

/** A run of plain text, never markup: the report escapes it and the dialog renders it as text. */
export interface StatementPiece {
  text: string
  strong: boolean
}

export interface OperatorStatementFacts {
  /** Whether the export verified at least one Exhibit. With none to verify, no run took place. */
  verificationRan: boolean
  /** Whether the report is in an Evidence Package. One on its own encloses no artifacts. */
  packaged: boolean
}

/**
 * The statement, in order. The line breaks and indents are the ones the report's bytes hold, so
 * they stay as they are; HTML folds them in both places.
 */
export function operatorStatement({
  verificationRan,
  packaged
}: OperatorStatementFacts): StatementPiece[] {
  const altered = packaged
    ? 'the captures, the manifest or the packaged artifacts'
    : 'the captures or the manifest'
  const opening = `I generated this report from the Birdbrain case identified on the cover. I have not altered
  ${altered}`
  if (verificationRan) {
    return [
      {
        text: `${opening}, and the integrity results reproduced
  here are those produced by the tool at the verification run recorded under “Manifest
  reference”.`,
        strong: false
      }
    ]
  }
  return [
    { text: `${opening}. `, strong: false },
    {
      text: `No verification was run for this
  export`,
      strong: true
    },
    {
      text: `, so the digests reproduced here are those recorded for each capture rather than
  values recomputed from the stored bytes at the time of export, and I make no statement about
  whether the stored bytes still match them.`,
      strong: false
    }
  ]
}

export interface OperatorIdentity {
  operatorName: string
  operatorRole: string
  operatorOrganization: string
}

/** The name, then the role and the organisation where they are set. */
export function operatorLine(operator: OperatorIdentity): string {
  const tail = [operator.operatorRole, operator.operatorOrganization].filter(Boolean).join(', ')
  return tail ? `${operator.operatorName} — ${tail}` : operator.operatorName
}

/** The line under the statement. */
export function operatorAttribution(operator: OperatorIdentity): string {
  return `Operator: ${operatorLine(operator)}.`
}
