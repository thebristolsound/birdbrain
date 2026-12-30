import { useState, useEffect } from 'react'
import { useQuery } from '@tanstack/react-query'
import { settingsQueryOptions, useSettingsMutations } from '@renderer/lib/api/settings'
import type { BirdbrainSettings } from '@shared/types'
import { CapturePreferences } from '@renderer/components/settings/CapturePreferences'
import { StorageConfig } from '@renderer/components/settings/StorageConfig'
import { AppearanceConfig } from '@renderer/components/settings/AppearanceConfig'
import { OperatorConfig } from '@renderer/components/settings/OperatorConfig'
import { NetworkConfig } from '@renderer/components/settings/NetworkConfig'
import { PersonasSection } from '@renderer/components/settings/PersonasSection'
import { BrowserExtensionSection } from '@renderer/components/settings/BrowserExtensionSection'
import { UpdatesConfig } from '@renderer/components/settings/UpdatesConfig'
import { About } from '@renderer/components/settings/About'
import { DiagnosticsPanel } from '@renderer/components/settings/DiagnosticsPanel'
import {
  Camera,
  HardDrive,
  Palette,
  Info,
  UserCircle,
  Network,
  Puzzle,
  Users,
  Database,
  RefreshCw,
  Activity
} from 'lucide-react'
import { DatabaseAdmin } from '@renderer/components/settings/DatabaseAdmin'
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@renderer/components/ui'

type SettingsTab =
  | 'capture'
  | 'storage'
  | 'appearance'
  | 'operator'
  | 'network'
  | 'personas'
  | 'extension'
  | 'database'
  | 'updates'
  | 'diagnostics'
  | 'about'

const settingsTabs: { id: SettingsTab; label: string; icon: typeof Camera }[] = [
  { id: 'capture', label: 'Capture', icon: Camera },
  { id: 'storage', label: 'Storage', icon: HardDrive },
  { id: 'appearance', label: 'Appearance', icon: Palette },
  { id: 'operator', label: 'Operator', icon: UserCircle },
  { id: 'network', label: 'Network', icon: Network },
  { id: 'personas', label: 'Personas', icon: Users },
  { id: 'extension', label: 'Browser extension', icon: Puzzle },
  { id: 'database', label: 'Database', icon: Database },
  { id: 'updates', label: 'Updates', icon: RefreshCw },
  { id: 'diagnostics', label: 'Diagnostics', icon: Activity },
  { id: 'about', label: 'About', icon: Info }
]

// Where a link into Settings lands, and the tab each section sits on.
export type SettingsSection = 'capture' | 'egress' | 'operator'

const SECTION_TABS: Record<SettingsSection, SettingsTab> = {
  capture: 'capture',
  egress: 'network',
  operator: 'operator'
}

// What each section focuses once its tab is open; focusing also scrolls it into view.
const SECTION_TARGETS: Record<SettingsSection, string> = {
  capture: '[aria-labelledby="launched-browsers-heading"] button',
  egress: '[role="radiogroup"][aria-label="Egress"] input:checked',
  operator: '#operator-name'
}

interface SettingsViewProps {
  section?: SettingsSection
  // Called once the section is open, so the route can drop it from the URL and a later
  // request for the same section is a change the view sees.
  onSectionShown?: () => void
}

export function SettingsView({ section, onSectionShown }: SettingsViewProps = {}) {
  const { data: settings } = useQuery(settingsQueryOptions)
  const { update } = useSettingsMutations()
  const [activeTab, setActiveTab] = useState<SettingsTab>(
    section ? SECTION_TABS[section] : 'capture'
  )
  // A section asked for while the view is already open, as from the VPN warning over
  // Settings, moves the tab during render rather than in an effect a frame later.
  const [askedSection, setAskedSection] = useState(section)
  if (section !== askedSection) {
    setAskedSection(section)
    if (section) setActiveTab(SECTION_TABS[section])
  }

  useEffect(() => {
    update.mutate({ lastActiveSection: 'settings' })
  }, [])

  // Opened on a section: its field sits in a tab that can render a frame after
  // the tab, so it is looked for again each frame, for up to 30 frames.
  useEffect(() => {
    if (!section || !settings) return
    let frame = 0
    let tries = 0
    const focusSection = () => {
      const field = document.querySelector<HTMLElement>(SECTION_TARGETS[section])
      if (!field && tries++ < 30) {
        frame = requestAnimationFrame(focusSection)
        return
      }
      field?.focus()
      onSectionShown?.()
    }
    frame = requestAnimationFrame(focusSection)
    return () => cancelAnimationFrame(frame)
  }, [section, settings])

  const handleUpdate = async (partial: Partial<BirdbrainSettings>) => {
    await update.mutateAsync(partial)
  }

  if (!settings) return <div className="text-text-muted">Loading settings...</div>

  return (
    <Tabs
      value={activeTab}
      onValueChange={(v) => setActiveTab(v as SettingsTab)}
      orientation="vertical"
      className="flex h-full"
    >
      <nav className="w-48 shrink-0 border-r border-border p-3">
        <TabsList className="flex h-auto w-full flex-col gap-1 bg-transparent p-0">
          {settingsTabs.map(({ id, label, icon: Icon }) => (
            <TabsTrigger
              key={id}
              value={id}
              className="w-full justify-start gap-2 px-3 py-2 data-[state=active]:bg-accent-subtle data-[state=active]:text-accent data-[state=active]:font-semibold"
            >
              <Icon size={16} />
              {label}
            </TabsTrigger>
          ))}
        </TabsList>
      </nav>

      <div className="flex-1 overflow-auto p-[var(--d-pad)]">
        <TabsContent value="capture" className="mt-0">
          <CapturePreferences settings={settings} onUpdate={handleUpdate} />
        </TabsContent>
        <TabsContent value="storage" className="mt-0">
          <StorageConfig settings={settings} onUpdate={handleUpdate} />
        </TabsContent>
        <TabsContent value="appearance" className="mt-0">
          <AppearanceConfig />
        </TabsContent>
        <TabsContent value="operator" className="mt-0">
          <OperatorConfig />
        </TabsContent>
        <TabsContent value="network" className="mt-0">
          <NetworkConfig />
        </TabsContent>
        <TabsContent value="personas" className="mt-0">
          <PersonasSection />
        </TabsContent>
        <TabsContent value="extension" className="mt-0">
          <BrowserExtensionSection />
        </TabsContent>
        <TabsContent value="database" className="mt-0">
          <DatabaseAdmin />
        </TabsContent>
        <TabsContent value="updates" className="mt-0">
          <UpdatesConfig settings={settings} onUpdate={handleUpdate} />
        </TabsContent>
        <TabsContent value="diagnostics" className="mt-0">
          <DiagnosticsPanel />
        </TabsContent>
        <TabsContent value="about" className="mt-0">
          <About />
        </TabsContent>
      </div>
    </Tabs>
  )
}
