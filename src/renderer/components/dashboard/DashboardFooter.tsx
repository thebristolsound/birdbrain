import { Code } from 'lucide-react'
import logoImg from '@renderer/assets/logo.png'
import { buttonVariants } from '@renderer/components/ui'
import { cn } from '@renderer/lib/utils'

const linkClass = cn(
  buttonVariants({ variant: 'link', size: 'xs' }),
  'gap-1 text-[11px] text-text-faint hover:text-accent no-underline'
)

export function DashboardFooter() {
  return (
    <footer className="border-t border-border px-8 py-6">
      <div className="max-w-5xl mx-auto flex items-center justify-between">
        <img src={logoImg} alt="Birdbrain" className="h-5 w-5" />

        {/* Right: links */}
        <div className="flex items-center gap-6">
          <a
            href="https://docs.birdbrain.cc"
            target="_blank"
            rel="noopener noreferrer"
            className={linkClass}
          >
            Documentation
          </a>
          <a
            href="https://github.com/thebristolsound/birdbrain/releases"
            target="_blank"
            rel="noopener noreferrer"
            className={linkClass}
          >
            Changelog
          </a>
          <a
            href="https://github.com/thebristolsound/birdbrain"
            target="_blank"
            rel="noopener noreferrer"
            className={linkClass}
          >
            <Code className="h-3.5 w-3.5" />
            GitHub
          </a>
        </div>
      </div>
    </footer>
  )
}
