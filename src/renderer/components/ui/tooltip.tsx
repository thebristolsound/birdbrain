import { useRef, useState, type ReactElement, type ReactNode } from 'react'
import { Tooltip as TooltipPrimitive } from 'radix-ui'

/**
 * A remark on the one element inside it, shown on keyboard focus and on hover, wrapping
 * `radix-ui`'s Tooltip as popover.tsx wraps its Popover. The Escape that closes it reaches React
 * handlers already defaultPrevented; a capture listener on `window` still sees it first. The
 * provider is in here so a window's root needs none.
 */
function Tooltip({ content, children }: { content: ReactNode; children: ReactElement }) {
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)

  function handleOpenChange(next: boolean) {
    // Radix closes a tooltip when anything around its trigger scrolls, and focusing a trigger that
    // is out of view scrolls it into view, so the tooltip would close as soon as it opened.
    const scrolled = window.event?.type === 'scroll'
    if (!next && scrolled && triggerRef.current?.matches(':focus-visible')) return
    setOpen(next)
  }

  return (
    <TooltipPrimitive.Provider delayDuration={350}>
      <TooltipPrimitive.Root open={open} onOpenChange={handleOpenChange}>
        <TooltipPrimitive.Trigger
          ref={triggerRef}
          asChild
          // A popover opened with the mouse can land its focus here, which asks for no remark.
          onFocus={(e) => {
            if (!e.currentTarget.matches(':focus-visible')) e.preventDefault()
          }}
        >
          {children}
        </TooltipPrimitive.Trigger>
        <TooltipPrimitive.Portal>
          <TooltipPrimitive.Content
            // The capture list clears its multi-selection on Escape and stands down for an overlay
            // that carries this attribute (#686).
            data-selection-escape-guard=""
            // A portal's clicks still bubble through React to what holds the trigger, such as a
            // row that is a button.
            onClick={(e) => e.stopPropagation()}
            sideOffset={6}
            collisionPadding={8}
            className="z-[60] max-w-[min(20rem,var(--radix-tooltip-content-available-width))] break-words rounded-md border border-border-strong bg-elevated px-2 py-1 text-[11px] leading-[1.5] text-text-primary shadow-[var(--shadow-menu)]"
          >
            {content}
          </TooltipPrimitive.Content>
        </TooltipPrimitive.Portal>
      </TooltipPrimitive.Root>
    </TooltipPrimitive.Provider>
  )
}

export { Tooltip }
