// DER surgery on an RFC 3161 token, for the altered tokens no signing tool writes (#587).
// Every length around an edit is written anew, so an altered token still parses.

/** One DER value with this tag. */
export function der(tag: number, ...content: Buffer[]): Buffer {
  const body = Buffer.concat(content)
  const size: number[] = []
  for (let rest = body.length; rest > 0; rest = Math.floor(rest / 256)) size.unshift(rest % 256)
  const length = body.length < 128 ? [body.length] : [0x80 | size.length, ...size]
  return Buffer.concat([Buffer.from([tag, ...length]), body])
}

/** The DER values that `value` holds, each with its tag and length. */
export function parts(value: Buffer): Buffer[] {
  const measure = (at: number): { start: number; end: number } => {
    const first = value[at + 1]
    const extra = first < 0x80 ? 0 : first & 0x7f
    const length = extra === 0 ? first : value.readUIntBE(at + 2, extra)
    return { start: at + 2 + extra, end: at + 2 + extra + length }
  }
  const { start, end } = measure(0)
  const found: Buffer[] = []
  for (let at = start; at < end; at = measure(at).end) {
    found.push(value.subarray(at, measure(at).end))
  }
  return found
}

export const SEQUENCE = 0x30
export const SET = 0x31
export const OCTET_STRING = 0x04
export const UTF8_STRING = 0x0c

/** The fields of a token's SignedData, by what a test changes in them. */
export interface TokenFields {
  version: Buffer
  digestAlgorithms: Buffer
  content: Buffer
  certificates?: Buffer
  signers: Buffer
  /** What stands after the signers, where a sound token holds nothing. */
  after?: Buffer
}

/** The token with some of its fields replaced. An undefined field is left out. */
export function alterToken(
  token: Buffer,
  change: (fields: TokenFields) => Partial<TokenFields>
): Buffer {
  const [type, wrapped] = parts(token)
  const [signedData] = parts(wrapped)
  const all = parts(signedData)
  const [version, digestAlgorithms, content] = all
  const fields: TokenFields = {
    version,
    digestAlgorithms,
    content,
    certificates: all.find(([tag]) => tag === 0xa0),
    signers: all[all.length - 1]
  }
  const next = { ...fields, ...change(fields) }
  const kept = [
    next.version,
    next.digestAlgorithms,
    next.content,
    next.certificates,
    next.signers,
    next.after
  ].filter((field): field is Buffer => field !== undefined)
  return der(SEQUENCE, type, der(0xa0, der(SEQUENCE, ...kept)))
}

/** The token with every occurrence of some bytes replaced by as many others. */
export function swapBytes(token: Buffer, from: string, to: string): Buffer {
  if (from.length !== to.length) throw new Error('the two texts differ in length')
  const text = token.toString('latin1')
  if (!text.includes(from)) throw new Error(`the token does not hold ${from}`)
  return Buffer.from(text.replaceAll(from, to), 'latin1')
}
