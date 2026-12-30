import { X509Certificate } from 'crypto'
import type * as TsaServices from '@shared/verify/tsaServices'
import { createLocalTsa, type LocalTsa } from './localTsa'
import { HAS_OPENSSL } from './openssl'

// Local authorities that stand in for the listed timestamp services (#587). Each
// signs under its service's name, and `withStandInRoots` puts its root and that
// root's fingerprint in the list, in place of the genuine pair. The lookup, the
// export, `verify.sh`, `VERIFY.md` and the package verifier then run as shipped.
//
// The documents are built when their modules load, so a test mocks the list:
//
//   vi.mock('@shared/verify/tsaServices', async (importOriginal) => {
//     const { withStandInRoots } = await import('../../helpers/standInServices')
//     return withStandInRoots(await importOriginal())
//   })
//
// This file imports types alone from that module, or the mock would load itself.
// The setup files load `timestampToken.ts` before a mock can apply, so that module
// keeps the genuine list. It reads the words alone, and those are the same.

export interface StandInServices {
  digicert: LocalTsa
  freetsa: LocalTsa
}

let created: StandInServices | undefined

/** The stand-ins of this test file, made on first use. */
export function standInServices(): StandInServices {
  created ??= {
    digicert: createLocalTsa({
      subject: '/C=US/O=DigiCert, Inc./CN=Stand-in Timestamp Responder',
      issuer: '/C=US/O=DigiCert, Inc./CN=Stand-in Root'
    }),
    freetsa: createLocalTsa({
      subject: '/O=Free TSA/CN=www.freetsa.org',
      issuer: '/O=Free TSA/CN=Stand-in Root'
    })
  }
  return created
}

export function disposeStandIns(): void {
  created?.digicert.dispose()
  created?.freetsa.dispose()
  created = undefined
}

/** The module with the stand-ins' roots and pins, or as it is without openssl. */
export function withStandInRoots(actual: typeof TsaServices): typeof TsaServices {
  if (!HAS_OPENSSL) return actual
  const { digicert, freetsa } = standInServices()
  const roots: Record<string, string> = { DigiCert: digicert.rootPem, FreeTSA: freetsa.rootPem }
  return {
    ...actual,
    KNOWN_TSA_SERVICES: actual.KNOWN_TSA_SERVICES.map((service) => {
      const rootPem = roots[service.name]
      return { ...service, rootPem, rootSha256: new X509Certificate(rootPem).fingerprint256 }
    })
  }
}
