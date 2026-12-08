import type { ExtensionConnectionEvent } from '@shared/ipc'

/** What a connected extension reported, beside the app's own version (#631). */
export type ExtensionVersions = Pick<ExtensionConnectionEvent, 'version' | 'appVersion'>

/**
 * Whether Chrome runs another copy of the extension than the one this app bundles. A version
 * that differs in either direction counts, and so does none: an extension built before its
 * status check carried a version reports none. Null, while no extension is connected, is no
 * warning.
 */
export function versionsDiffer(versions: ExtensionVersions | null): boolean {
  return versions !== null && versions.version !== versions.appVersion
}
