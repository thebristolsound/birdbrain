import { AsnConvert } from '@peculiar/asn1-schema'
import { GeneralName, Name } from '@peculiar/asn1-x509'
import { TSTInfo, id_ct_tstInfo } from '@peculiar/asn1-tsp'
import { ContentInfo, SignedData, id_signedData } from '@peculiar/asn1-cms'
import { KNOWN_TSA_SERVICES, type TsaService } from '@shared/verify/tsaServices'

// RFC 3161 token parsing (verify-core). Pure ASN.1 structural reads — the
// CANONICAL court verification path remains `openssl ts -verify` against the
// TSA chain (decision D5/#113); this code never hand-rolls CMS signature
// crypto. The network half (building/sending a TimeStampReq) stays in
// `src/main/services/timestamp.ts`.

// NIST SHA-256 OID. The server-computed contentHash is a SHA-256 digest, so the
// imprint algorithm is fixed to match. Per RFC 5754 the AlgorithmIdentifier
// parameters are absent (not NULL) for SHA-2.
export const SHA256_OID = '2.16.840.1.101.3.4.2.1'

export const COMMON_NAME_OID = '2.5.4.3'

export interface ParsedTimestampToken {
  // Hex of the TSTInfo message imprint; equals the capture's contentHash when
  // the token belongs to that capture.
  messageImprintHex: string
  // The trusted time asserted by the TSA ("the content existed no later than").
  stampedAt: Date
  // Human-readable TSA identity, when the token carries one.
  tsaName?: string
}

export function derToPem(label: string, der: Buffer): string {
  const body =
    der
      .toString('base64')
      .match(/.{1,64}/g)
      ?.join('\n') ?? ''
  return `-----BEGIN ${label}-----\n${body}\n-----END ${label}-----\n`
}

// Best-effort human-readable name for a TSTInfo `tsa` GeneralName. Prefers the
// simple string CHOICEs; falls back to the commonName of a directoryName
// (what DigiCert and most commercial TSAs populate).
export function generalNameToString(name: GeneralName): string | undefined {
  if (name.dNSName) return name.dNSName
  if (name.rfc822Name) return name.rfc822Name
  if (name.uniformResourceIdentifier) return name.uniformResourceIdentifier
  if (name.directoryName) return commonNameOf(name.directoryName)
  return undefined
}

export function commonNameOf(dirName: Name): string | undefined {
  for (const rdn of dirName) {
    for (const attr of rdn) {
      // attr.value is a parsed DirectoryString; toString() yields the text.
      if (attr.type === COMMON_NAME_OID) return attr.value.toString() || undefined
    }
  }
  return undefined
}

export function bufToHex(buf: ArrayBuffer): string {
  return Buffer.from(buf).toString('hex')
}

// Falls back to the signing certificate's subject CN for the TSA identity. Many
// commercial TSAs (DigiCert included) leave TSTInfo's optional `tsa` field
// unspecified and instead identify themselves through the embedded responder
// certificate, located here via the SignerInfo's issuer+serial.
export function signerCommonName(signedData: SignedData): string | undefined {
  const sid = signedData.signerInfos[0]?.sid?.issuerAndSerialNumber
  if (!sid || !signedData.certificates) return undefined
  const targetSerial = bufToHex(sid.serialNumber)
  for (const choice of signedData.certificates) {
    const cert = choice.certificate
    if (cert && bufToHex(cert.tbsCertificate.serialNumber) === targetSerial) {
      return commonNameOf(cert.tbsCertificate.subject)
    }
  }
  return undefined
}

interface OpenedToken {
  signedData: SignedData
  /** The DER of the TSTInfo, the bytes the authority signed. */
  content: ArrayBuffer
}

function openToken(tokenDer: Buffer): OpenedToken {
  const contentInfo = AsnConvert.parse(tokenDer, ContentInfo)
  if (contentInfo.contentType !== id_signedData) {
    throw new Error(`Unexpected token contentType: ${contentInfo.contentType}`)
  }
  const signedData = AsnConvert.parse(contentInfo.content, SignedData)
  const encap = signedData.encapContentInfo
  if (encap.eContentType !== id_ct_tstInfo || !encap.eContent) {
    throw new Error('Token does not encapsulate a TSTInfo')
  }
  const content = encap.eContent.single?.buffer ?? encap.eContent.any
  if (!content) throw new Error('Token has empty eContent')
  return { signedData, content }
}

