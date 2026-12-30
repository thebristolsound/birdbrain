// Deterministic JSON stringification for hashing manifest entries: object keys
// sorted (JS default, i.e. UTF-16 code-unit order), undefined properties
// dropped, no whitespace, primitives via JSON.stringify.
//
// This is JCS-shaped (RFC 8785) but intentionally NOT a conformant JCS
// implementation. It deliberately does not Unicode-normalize strings — RFC 8785
// §3.1 also forbids altering string data, and forensically we must hash exactly
// what was captured — and it does not implement JCS number serialization.
// Determinism instead rests on two manifest invariants (guarded by tests):
//   - entry keys are fixed ASCII schema names, so JS code-unit sort, Unicode
//     code-point sort, and the codepoint key sort of the runbook's jq recipe
//     are all byte-identical, and
//   - entry numbers are integers, so JSON.stringify and jq emit the same
//     minimal form.
// String values are free text, and `jq -cS` writes two things in them in other
// bytes. It escapes U+007F, which JSON.stringify leaves as it is; the runbook
// recipe (VERIFY_RECIPES.canonicalEntryBody in verifyProcedure.ts) writes that
// character raw. And an unpaired surrogate, which JSON.stringify writes as an
// escape such as \ud83d, jq refuses or replaces with U+FFFD as it reads it, so
// the recipe cannot hash such an entry. The bytes made here must not change,
// because every signed entry was hashed over them.
// The canonical, court-facing verification is the runbook recipe (jq + sha256
// + `openssl ts -verify`), not an off-the-shelf JCS library. Introducing
// a non-ASCII key or a non-integer field to a manifest body would break these
// invariants and must revisit this function and the runbook together.
export function canonicalStringify(value: unknown): string {
  if (value === undefined) return 'null'
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    const parts: string[] = []
    for (let i = 0; i < value.length; i += 1) {
      parts.push(i in value && value[i] !== undefined ? canonicalStringify(value[i]) : 'null')
    }
    return '[' + parts.join(',') + ']'
  }
  const obj = value as Record<string, unknown>
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort()
  const parts = keys.map((k) => JSON.stringify(k) + ':' + canonicalStringify(obj[k]))
  return '{' + parts.join(',') + '}'
}
