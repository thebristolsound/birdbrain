interface Props {
  size?: number
  strokeWidth?: number
  // The Redaction's tag draws it as an image, which has no text color to inherit.
  color?: string
}

/** The Redaction tool's icon, drawn for the annotation design on lucide's 24 x 24 grid. */
export function RedactionIcon({ size = 16, strokeWidth = 2, color = 'currentColor' }: Props) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke={color}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <rect x="3" y="6" width="18" height="12" rx="1.5" />
      <path d="M7 18 13 6M12 18 18 6" />
    </svg>
  )
}
