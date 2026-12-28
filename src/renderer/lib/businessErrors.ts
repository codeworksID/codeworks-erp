/**
 * Map main-side business error codes (sales / purchasing / accounting
 * envelopes) to clear, translated toast copy. Unknown codes fall back to
 * the server message.
 */
import { plainError } from '@renderer/lib/plainError'

type T = (key: string, vars?: Record<string, string | number>) => string

export function businessErrorMessage(
  t: T,
  res: { code?: string | undefined; message?: string | undefined }
): string {
  const code = res.code ?? ''
  if (code.endsWith('_FX_RATE_MISSING')) {
    return t('errors.fxRateMissing', { where: t('errors.fxSettingsPath') })
  }
  if (code.endsWith('_INVOICE_HAS_PAYMENTS')) return t('errors.invoiceHasPayments')
  if (code.endsWith('_BILL_HAS_PAYMENTS')) return t('errors.billHasPayments')
  if (code.endsWith('_PERIOD_CLOSED')) return t('errors.periodClosed')
  if (code.endsWith('_INVALID_STATUS_TRANSITION')) return t('sales.invalidTransition')
  if (code === 'INVENTORY_NOT_DRAFT') return t('inventory.err.notDraft')
  if (code.endsWith('_NOT_DRAFT')) return t('errors.notDraft')
  if (code.endsWith('_RETURN_QTY_EXCEEDED')) return t('errors.returnQtyExceeded')
  if (code.endsWith('_HAS_CREDIT_NOTES')) return t('errors.hasCreditNotes')
  if (code.endsWith('_HAS_DEBIT_NOTES')) return t('errors.hasDebitNotes')
  if (code === 'PURCHASING_INSUFFICIENT_STOCK') return t('errors.purchasingInsufficientStock')
  if (code === 'SALES_INSUFFICIENT_STOCK') return t('errors.salesInsufficientStock')
  if (code.endsWith('_OVERPAYMENT')) return t('errors.overpayment')
  return plainError(res.message ?? code)
}
