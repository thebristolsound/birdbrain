import { expect, it } from 'vitest'
import { definePDFJSModule } from 'unpdf'
import { readPdf } from '../index'
import { makePdf, textPage } from '../../../../tests/helpers/makePdf'

// In a file of its own, since the library stays unusable here.
it('rejects when the library does not load, and does not call the file damaged', async () => {
  definePDFJSModule(() => Promise.reject(new Error('no library')))
  const pdf = makePdf({ pages: [textPage('x')] })
  await expect(readPdf(new Uint8Array(pdf))).rejects.toThrow('no library')
})
