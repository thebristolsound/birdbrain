# RFC 3161 timestamp fixtures (#120)

A **real** DigiCert RFC 3161 timestamp over a fixed content hash, used to prove
that Birdbrain's request format produces a token that validates under the
canonical court-verification path `openssl ts -verify` (acceptance criterion 7),
and to exercise `parseTimestampToken` against a genuine commercial-TSA token
(not just the synthetic tokens the unit tests build).

## Files

| File | What it is |
| --- | --- |
| `content-hash.txt` | The SHA-256 imprint that was timestamped (hex). |
| `request.tsq` | The DER `TimeStampReq` Birdbrain produced (`buildTimestampRequest`). |
| `digicert-response.tsr` | DigiCert's full `TimeStampResp` (the on-the-wire reply). |
| `digicert-token.der` | The extracted `TimeStampToken` (CMS SignedData) — what `parseTimestampToken` consumes. |
| `digicert-trusted-root-g4.pem` | The self-signed *DigiCert Trusted Root G4* trust anchor, so verification needs no network and no system trust store. |
| `embedded-chain.pem` | The certificate chain DigiCert embedded in the token (responder → intermediate → root), for reference. |

The token was obtained by POSTing `request.tsq` to `http://timestamp.digicert.com`
(`Content-Type: application/timestamp-query`). TSA policy `2.16.840.1.114412.7.1`.

## Canonical verification (offline, no system trust store)

```sh
openssl ts -verify \
  -in   digicert-response.tsr \
  -queryfile request.tsq \
  -CAfile digicert-trusted-root-g4.pem
# => Verification: OK
```

The standalone token form verifies identically:

```sh
openssl ts -verify -token_in \
  -in   digicert-token.der \
  -queryfile request.tsq \
  -CAfile digicert-trusted-root-g4.pem
# => Verification: OK
```

Both were confirmed `Verification: OK` on OpenSSL 3.5.4. Intermediates are taken
from the certificates embedded in the token; only the self-signed root anchor is
supplied. Always pass that root with `-CAfile`: without it, the first command prints
`Verification: FAILED` on OpenSSL 3.0.13, even where the system bundle holds the root.

## Note on TSA identity

DigiCert leaves TSTInfo's optional `tsa` field unspecified; the TSA identity is
carried by the embedded responder certificate
(`CN=DigiCert SHA256 RSA4096 Timestamp Responder 2025 1`). `parseTimestampToken`
falls back to that certificate's subject CN, which is what this fixture's parse
test asserts.

## A receipt stamp over a `merge` entry (#1515)

A second **real** DigiCert token, over the Entry Hash of a fixed `merge` entry rather than
over an Exhibit's Content Hash: the known answer for the receipt stamp the sync session's
`merge` gets (design decision 15). The bytes behind the first fixture's token were never kept, so no
`merge` entry can be made to hash to it; this one was requested over a hash the test
rebuilds from fixed, invented fields through `appendManifestEntry`, so the test pins the
writer's canonical `merge` body as well as the token.

| File | What it is |
| --- | --- |
| `merge-entry-hash.txt` | The Entry Hash of the fixed `merge` entry (hex), as the writer computes it. |
| `merge-request.tsq` | The DER `TimeStampReq` made with `openssl ts -query` over that hash. |
| `merge-digicert-response.tsr` | DigiCert's full `TimeStampResp`. |
| `merge-digicert-token.der` | The extracted `TimeStampToken`, what the worker retains in the entry. |

The chain is two entries under Case id `0196f7a2-aaaa-bbbb-cccc-000000001515`: a `capture` at
index 0, so that the `merge` links to an entry before it, and the `merge` at index 1 with one
head naming an invented installation. Its fields are in
`tests/main/services/timestampWorker.test.ts`, which recomputes the hash each run and compares
it with `merge-entry-hash.txt`. The Entry Hash covers the body without `signature`, so the
test key, which differs per run, changes nothing.

The commands run on 2026-10-17 (OpenSSL 3.6.4), from this directory:

```sh
openssl ts -query -digest "$(cat merge-entry-hash.txt)" -sha256 -cert -out merge-request.tsq
curl -H 'Content-Type: application/timestamp-query' --data-binary @merge-request.tsq \
  -o merge-digicert-response.tsr http://timestamp.digicert.com
openssl ts -reply -in merge-digicert-response.tsr -token_out -out merge-digicert-token.der
openssl ts -verify -in merge-digicert-response.tsr -queryfile merge-request.tsq \
  -CAfile digicert-trusted-root-g4.pem
# => Verification: OK
openssl ts -verify -token_in -in merge-digicert-token.der -digest "$(cat merge-entry-hash.txt)" \
  -CAfile digicert-trusted-root-g4.pem
# => Verification: OK
```

The request sent DigiCert the 32-byte digest and a nonce, and nothing else. `openssl ts -reply
-in merge-digicert-response.tsr -text` prints `Time stamp: Oct 17 03:57:17 2026 GMT`, serial
`0xA7F22F14C775EB493E11996CBC24EA63`, policy `2.16.840.1.114412.7.1`, and `TSA: unspecified`.
The responder certificate embedded in the token is
`CN=DigiCert SHA256 RSA4096 Timestamp Responder 2026 1`, issued under
`CN=DigiCert Trusted G4 TimeStamping RSA4096 SHA256 2025 CA1`, chaining to the same
DigiCert Trusted Root G4 as the first fixture, so no second anchor is committed. The
responder differs from the first fixture's (`... Responder 2025 1`): DigiCert rotated it
between the two requests, which is why the worker's known-answer test for the receipt stamp
pins the 2026 name.

