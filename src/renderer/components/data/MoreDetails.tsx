import type { ReactNode } from 'react'

/** Facts a reader rarely needs, behind a heading that opens them. Closed at first. */
export function MoreDetails({
  label = 'More details',
  children,
  testId
}: {
  label?: string
  children: ReactNode
  testId?: string
}) {
  return (
    <details className="text-xs" data-testid={testId}>
      <summary className="w-max cursor-pointer rounded py-1 font-medium text-text-secondary hover:text-text-primary">
        {label}
      </summary>
      <div className="pt-2">{children}</div>
    </details>
  )
}

/** Labels and values in two columns, as every details section prints them. */
export function FactList({ children, testId }: { children: ReactNode; testId?: string }) {
  return (
    <dl className="grid grid-cols-[max-content_1fr] gap-x-6 gap-y-2 text-xs" data-testid={testId}>
      {children}
    </dl>
  )
}

export function Fact({
  label,
  mono = false,
  children
}: {
  label: string
  mono?: boolean
  children: ReactNode
}) {
  return (
    <div className="contents">
      <dt className="text-text-faint">{label}</dt>
      <dd className={`wrap-anywhere text-text-secondary ${mono ? 'font-mono' : ''}`}>{children}</dd>
    </div>
  )
}
