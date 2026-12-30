import { beforeEach, describe, expect, it, vi } from 'vitest'
import { readPdfFiles } from '../index'

// The reader looks at the library's own objects to see whether a part of a list is missing. What
// it finds in a real PDF is in readPdfFiles.test.ts. These are libraries that do something else.
const kept = vi.hoisted(() => ({ lists: [] as [on: object, list: string][] }))

vi.mock('unpdf', () => ({
  getResolvedPDFJS: async () => ({}),
  getDocumentProxy: async () => ({
    numPages: 2,
    getAttachments: async () => {
      for (const [on, list] of kept.lists) Object.defineProperty(on, list, { value: [] })
      return null
    },
    getPage: async () => ({ getAnnotations: async () => [] }),
    loadingTask: { destroy: async () => undefined }
  })
}))

const dictionary = { get: () => undefined, getRaw: () => undefined }
const xref = { root: dictionary, fetchIfRef: (value: unknown) => value }
const catalog = (): [object, string] => [{ xref }, 'attachments']
const page = (): [object, string] => [{ xref, pageDict: dictionary }, 'annotations']

describe('a library that keeps its lists another way (#1191)', () => {
  beforeEach(() => {
    kept.lists = []
  })

  it.each<[string, () => [object, string][], boolean]>([
    ['keeps the list of the file and one for each page', () => [catalog(), page(), page()], false],
    ['keeps none', () => [], true],
    ['keeps no list of the file', () => [page(), page()], true],
    ['keeps no list for one page', () => [catalog(), page()], true],
    ['keeps one on an object of another kind', () => [[{}, 'attachments'], page(), page()], true]
  ])('says whether a file may be missing when it %s', async (_name, lists, damaged) => {
    kept.lists = lists()
    expect(await readPdfFiles(new Uint8Array())).toMatchObject({ status: 'read', damaged })
  })
})
