// Verify-core barrel (#122). Re-exports ONLY pure data-functions — leaf
// modules take strings/buffers/PEM, never paths, and touch no fs. The
// fs-reading package verifier (PR2's `evidencePackage.ts`) must stay OFF this
// barrel and be imported via its own subpath, so no renderer/browser bundle
// that wants `canonicalStringify` or `ManifestEntrySchema` ever pulls in `fs`.
// Forbidden anywhere under src/shared/verify/: electron, src/main,
// better-sqlite3, keytar, hono, network calls.
export { canonicalStringify } from '@shared/verify/canonicalJson'
export { packageHash } from '@shared/verify/packageHash'
export type { PackagedArtifact } from '@shared/verify/packageHash'
export { verifyEntrySignature } from '@shared/verify/signature'
export {
  parseTimestampToken,
  extractTimestampTokenCertificatesPem,
  listedServiceOf,
  listedServicesIn,
  SHA256_OID,
  COMMON_NAME_OID
} from '@shared/verify/timestampToken'
export type { ParsedTimestampToken } from '@shared/verify/timestampToken'
// `checkDerStrictness`, the schema-free walker underneath this one, stays off
// the barrel: nothing needs a DER scan that cannot name a CMS field, and an
// entry point with no caller is a surface to keep working for nothing.
export { checkTimestampTokenDerStrictness } from '@shared/verify/derStrictness'
export type {
  DerDeviation,
  DerDeviationKind,
  DerStrictnessReport
} from '@shared/verify/derStrictness'
export {
  verifyManifestChainText,
  describeUnsupportedEntry,
  CAPTURE_ENTRY_HASH_FIELDS
} from '@shared/verify/manifestChain'
export type {
  ChainVerifyResult,
  CaptureChainEntry,
  CaptureEntryHashField,
  UnsupportedEntry
} from '@shared/verify/manifestChain'
export {
  describeRepeatedExhibitNumber,
  exhibitNumberSequences,
  findRepeatedExhibitNumbers,
  highestIssuedExhibitNumber
} from '@shared/verify/exhibitNumbers'
export type { ExhibitNumberAssignment, RepeatedExhibitNumber } from '@shared/verify/exhibitNumbers'
export { bindDerivedFile, matchDerivationEntries } from '@shared/verify/exhibitBinding'
export type {
  DerivationEntryFacts,
  DerivedFileBinding,
  DerivedFileFacts
} from '@shared/verify/exhibitBinding'
export {
  acceptedHeadBefore,
  verifySharedCase,
  verifySharedCaseReplica,
  SHARED_CASE_ENTRY_TYPES,
  SHARED_CASE_SCHEMA_VERSION
} from '@shared/verify/sharedCase'
export type {
  SharedCaseInput,
  SharedCaseReplicaInput,
  SharedCaseMemberChain,
  SharedCaseLineage,
  SharedCaseLineageRoster,
  SharedCaseOutcome,
  SharedCaseMember,
  SharedCaseCitation,
  SharedCaseExclusion,
  SharedCaseFinding,
  SharedCaseVerifyResult
} from '@shared/verify/sharedCase'
export {
  resolveTrustedTimeFromEntries,
  buildTrustedTimeIndexFromEntries,
  stampFor,
  receiptStampFor,
  receiptStampsFromEntries
} from '@shared/verify/trustedTime'
export type {
  TrustedTimeResult,
  MergeReceipt,
  ReceiptStampReport,
  UnboundReceiptStamp
} from '@shared/verify/trustedTime'
export { chainAnchorsFromEntries } from '@shared/verify/chainAnchors'
export type {
  AnchorCover,
  ChainAnchor,
  ChainAnchorReport,
  TimestampingOffSpan,
  UnheldAnchor
} from '@shared/verify/chainAnchors'
export { entryTimeLimitsFromEntries } from '@shared/verify/entryTimeLimits'
export type { EntryTimeLimit } from '@shared/verify/entryTimeLimits'
export { ManifestEntrySchema } from '@shared/schemas'