// Parses an RFC 3161 timestamp token (a CMS SignedData over a TSTInfo) and
// returns its structural fields. Does NOT verify the TSA signature — that is the
// canonical `openssl ts -verify` path (D5). Throws if the bytes are not a CMS
// signed-data structure wrapping a TSTInfo.
export function parseTimestampToken(tokenDer: Buffer): ParsedTimestampToken {
  const { signedData, content } = openToken(tokenDer)
  const tstInfo = AsnConvert.parse(content, TSTInfo)
  const messageImprintHex = Buffer.from(tstInfo.messageImprint.hashedMessage.buffer).toString('hex')
  const tsaName =
    (tstInfo.tsa ? generalNameToString(tstInfo.tsa) : undefined) ?? signerCommonName(signedData)

  return { messageImprintHex, stampedAt: tstInfo.genTime, tsaName }
}

const SUBJECT_KEY_IDENTIFIER_OID = '2.5.29.14'

const sameBytes = (a: ArrayBuffer, b: ArrayBuffer): boolean => Buffer.from(a).equals(Buffer.from(b))

// The names that say who signed: those of the certificate each SignerInfo points
// to, and the issuer a SignerInfo states, which stands in for a certificate the
// token does not hold.
function signerNames({ signerInfos, certificates }: SignedData): Name[] {
  const embedded = (certificates ?? []).flatMap(({ certificate }) =>
    certificate ? [certificate.tbsCertificate] : []
  )
  return signerInfos.flatMap(({ sid }) => {
    const { issuerAndSerialNumber: named, subjectKeyIdentifier: keyId } = sid
    if (named) {
      const bySerial = embedded.filter((cert) => sameBytes(cert.serialNumber, named.serialNumber))
      const issuer = AsnConvert.serialize(named.issuer)
      const exact = bySerial.filter((cert) => sameBytes(AsnConvert.serialize(cert.issuer), issuer))
      const signers = exact.length > 0 ? exact : bySerial
      return [named.issuer, ...signers.flatMap((cert) => [cert.subject, cert.issuer])]
    }
    if (!keyId) return []
    // The extension holds the identifier as an OCTET STRING of its own.
    const wrapped = AsnConvert.serialize(keyId)
    return embedded
      .filter((cert) =>
        cert.extensions?.some(
          ({ extnID, extnValue }) =>
            extnID === SUBJECT_KEY_IDENTIFIER_OID && sameBytes(extnValue.buffer, wrapped)
        )
      )
      .flatMap((cert) => [cert.subject, cert.issuer])
  })
}

const wordText = (text: string): string => text.replace(/[^A-Za-z0-9]/g, '').toLowerCase()
const bytesText = (bytes: ArrayBuffer | Buffer): string =>
  wordText(Buffer.from(bytes as ArrayBuffer).toString('latin1'))

/**
 * The listed services a token names, by the rule `check_token` in `verify.sh`
 * applies: a service's word in one attribute of the signer's subject or issuer, or in the
 * signed TSTInfo, which holds the `tsa` field. This is the token's own statement
 * and no proof of who signed it. Bytes that do not parse are searched as they are,
 * so an export never encloses fewer roots than the script expects.
 */
export function listedServicesIn(tokenDer: Buffer): TsaService[] {
  let texts: string[]
  try {
    const { signedData, content } = openToken(tokenDer)
    const values = signerNames(signedData).flatMap((name) =>
      [...name].flatMap((rdn) => [...rdn].map(({ value }) => value))
    )
    texts = [
      bytesText(content),
      ...values.map((value) =>
        value.anyValue ? bytesText(value.anyValue) : wordText(value.toString())
      )
    ]
  } catch {
    texts = [bytesText(tokenDer)]
  }
  return KNOWN_TSA_SERVICES.filter(({ word }) => texts.some((text) => text.includes(word)))
}

/** The one listed service a token names. None when it names no listed service, or several. */
export function listedServiceOf(tokenDer: Buffer): TsaService | undefined {
  const named = listedServicesIn(tokenDer)
  return named.length === 1 ? named[0] : undefined
}

export function extractTimestampTokenCertificatesPem(tokenDer: Buffer): string {
  const contentInfo = AsnConvert.parse(tokenDer, ContentInfo)
  if (contentInfo.contentType !== id_signedData) {
    throw new Error(`Unexpected token contentType: ${contentInfo.contentType}`)
  }
  const signedData = AsnConvert.parse(contentInfo.content, SignedData)
  if (!signedData.certificates) return ''

  return signedData.certificates
    .map((choice) => choice.certificate)
    .filter((cert) => cert !== undefined)
    .map((cert) => derToPem('CERTIFICATE', Buffer.from(AsnConvert.serialize(cert))))
    .join('\n')
}
