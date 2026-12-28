/** Error codes used by the manufacturing channels (`boms:`, `workOrders:`, `production:`). */
export type ManufacturingCode =
  | 'NOT_BUILT'
  | 'NOT_FOUND'
  | 'PERIOD_CLOSED'
  | 'ACCOUNT_INVALID'
  | 'BOM_EXISTS'
  | 'BOM_NOT_STOCK'
  | 'BOM_DUPLICATE'
  | 'BOM_CYCLE'
  | 'BOM_TOO_DEEP'
  | 'BOM_IN_USE'
  | 'NO_ACTIVE_BOM'
  | 'WORK_ORDER_NOT_DRAFT'
  | 'WORK_ORDER_NOT_COMPLETED'
  | 'WORK_ORDER_MATERIAL_UNKNOWN'
  | 'INSUFFICIENT_STOCK'

/** Error type for the manufacturing channels (`boms:`, `workOrders:`, `production:`). */
export class ManufacturingError extends Error {
  constructor(
    readonly code: ManufacturingCode,
    message: string
  ) {
    super(message)
    this.name = 'ManufacturingError'
  }
}
