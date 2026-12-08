export const LF = 0x0a
export const CR = 0x0d

// `fatal` refuses bytes that are not UTF-8, and `ignoreBOM` keeps a leading byte order
// mark in the text, so a file that starts with one does not match any format.
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export function decodeUtf8(bytes: Uint8Array): string | null {
  try {
    return decoder.decode(bytes)
  } catch {
    return null
  }
}

export const isBlank = (value: string): boolean => value.trim() === ''
