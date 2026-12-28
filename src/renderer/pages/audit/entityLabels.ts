/**
 * entityLabels — readable names for audit / trash entity codes and the
 * detail route that opens a record, plus snapshot helpers that pull a
 * human identifier (document number, code + name, username…) out of an
 * audit `before` / `after` JSON blob instead of showing a nanoid.
 *
 * Shared by the audit log and the trash page.
 */
import type { ParamRouteKey } from '@renderer/router'

type T = (key: string, vars?: Record<string, string | number>) => string

/** entity code → i18n key suffix (aliases share one label). */
const ENTITY_LABEL: Readonly<Record<string, string>> = {
  customer: 'customer',
  supplier: 'supplier',
  item: 'item',
  sales_invoice: 'salesInvoice',
  invoice: 'salesInvoice',
  vendor_bill: 'vendorBill',
  bill: 'vendorBill',
  purchase_order: 'purchaseOrder',
  sales_quote: 'salesQuote',
  quote: 'salesQuote',
  sales_order: 'salesOrder',
  order: 'salesOrder',
  sales_credit_note: 'creditNote',
  credit_note: 'creditNote',
  purchase_debit_note: 'debitNote',
  debit_note: 'debitNote',
  payment_received: 'paymentReceived',
  payment_made: 'paymentMade',
  journal_entry: 'journalEntry',
  account: 'account',
  users: 'user',
  user: 'user',
  auth: 'auth',
  backup: 'backup',
  settings: 'settings',
  sequence: 'sequence',
  fx_rates: 'fxRates',
  warehouse: 'warehouse',
  stock_adjustment: 'stockAdjustment',
  stock_transfer: 'stockTransfer',
  stock_movement: 'stockMovement',
  recurring_invoice: 'recurringInvoice',
  attachment: 'attachment',
  efaktur_export: 'efakturExport',
  einvoice_config: 'einvoiceConfig',
  customer_einvoice: 'customerEinvoice',
  einvoice_export: 'einvoiceExport',
  mail_settings: 'mailSettings',
  accounting_period: 'accountingPeriod',
  company: 'company',
  crm_lead: 'crmLead',
  crm_deal: 'crmDeal',
  crm_activity: 'crmActivity',
  crm_stages: 'crmStages',
  employee_user: 'employeeUser',
  attendance: 'attendance',
  attendance_import: 'attendanceImport',
  leave_request: 'leaveRequest',
  leave_types: 'leaveTypes',
  leave_entitlement: 'leaveEntitlement',
  expense_claim: 'expenseClaim',
  expense_category: 'expenseCategory',
  employee_advance: 'employeeAdvance',
  system: 'system',
}

/** Every known label suffix (tests assert each has a translation). */
export const ENTITY_LABEL_KEYS: readonly string[] = [...new Set(Object.values(ENTITY_LABEL))]

/** Translated entity name ("Faktur Penjualan"); unknown codes are humanized. */
export function entityLabel(entity: string, t: T): string {
  const suffix = ENTITY_LABEL[entity]
  if (suffix) return t(`audit.entity.${suffix}`)
  return humanize(entity)
}

const ENTITY_ROUTE: Readonly<Record<string, ParamRouteKey>> = {
  customer: 'customerDetail',
  supplier: 'supplierDetail',
  item: 'itemDetail',
  sales_invoice: 'invoiceDetail',
  invoice: 'invoiceDetail',
  vendor_bill: 'billDetail',
  bill: 'billDetail',
  purchase_order: 'poDetail',
  sales_quote: 'quoteDetail',
  quote: 'quoteDetail',
  sales_order: 'orderDetail',
  order: 'orderDetail',
  sales_credit_note: 'creditNoteDetail',
  credit_note: 'creditNoteDetail',
  purchase_debit_note: 'debitNoteDetail',
  debit_note: 'debitNoteDetail',
}

/** Detail route for an entity code (null when the record has no detail page). */
export function entityRoute(entity: string): ParamRouteKey | null {
  return ENTITY_ROUTE[entity] ?? null
}

/** "documentNumber" / "document_number" → "Document number". */
export function humanize(key: string): string {
  const spaced = key
    .replace(/_/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .trim()
  return spaced.charAt(0).toUpperCase() + spaced.slice(1)
}

/** Parse an audit JSON blob into an object (null for empty / non-object / invalid). */
export function parseSnapshot(json: string | null | undefined): Record<string, unknown> | null {
  if (!json) return null
  try {
    const v = JSON.parse(json) as unknown
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
  } catch {
    return null
  }
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : null
}

/**
 * Human identifier for a snapshot: document number (+ party), code — name,
 * SKU — name, username, or memo. Null when nothing readable is present.
 */
export function describeSnapshot(snap: Record<string, unknown> | null): string | null {
  if (!snap) return null
  const number = str(snap.documentNumber) ?? str(snap.document_number)
  const party =
    str(snap.customerName) ??
    str(snap.supplierName) ??
    str(snap.customer_name) ??
    str(snap.supplier_name)
  if (number) return party ? `${number} · ${party}` : number
  const name = str(snap.name) ?? str(snap.displayName) ?? str(snap.display_name)
  const code = str(snap.code) ?? str(snap.sku)
  if (code && name) return `${code} · ${name}`
  if (name) return name
  if (code) return code
  return str(snap.username) ?? str(snap.memo) ?? str(snap.fileName) ?? str(snap.file_name)
}
