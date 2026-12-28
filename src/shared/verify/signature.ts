import { createPublicKey, createVerify } from 'crypto'

// RSA-SHA256 (PKCS#1 v1.5) verification of a manifest entry signature. The
// signature covers the entryHash hex string and is base64-encoded — the same
// claim stock `openssl dgst -sha256 -verify` checks. Pure verify-core: the
// caller supplies the public key PEM; there is no module-global key here.
// Fail-closed: any crypto error (malformed PEM/signature) returns false.
export function verifyEntrySignature(
  entryHashHex: string,
  signatureB64: string,
  publicKeyPem: string
): boolean {
  try {
    return createVerify('sha256').update(entryHashHex).verify(publicKeyPem, signatureB64, 'base64')
  } catch {
    return false
  }
}

// Whether `pem` is a key this build can check an entry signature with. The
// answer verifyEntrySignature cannot give: it returns false both for a wrong
// signature and for a key it cannot use, and only the first one accuses. A
// later schema may name a key type this build does not check, so a key that
// loads but is not RSA is not usable here.
export function isUsablePublicKey(pem: unknown): pem is string {
  if (typeof pem !== 'string') return false
  try {
    return createPublicKey(pem).asymmetricKeyType === 'rsa'
  } catch {
    return false
  }
}
