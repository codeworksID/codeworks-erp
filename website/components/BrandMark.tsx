/**
 * The CodeWorks ERP mark: four ruled ledger lines forming a C, on the blue
 * app tile. Same geometry and colors as the desktop app's BrandMark and
 * resources/brand/codeworks-erp-icon.svg, so keep them in sync.
 *
 * Decorative: the product name always sits next to it.
 */
export function BrandMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 48 48" className={className} aria-hidden="true" focusable="false">
      <rect width="48" height="48" rx="11" fill="#0061E2" />
      <g fill="#FFFFFF">
        <rect x="14" y="7" width="25" height="6" rx="3" />
        <rect x="9" y="16" width="13" height="6" rx="3" />
        <rect x="9" y="25" width="13" height="6" rx="3" />
        <rect x="14" y="34" width="25" height="6" rx="3" />
      </g>
    </svg>
  )
}
