/**
 * JournalRefLink — the "source document" cell of a journal entry:
 * translated kind ("Faktur Penjualan", "Pembayaran Pemasok"…) plus the
 * document number, clickable when a detail route exists.
 *
 * Documents open straight from the resolved `linkType` / `linkId` —
 * payments carry the payment id as `refId`, but the backend now
 * pre-resolves them to the settled invoice / bill so the renderer never
 * has to guess or call `search:global`.
 */

import { useT } from '@renderer/i18n/LocaleProvider'
import { cn } from '@renderer/lib/utils'
import { useOptionalRoute } from '@renderer/router'
import { isVoidRef, refKind, refKindLabelKey, refRoute } from './journalRefs'

export interface JournalRefLinkProps {
  /** Raw ref_type as stored (e.g. 'sales_invoice_void'). */
  refType: string | null
  /** Raw ref_id as stored (e.g. the payment id for a payment_received entry). */
  refId: string | null
  /** Canonical link type when the backend pre-resolved it; null when unresolved. */
  linkType?: string | null | undefined
  /** Canonical link id when the backend pre-resolved it (an invoice id for a payment). */
  linkId?: string | null | undefined
  /** Resolved document number; null when unknown. */
  documentNumber?: string | null | undefined
  className?: string | undefined
}

export function JournalRefLink({
  refType,
  refId,
  linkType,
  linkId,
  documentNumber,
  className,
}: JournalRefLinkProps) {
  const t = useT()
  const route = useOptionalRoute()
  const kind = refKind(refType)
  const label = t(refKindLabelKey(kind))
  const voidTag = isVoidRef(refType) ? ` · ${t('accounting.ref.voidTag')}` : ''

  if (kind === 'manual') {
    return (
      <span className={cn('text-xs text-muted-foreground', className)}>
        {t('accounting.ref.manual')}
      </span>
    )
  }

  // Prefer the pre-resolved link (covers payments: refId=payment, linkId=invoice).
  const directKind = linkType ? refKind(linkType) : null
  const directRoute = directKind ? refRoute(directKind) : null
  const directId = linkType ? linkId : refId
  const clickable = route !== null && directRoute !== null && !!directId

  const body = (
    <>
      {documentNumber && (
        <span className="truncate font-mono text-xs font-medium">{documentNumber}</span>
      )}
      <span className="truncate text-[0.6875rem] text-muted-foreground">
        {label}
        {voidTag}
      </span>
    </>
  )

  if (!clickable || !directRoute || !directId) {
    return <span className={cn('flex min-w-0 flex-col', className)}>{body}</span>
  }
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation()
        route.navigate(directRoute, { id: directId })
      }}
      className={cn(
        'group flex min-w-0 flex-col items-start text-left text-primary hover:underline',
        className
      )}
      title={t('accounting.ref.open')}
      data-testid={`journal-ref-link-${directId}`}
    >
      {body}
    </button>
  )
}
