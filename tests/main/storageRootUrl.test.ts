import { pathToFileURL } from 'url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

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
    expect(storageRootUrl('win32')).toBe('file://nas/share/birdbrain')
  })

  it.each([MHTML_PARTITION, LEGACY_HTML_PARTITION])(
    'lets the artefact on the share attach on %s, and nothing outside the root',
    (partition) => {
      getStorageRoot.mockReturnValue(SHARE_ROOT)
      const root = storageRootUrl('win32')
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

  // A backslash is a separator only by Windows rules, so this root reads differently on each
  // side of the platform choice on any host; a plain POSIX root reads the same on both.
  const SPLIT_ROOT = '/home/op/a\\b'

  it.each([
    ['win32', 'file:///home/op/a/b'],
    ['linux', 'file:///home/op/a%5Cb'],
    ['darwin', 'file:///home/op/a%5Cb']
  ] as const)('reads the root by %s rules when given that platform', (platform, url) => {
    getStorageRoot.mockReturnValue(SPLIT_ROOT)
    expect(storageRootUrl(platform)).toBe(url)
  })

  it('reads a network-share root by POSIX rules off Windows', () => {
    getStorageRoot.mockReturnValue(SHARE_ROOT)
    expect(storageRootUrl('linux')).toBe(pathToFileURL(SHARE_ROOT, { windows: false }).href)
    expect(storageRootUrl('linux')).not.toBe('file://nas/share/birdbrain')
  })

  describe("with no platform given, the host's", () => {
    const hostPlatform = Object.getOwnPropertyDescriptor(process, 'platform')

    afterEach(() => {
      if (hostPlatform) Object.defineProperty(process, 'platform', hostPlatform)
    })

    it.each([
      ['win32', SHARE_ROOT, 'file://nas/share/birdbrain'],
      ['win32', SPLIT_ROOT, 'file:///home/op/a/b'],
      ['linux', SPLIT_ROOT, 'file:///home/op/a%5Cb']
    ] as const)('on %s reads %s as %s', (platform, root, url) => {
      Object.defineProperty(process, 'platform', { value: platform, configurable: true })
      getStorageRoot.mockReturnValue(root)
      expect(storageRootUrl()).toBe(url)
    })
  })

  it('is null when storage is not initialised, so the artefact on the share is refused', () => {
    getStorageRoot.mockImplementation(() => {
      throw new Error('Storage not initialized')
    })
    expect(storageRootUrl('win32')).toBeNull()
    expect(
      decideWebviewAttach({
        partition: MHTML_PARTITION,
        src: SHARE_ARTEFACT,
        storageRootUrl: storageRootUrl('win32')
      })
    ).toEqual({ allowed: false, reason: 'src-not-allowed' })
  })
})
