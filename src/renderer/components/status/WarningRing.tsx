/** The hollow ring of a Batch that ended with failures (#2124, frame 4). Its text stands beside it. */
export function WarningRing() {
  return (
    <span
      aria-hidden="true"
      className="inline-block h-2 w-2 shrink-0 rounded-full border-[1.5px] border-warning-fg"
    />
  )
}
