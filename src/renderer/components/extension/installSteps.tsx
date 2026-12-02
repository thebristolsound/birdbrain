import type { ReactNode } from 'react'

interface InstallStep {
  title: string
  /** One sentence, short enough for the tour's 296px tooltip (#404). */
  brief: ReactNode
}

export const INSTALL_STEPS: InstallStep[] = [
  {
    title: 'Enable Developer mode',
    brief: (
      <>
        Open <span className="font-mono text-text-secondary">chrome://extensions</span> and switch
        on Developer mode (top right).
      </>
    )
  },
  {
    title: 'Click Load unpacked',
    brief: (
      <>
        Click <span className="font-semibold text-text-primary">Load unpacked</span> in the toolbar
        that appears.
      </>
    )
  },
  {
    title: 'Select the extension folder',
    brief: (
      <>
        Use Open extension folder on the dashboard to reveal the Birdbrain extension in your file
        manager. Pick that folder containing{' '}
        <span className="font-mono text-text-secondary">manifest.json</span>.
      </>
    )
  }
]
