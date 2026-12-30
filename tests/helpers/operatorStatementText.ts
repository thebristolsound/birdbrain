// Literal copies of the statement an Evidence Package's report.html prints, tags stripped and
// whitespace folded. The Export dialog's test and the report's both read these, so neither can
// change its words alone, and neither takes them from the module it is checking.
export const STATEMENT_VERIFIED =
  'I generated this report from the Birdbrain case identified on the cover. I have not altered ' +
  'the captures, the manifest or the packaged artifacts, and the integrity results reproduced ' +
  'here are those produced by the tool at the verification run recorded under “Manifest ' +
  'reference”.'

export const STATEMENT_UNVERIFIED =
  'I generated this report from the Birdbrain case identified on the cover. I have not altered ' +
  'the captures, the manifest or the packaged artifacts. No verification was run for this ' +
  'export, so the digests reproduced here are those recorded for each capture rather than ' +
  'values recomputed from the stored bytes at the time of export, and I make no statement about ' +
  'whether the stored bytes still match them.'

/** The words a reader sees, so text matches across the source's line breaks. */
export const folded = (text: string | null | undefined): string =>
  (text ?? '').replace(/\s+/g, ' ').trim()
