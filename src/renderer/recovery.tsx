import React from 'react'
import ReactDOM from 'react-dom/client'
import { followSystemTheme } from '@renderer/lib/systemTheme'
import { syncWindowControlsInset } from '@renderer/lib/windowControls'
import { DatabaseRecovery } from '@renderer/components/recovery/DatabaseRecovery'
import '@renderer/styles/globals.css'

// The startup recovery window's page (recovery.html). It loads while no database is open,
// so it mounts the one component and none of the app's queries, router or error log.
syncWindowControlsInset()
followSystemTheme()

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <DatabaseRecovery />
  </React.StrictMode>
)