## A FreeTSA token (#587)

One **real** answer of FreeTSA, over 64 random bytes that were kept. It shows that a sound
token of a second known service verifies to that service's own root, and it is the whole
sample: behavior it cannot show is tested with local authorities
(`tests/helpers/standInServices.ts`).

| File | What it is |
| --- | --- |
| `freetsa-data.bin` | The 64 random bytes that were stamped. |
| `freetsa-request.tsq` | The DER `TimeStampReq`: their SHA-256, a nonce, and the flag that asks for certificates. |
| `freetsa-response.tsr` | FreeTSA's full `TimeStampResp`. |
| `freetsa-token.der` | The extracted `TimeStampToken`. |
| `freetsa-root.pem` | `https://freetsa.org/files/cacert.pem`, fetched in the same minute: the self-signed root. |
| `freetsa-signer.pem` | `https://freetsa.org/files/tsa.crt`, fetched in the same minute: the certificate that signed. |

One request was sent, once, on 2026-12-30 at 17:43:09Z, to `https://freetsa.org/tsr`. From
this directory:

```sh
openssl ts -verify -data freetsa-data.bin -in freetsa-response.tsr -CAfile freetsa-root.pem
# => Verification: OK
openssl x509 -in freetsa-root.pem -noout -fingerprint -sha256
# => A6:37:9E:7C:EC:C0:5F:AA:3C:BF:07:60:13:D7:45:E3:27:BB:BA:A3:8C:0B:9A:F2:24:69:D4:70:1D:18:AA:BC
```

The first command was confirmed on OpenSSL 3.0.13. LibreSSL 3.3.6 refuses the same token with
`ess signing certificate error`, because the token names its signer only in the newer
`signingCertificateV2` attribute, which LibreSSL reads from 3.6 on. `check_token` in
`src/main/services/verifyProcedure.ts` reports that case as not fully checked.

The root is valid from 2016-03-13 to 2041-03-07, and the signer, a P-384 key named
`www.freetsa.org`, from 2026-02-15 to 2040-02-02. The same root certificate stands in the
source of version 0.4.2 of `wacz-signing`, a package on PyPI by another publisher
(`wacz_signing/material.py`, uploaded 2025-02-12).

## Tokens from other authorities (#1142)

Three further **real** responses, taken from the
Bellingcat [auto-archiver](https://github.com/bellingcat/auto-archiver) test corpus
(`tests/data/timestamping` at commit `5a56b80`, MIT licence, copyright Bellingcat).
They exist so the verify-core parser is proven against token layouts other than
DigiCert's, and so a strict-DER-clean authority is on hand for the second-authority
question in #587. `timestampTokenAuthorities.test.ts` pins their parse results.
Upstream file names are given below, since these were renamed on the way in.

| File | Upstream name | What it is |
| --- | --- | --- |
| `identrust-response.tsr` | `valid_timestamp.tsr` | IdenTrust `TimeStampResp` from `http://timestamp.identrust.com`. Responder `CN=TrustID Timestamp Authority`, issued by `CN=TrustID Timestamping CA 3`; the `IdenTrust Commercial Root CA 1` anchor is not embedded. |
| `identrust-response-2.tsr` | `rfc3161-client-issue-104.tsr` | A second IdenTrust response, over a different message, and with a different serial. Upstream keeps it as the reproduction for trailofbits/rfc3161-client#104. |
| `sinpe-response.tsr` | `self_signed.tsr` | A response from `TSA SINPE v3` (subject `O=BANCO CENTRAL DE COSTA RICA`), chained to a national-government root that no bundled trust store carries. Despite the upstream name it is not self-signed; its root is unbundled. |

All three imprint with `SHA-512`, not `SHA-256`. The stamped message for
`identrust-response.tsr` and `sinpe-response.tsr` is the 64-character ASCII text
`4b7b4e39f12b8c725e6e603e6d4422500316df94211070682ef10260ff5759ef`, so the
expected imprint is `sha512` of that string, which the test derives rather than
stores. Upstream kept no record of the message behind `identrust-response-2.tsr`, so
the test pins that one's imprint as a literal instead. No `.tsq` was kept upstream either, so the
`openssl ts -verify -queryfile` path in the preceding section does not apply;
`openssl ts -reply -in <file> -text` still prints each one, and `-token_out`
extracts the bare token.

Why these matter to #1142: DigiCert's responses carry BER-ordered `SET`s that
strict-DER parsers reject; IdenTrust's do not. Having both in the corpus lets a
test show which property the in-app parser actually enforces.

`timestampTokenDerStrictness.test.ts` pins that property per fixture: the
DigiCert token is not strict DER (two out-of-order members in the CMS
`certificates` set, and nothing else), and all three tokens above are. It also
pins that `AsnConvert` round-trips the DigiCert token byte for byte, which is why
the checker reads the encoding rather than re-encoding and comparing.

### What these fixtures do not cover

One thread of trailofbits/rfc3161-client#104 is a client that assumed the signer
certificate is the first one embedded in the response, which is wrong because
RFC 5652 leaves the `certificates` SET unordered. The fixture named after that
issue does not itself demonstrate the fault: in all three responses here the
responder certificate is encoded first, verified by reading the raw DER. The
out-of-order case is therefore constructed in the test, by re-encoding
`identrust-response.tsr` with its two certificates reversed.
