// Tells whether every part of a PDF's lists of files is where the file says (#1191). The library
// leaves out a part that is not, and reports nothing: a part of the list of attachments and every
// file under it, or a comment on a page.
//
// It hands out only what it made of a list, so this looks at the list with the library's own
// objects. It keeps each list it has read with `Object.defineProperty`, on the object it read it
// for, and that is where this takes them. A version of the library that keeps them another way
// shows none here, which counts as a missing part.

/** What is used of the library's dictionary: `get` follows a reference and `getRaw` does not. */
interface Dictionary {
  get: (key: string) => unknown
  getRaw: (key: string) => unknown
}

interface References {
  /** The catalog. */
  root: Dictionary
  /** The object a reference leads to, null for none, and anything else as it is. */
  fetchIfRef: (value: unknown) => unknown
}

interface Catalog {
  xref: References
}

interface Page {
  xref: References
  pageDict: Dictionary
  annotations: unknown[]
}

const isDictionary = (value: unknown): value is Dictionary =>
  typeof (value as Dictionary | null | undefined)?.getRaw === 'function'

/** Whether the file states an entry, also where it leads to nothing. */
const states = (dictionary: Dictionary, key: string): boolean =>
  (dictionary.getRaw(key) ?? null) !== null

function attachmentsWhole({ xref }: Catalog): boolean {
  if (!states(xref.root, 'Names')) return true
  const lists = xref.root.get('Names')
  if (!isDictionary(lists)) return false
  if (!states(lists, 'EmbeddedFiles')) return true
  // The library refuses a list that leads back to itself, so this comes to an end.
  const parts = [lists.getRaw('EmbeddedFiles')]
  for (const reference of parts) {
    const part = xref.fetchIfRef(reference)
    if (!isDictionary(part)) return false
    const names = part.get('Names')
    if (part.getRaw('Kids') !== undefined) {
      const kids = part.get('Kids')
      // Of a part with both, the library reads no names, and nor does it where `Kids` is null.
      if (!Array.isArray(kids) || states(part, 'Names')) return false
      for (const kid of kids) parts.push(kid)
    } else if (!Array.isArray(names) || names.length % 2 !== 0) return false
  }
  return true
}

function commentsWhole({ xref, pageDict, annotations }: Page): boolean {
  if (states(pageDict, 'Annots') && !Array.isArray(pageDict.get('Annots'))) return false
  return annotations.every((comment) => isDictionary(xref.fetchIfRef(comment)))
}

export interface ListWatch {
  /**
   * Whether every part is there of the list of attachments and of the comments of this many pages.
   * Ask it only once the library has read them all without an error.
   */
  whole: (pages: number) => boolean
  /** Gives `Object.defineProperty` back. */
  stop: () => void
}

/** Starts to take the lists the library reads. Call it in turn only, and stop it. */
export function watchLists(): ListWatch {
  const { defineProperty } = Object
  const catalogs: Catalog[] = []
  const pages: Page[] = []
  Object.defineProperty = (target, key, descriptor) => {
    if (key === 'attachments') catalogs.push(target as unknown as Catalog)
    if (key === 'annotations') pages.push(target as unknown as Page)
    return defineProperty(target, key, descriptor)
  }
  return {
    whole: (count) => {
      try {
        return (
          catalogs.length > 0 &&
          pages.length >= count &&
          catalogs.every(attachmentsWhole) &&
          pages.every(commentsWhole)
        )
      } catch {
        return false
      }
    },
    stop: () => {
      Object.defineProperty = defineProperty
    }
  }
}
