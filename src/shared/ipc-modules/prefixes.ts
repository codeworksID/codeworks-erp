/**
 * Namespaces of the optional modules' channels. Dependency-free on
 * purpose: the sandboxed preload imports this at runtime and cannot load
 * packages (no `zod` here — the channel schemas live in the sibling
 * files and are only imported as types by the preload).
 */
export const MODULE_CHANNEL_PREFIXES = [
  'cashAccounts:',
  'bank:',
  'assets:',
  'pos:',
  'projects:',
  'services:',
  'construction:',
  'payroll:',
  'offsite:',
  'files:',
  'delivery:',
  'receipts:',
  'pricing:',
  'commission:',
  'budget:',
  'purchaseRequests:',
  'region:',
  'currencies:',
  'taxes:',
  'updates:',
  'lots:',
  'landedCosts:',
  'reorder:',
  'boms:',
  'workOrders:',
  'production:',
  'einvoice:',
  'mail:',
  'crm:',
  'hr:',
  'attendance:',
  'leave:',
  'expenses:',
  'companies:',
] as const

export function isModuleChannelName(channel: string): boolean {
  return MODULE_CHANNEL_PREFIXES.some((p) => channel.startsWith(p))
}
