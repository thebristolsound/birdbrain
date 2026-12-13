import { pathToFileURL } from 'url'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { getStorageRoot } = vi.hoisted(() => ({ getStorageRoot: vi.fn<() => string>() }))
vi.mock('@main/services/storage', () => ({ getStorageRoot }))

import { storageRootUrl } from '@main/storageRootUrl'
import { decideWebviewAttach, LEGACY_HTML_PARTITION, MHTML_PARTITION } from '@main/webviewPolicy'

const SHARE_ROOT = '\\\\nas\\share\\birdbrain'
const SHARE_ARTEFACT = 'file://nas/share/birdbrain/case-1/cap-1.html'

// #896 and #953: the attach handler in index.ts admits an evidence viewer's artefact on a
// network share only under the URL this returns, so a wrong answer here opens every such
// capture blank.
describe('storageRootUrl', () => {
  beforeEach(() => {
    getStorageRoot.mockReset()
  })

  it("reads a network-share storage root as the share's file URL", () => {
    getStorageRoot.mockReturnValue(SHARE_ROOT)
    expect(storageRootUrl(true)).toBe('file://nas/share/birdbrain')
  })

  it.each([MHTML_PARTITION, LEGACY_HTML_PARTITION])(
    'lets the artefact on the share attach on %s, and nothing outside the root',
    (partition) => {
      getStorageRoot.mockReturnValue(SHARE_ROOT)
      const root = storageRootUrl(true)
      expect(decideWebviewAttach({ partition, src: SHARE_ARTEFACT, storageRootUrl: root })).toEqual(
        expect.objectContaining({ allowed: true })
      )
      expect(
        decideWebviewAttach({
          partition,
          src: 'file://nas/share/other/cap-1.html',
          storageRootUrl: root
        }).allowed
      ).toBe(false)
    }
  )

  it("reads the root by the host's convention when not told otherwise", () => {
    getStorageRoot.mockReturnValue('/home/op/birdbrain')
    expect(storageRootUrl()).toBe(pathToFileURL('/home/op/birdbrain').href)
  })

  it('is null when storage is not initialised, so the artefact on the share is refused', () => {
    getStorageRoot.mockImplementation(() => {
      throw new Error('Storage not initialized')
    })
    expect(storageRootUrl(true)).toBeNull()
    expect(
      decideWebviewAttach({
        partition: MHTML_PARTITION,
        src: SHARE_ARTEFACT,
        storageRootUrl: storageRootUrl(true)
      })
    ).toEqual({ allowed: false, reason: 'src-not-allowed' })
  })
})
