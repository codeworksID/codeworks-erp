import type { CSSProperties } from 'react'

/**
 * The CodeWorks ERP mark: four ruled ledger lines forming a C, on the blue
 * app tile. Geometry and colors match resources/brand/codeworks-erp-icon.svg
 * and the packaged app icon, so keep them in sync. The colors are fixed
 * rather than themed so the in-app mark always matches the taskbar icon.
 *
 * Decorative by default: the app name sits next to it wherever it is used.
 */
const BARS = [
  { x: 14, y: 7, width: 25 },
  { x: 9, y: 16, width: 13 },
  { x: 9, y: 25, width: 13 },
  { x: 14, y: 34, width: 25 },
]

export function BrandMark({
  className,
  booting = false,
}: {
  className?: string
  /** The lines fill in one after the other while the app opens. */
  booting?: boolean
}) {
  return (
    <svg
      viewBox="0 0 48 48"
      className={className}
      aria-hidden="true"
      focusable="false"
      data-testid="brand-mark"
    >
      <rect width="48" height="48" rx="11" fill="#0061E2" />
      <g fill="#FFFFFF">
        {BARS.map((bar, i) => (
          <rect
            key={bar.y}
            {...bar}
            height="6"
            rx="3"
            className={booting ? 'boot-bar' : undefined}
            style={booting ? ({ '--i': i } as CSSProperties) : undefined}
          />
        ))}
      </g>
    </svg>
  )
}
