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
        Use <span className="font-semibold text-text-primary">Open extension folder</span> on the
        dashboard, then pick the folder holding{' '}
        <span className="font-mono text-text-secondary">manifest.json</span>.
      </>
    )
  },
  {
    title: 'Pair the browser',
    brief: (
      <>
        In Birdbrain, open{' '}
        <span className="font-semibold text-text-primary">Settings, Browser extension</span> and
        show a code, then enter it in the extension&apos;s options.
      </>
    )
  }
]
