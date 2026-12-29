/**
 * ERP Desktop — typed IPC contract (single source of truth).
 *
 * Every channel the renderer can invoke over `ipcRenderer` is declared
 * here as a Zod schema + inferred type pair. The renderer pulls these
 * shapes from `window.api` (declared in `src/renderer/src/env.d.ts`)
 * and the main process validates the inbound payload with the same
 * schemas before touching the DB or any service.
 *
 * Schema-first, never trust the renderer — `validateIpcArgs` is the
 * preload's gatekeeper and the main process re-validates with
 * `requestSchema.parse(payload)` in `src/main/ipc/index.ts`.
 *
 * ── Domain shape ownership ───────────────────────────────────────────
 * The response shapes below mirror the ERP's own DB schema, NOT
 * rekapin's legacy DBF column names. Mapping at a glance:
 *
 *   `auth:login.user`         → `users` table (plan todo 9)
 *                                fields: id, username, role
 *   `inventory:listItems.item` → `items` table (plan todo 18)
 *                                fields: id, sku, name, uom,
 *                                defaultCost, isActive
 *
 * If a later todo changes the underlying DB columns, update these
 * schemas first so the renderer and main stay in lockstep.
 */

import { z } from 'zod'
import { type CompanyProfile, companyProfileSchema } from './companyProfile'
import { BUYER_ID_TYPES, EFAKTUR_ITEM_KINDS, PPN_COLLECTOR_KINDS } from './efaktur'
import { moduleChannels } from './ipc-modules'
import { lotsSchema } from './ipc-modules/stock'
import { UI_LOCALES } from './locales'
import { PRINT_HTML_MAX_CHARS } from './printLimits'

// ── Auth ─────────────────────────────────────────────────────────────────
//
// `users` table (todo 9) carries: id, username, password_hash, role.
// The IPC contract only exposes the safe subset (no password_hash).
// `role` is the planned enum — keep it narrow so the renderer can't
// render a privilege escalation accidentally.

export const userRoleSchema = z.enum(['admin', 'user'])
export type UserRole = z.infer<typeof userRoleSchema>

export const userSchema = z.object({
  id: z.string().min(1),
  username: z.string().min(1),
  role: userRoleSchema,
})
export type User = z.infer<typeof userSchema>

export const authLoginRequestSchema = z.object({
  username: z.string().min(1),
  password: z.string().min(1),
})
export type AuthLoginRequest = z.infer<typeof authLoginRequestSchema>

export const authFailureReasonSchema = z.enum(['invalid_credentials', 'throttled'])
export type AuthFailureReason = z.infer<typeof authFailureReasonSchema>

/**
 * `auth:login` returns a discriminated union on `ok`. Success carries
 * the raw session `token` (returned exactly once) + the `user`
 * projection; failure carries a stable `reason` the renderer maps to
 * i18n (`invalid_credentials` | `throttled`) plus an optional
 * `retryAfterSeconds` (only on the throttled branch). This supersedes
 * the Wave-1 `{ ok: true, user }` placeholder.
 */
export const authLoginResponseSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    user: userSchema,
    token: z.string().min(1),
    /** Session expiry, unix epoch seconds. */
    expiresAt: z.number().int().nonnegative().optional(),
  }),
  z.object({
    ok: z.literal(false),
    reason: authFailureReasonSchema,
    retryAfterSeconds: z.number().int().nonnegative().optional(),
  }),
])
export type AuthLoginResponse = z.infer<typeof authLoginResponseSchema>

/**
 * `auth:validateSession` request carries the raw session token the
 * renderer persisted under `erp.session`. The main process hashes it
 * and checks `sessions` (revoked/expiry/user-deleted) — the renderer
 * never sees the stored `token_hash`.
 */
export const authValidateSessionRequestSchema = z.object({
  token: z.string().min(1),
})
export type AuthValidateSessionRequest = z.infer<typeof authValidateSessionRequestSchema>

/**
 * Discriminated response. Success returns the recovered user; failure
 * is a plain `{ ok: false }` (the renderer treats ANY failure as "log
 * out + show the login screen" — the specific reason is a main-side
 * concern the UI does not surface).
 */
export const authValidateSessionResponseSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    user: userSchema,
    expiresAt: z.number().int().nonnegative().optional(),
  }),
  z.object({
    ok: z.literal(false),
  }),
])
export type AuthValidateSessionResponse = z.infer<typeof authValidateSessionResponseSchema>

/**
 * `auth:logout` request carries the raw token to revoke. Idempotent —
 * revoking an already-revoked / unknown token succeeds.
 */
export const authLogoutRequestSchema = z.object({
  token: z.string().min(1),
})
export type AuthLogoutRequest = z.infer<typeof authLogoutRequestSchema>

export const authLogoutResponseSchema = z.object({
  ok: z.literal(true),
})
export type AuthLogoutResponse = z.infer<typeof authLogoutResponseSchema>

/**
 * `auth:lock` — idle lock. Main unbinds the caller's session and revokes
 * the token, so unlocking requires a full re-login.
 */
export const authLockRequestSchema = z.object({
  token: z.string().min(1).optional(),
})
export type AuthLockRequest = z.infer<typeof authLockRequestSchema>

export const authLockResponseSchema = z.object({ ok: z.literal(true) })
export type AuthLockResponse = z.infer<typeof authLockResponseSchema>

/** `auth:needsSetup` — true while the users table is empty (first run). */
export const authNeedsSetupRequestSchema = z.object({})
export type AuthNeedsSetupRequest = z.infer<typeof authNeedsSetupRequestSchema>

export const authNeedsSetupResponseSchema = z.object({
  ok: z.literal(true),
  needsSetup: z.boolean(),
})
export type AuthNeedsSetupResponse = z.infer<typeof authNeedsSetupResponseSchema>

/**
 * `auth:createInitialAdmin` — first-run only (refused once any user
 * exists). Signs the new admin in on success (same shape as login).
 */
export const authCreateInitialAdminRequestSchema = z.object({
  username: z.string().min(3).max(64),
  password: z.string().min(8).max(256),
})
export type AuthCreateInitialAdminRequest = z.infer<typeof authCreateInitialAdminRequestSchema>

export const authCreateInitialAdminResponseSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    user: userSchema,
    token: z.string().min(1),
    expiresAt: z.number().int().nonnegative().optional(),
  }),
  z.object({
    ok: z.literal(false),
    reason: z.enum(['already_initialized', 'weak_password', 'invalid_username']),
    detail: z.string().optional(),
  }),
])
export type AuthCreateInitialAdminResponse = z.infer<typeof authCreateInitialAdminResponseSchema>

/** `auth:getRecoveryStatus`: when the caller's recovery code was made, if any. */
export const authGetRecoveryStatusRequestSchema = z.object({})
export const authGetRecoveryStatusResponseSchema = z.object({
  ok: z.literal(true),
  createdAt: z.number().int().nullable(),
})

/** `auth:createRecoveryCode`: replaces the caller's code; `code` is shown once. */
export const authCreateRecoveryCodeRequestSchema = z.object({
  password: z.string().min(1).max(256),
})
export const authCreateRecoveryCodeResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), code: z.string(), createdAt: z.number().int() }),
  z.object({
    ok: z.literal(false),
    reason: z.enum(['invalid_password', 'throttled']),
    retryAfterSeconds: z.number().int().nonnegative().optional(),
  }),
])

/**
 * `auth:resetWithRecoveryCode`: forgot password. Does not sign in; success
 * carries the next recovery code, since the one just used is spent.
 */
export const authResetWithRecoveryCodeRequestSchema = z.object({
  username: z.string().min(1).max(64),
  code: z.string().min(1).max(64),
  newPassword: z.string().min(1).max(256),
})
export const authResetWithRecoveryCodeResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), code: z.string() }),
  z.object({
    ok: z.literal(false),
    reason: z.enum(['invalid_code', 'weak_password', 'throttled']),
    detail: z.string().optional(),
    retryAfterSeconds: z.number().int().nonnegative().optional(),
  }),
])

/**
 * `auth:getMode` — single-user mode state. `autoLogin` is true while
 * exactly one active account exists, it is an admin, and the admin has
 * not turned auto sign-in off (`auth.auto_login` = '0').
 */
export const authGetModeRequestSchema = z.object({})
export type AuthGetModeRequest = z.infer<typeof authGetModeRequestSchema>

export const authGetModeResponseSchema = z.object({
  ok: z.literal(true),
  singleUser: z.boolean(),
  autoLoginEnabled: z.boolean(),
  autoLogin: z.boolean(),
})
export type AuthGetModeResponse = z.infer<typeof authGetModeResponseSchema>

/** `auth:autoLogin` — sign the sole admin in without a password (same success shape as login). */
export const authAutoLoginRequestSchema = z.object({})
export type AuthAutoLoginRequest = z.infer<typeof authAutoLoginRequestSchema>

export const authAutoLoginResponseSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    user: userSchema,
    token: z.string().min(1),
    expiresAt: z.number().int().nonnegative().optional(),
  }),
  z.object({
    ok: z.literal(false),
    reason: z.enum(['unavailable']),
  }),
])
export type AuthAutoLoginResponse = z.infer<typeof authAutoLoginResponseSchema>

/**
 * `onboarding:getStatus` — data behind the dashboard "Getting started"
 * checklist. Every step is derived from real rows (soft-deleted excluded).
 */
export const onboardingGetStatusRequestSchema = z.object({})
export type OnboardingGetStatusRequest = z.infer<typeof onboardingGetStatusRequestSchema>

export const onboardingStatusSchema = z.object({
  companyProfile: z.boolean(),
  customers: z.number().int().nonnegative(),
  suppliers: z.number().int().nonnegative(),
  items: z.number().int().nonnegative(),
  purchases: z.number().int().nonnegative(),
  invoices: z.number().int().nonnegative(),
  backups: z.number().int().nonnegative(),
  /** Unpackaged runs with ERP_DEV_NO_ONBOARDING=1 (e2e): skip the welcome tour. */
  suppressWelcome: z.boolean(),
})
export type OnboardingStatus = z.infer<typeof onboardingStatusSchema>

export const onboardingGetStatusResponseSchema = z.object({
  ok: z.literal(true),
  status: onboardingStatusSchema,
})
export type OnboardingGetStatusResponse = z.infer<typeof onboardingGetStatusResponseSchema>

// ── Inventory ────────────────────────────────────────────────────────────
//
// `items` table (todo 18) carries: id, sku, name, uom, default_cost,
// is_active (plus timestamps). The IPC contract projects those to a
// JSON-friendly shape — `defaultCost` is a string to preserve the
// decimal precision the money math needs (todo 18 stores currency as
// strings, not JS numbers).

// ── Business-payload decimal validation ──────────────────────────────────
//
// Every money / quantity / rate field in a business request is a
// decimal STRING. `decimalString()` accepts only plain finite decimals
// (optional leading '-', digits, optional fraction) — it rejects NaN,
// Infinity, exponent / hex forms ('1e5', '0x10'), whitespace and
// garbage that decimal.js would otherwise coerce or throw on deep in a
// service. `sign` adds the business constraint.

const DECIMAL_STRING_RE = /^-?\d{1,15}(\.\d{1,10})?$/

export function isFiniteDecimalString(value: string): boolean {
  return DECIMAL_STRING_RE.test(value)
}

export function decimalString(
  opts: { sign?: 'any' | 'nonNegative' | 'positive'; max?: number } = {}
) {
  const sign = opts.sign ?? 'any'
  return z
    .string()
    .refine(isFiniteDecimalString, { message: 'must be a finite decimal number' })
    .refine(
      (v) => {
        const negative = v.startsWith('-') && !/^-0+(\.0+)?$/.test(v)
        const zero = /^-?0+(\.0+)?$/.test(v)
        if (sign === 'nonNegative') return !negative
        if (sign === 'positive') return !negative && !zero
        return true
      },
      { message: sign === 'positive' ? 'must be greater than zero' : 'must not be negative' }
    )
    .refine((v) => opts.max === undefined || Number.parseFloat(v) <= opts.max, {
      message: `must be at most ${opts.max}`,
    })
}

/** Positive quantity / amount. */
const positiveDecimal = () => decimalString({ sign: 'positive' })
/** Non-negative price / cost. */
const nonNegativeDecimal = () => decimalString({ sign: 'nonNegative' })
/** Tax rate percentage 0..100. */
const taxRateDecimal = () => decimalString({ sign: 'nonNegative', max: 100 })
/** A tax code id on a document line (design D5; validated main-side). */
/** A name people pick records by: spaces alone are not a name. */
const nameSchema = z
  .string()
  .min(1)
  .refine((v) => v.trim() !== '', 'must not be blank')

/** Same rule as the company profile; blank means no address. */
export function isEmailOrBlank(value: string): boolean {
  const v = value.trim()
  return v === '' || z.string().email().safeParse(v).success
}
const contactEmailSchema = z.string().refine(isEmailOrBlank, 'invalid email').optional()

const taxCodeIdSchema = z.string().min(1).optional()
/** Tax-inclusive prices flag on a document header (design D5). */
const pricesIncludeTaxSchema = z.boolean().optional()

export const inventoryItemSchema = z.object({
  id: z.string().min(1),
  sku: z.string().min(1),
  name: z.string().min(1),
  uom: z.string().min(1),
  defaultCost: z.string(),
  /** Default selling price (decimal string). */
  sellPrice: z.string(),
  /** Low-stock threshold (decimal string) or null = no alert. */
  minQty: z.string().nullable(),
  isActive: z.boolean(),
  /** Coretax e-Faktur fields (see `src/shared/efaktur.ts`); null ⇒ export default. */
  efakturOpt: z.enum(EFAKTUR_ITEM_KINDS).nullable().optional(),
  efakturCode: z.string().nullable().optional(),
  efakturUnit: z.string().nullable().optional(),
  /** 'stock' (tracked) or 'service' (no stock; purchases post to an expense account). */
  itemType: z.enum(['stock', 'service']).optional(),
  /** Expense account for a service item's purchases; null ⇒ 5900 Beban Lain-lain. */
  expenseAccountId: z.string().nullable().optional(),
  /** Barcode for POS scanning. */
  barcode: z.string().nullable().optional(),
})
export type InventoryItem = z.infer<typeof inventoryItemSchema>

export const inventoryListItemsRequestSchema = z.object({
  limit: z.number().int().nonnegative().optional(),
  offset: z.number().int().nonnegative().optional(),
  includeDeleted: z.boolean().optional(),
})
export type InventoryListItemsRequest = z.infer<typeof inventoryListItemsRequestSchema>

export const inventoryListItemsResponseSchema = z.object({
  ok: z.literal(true),
  items: z.array(inventoryItemSchema),
})
export type InventoryListItemsResponse = z.infer<typeof inventoryListItemsResponseSchema>

/**
 * `inventory:createItem` — creates an inventory master item. The
 * renderer sends sku/name/uom/defaultCost; the main process stamps
 * `created_by_user_id` from the active session (V1 passes null for
 * the pre-auth window until the AuthContext is wired in todo 25).
 */
export const inventoryCreateItemRequestSchema = z.object({
  /** Blank / omitted → allocated by main from the `inventory_item` sequence. */
  sku: z.string().optional(),
  name: nameSchema,
  uom: z.string().min(1).optional(),
  defaultCost: nonNegativeDecimal().optional(),
  sellPrice: nonNegativeDecimal().optional(),
  /** Low-stock threshold; null / omitted = no alert. */
  minQty: nonNegativeDecimal().nullable().optional(),
  /** Coretax e-Faktur fields; validated by the inventory service. */
  efakturOpt: z.enum(EFAKTUR_ITEM_KINDS).nullable().optional(),
  efakturCode: z.string().max(6).nullable().optional(),
  efakturUnit: z.string().max(10).nullable().optional(),
  itemType: z.enum(['stock', 'service']).optional(),
  expenseAccountId: z.string().min(1).nullable().optional(),
  barcode: z.string().max(40).nullable().optional(),
})
export type InventoryCreateItemRequest = z.infer<typeof inventoryCreateItemRequestSchema>

export const inventoryCreateItemResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), item: inventoryItemSchema }),
  z.object({
    ok: z.literal(false),
    code: z.enum([
      'INVENTORY_INSUFFICIENT_STOCK',
      'INVENTORY_INVALID_INPUT',
      'INVENTORY_ITEM_NOT_FOUND',
    ]),
    message: z.string(),
  }),
])
export type InventoryCreateItemResponse = z.infer<typeof inventoryCreateItemResponseSchema>

/**
 * `inventory:updateItem` — updates an existing inventory master item.
 */
export const inventoryUpdateItemRequestSchema = z.object({
  id: z.string().min(1),
  sku: z.string().min(1).optional(),
  name: nameSchema.optional(),
  uom: z.string().min(1).optional(),
  defaultCost: nonNegativeDecimal().optional(),
  sellPrice: nonNegativeDecimal().optional(),
  /** null clears the low-stock threshold. */
  minQty: nonNegativeDecimal().nullable().optional(),
  isActive: z.boolean().optional(),
  /** Coretax e-Faktur fields; null clears to the export default. */
  efakturOpt: z.enum(EFAKTUR_ITEM_KINDS).nullable().optional(),
  efakturCode: z.string().max(6).nullable().optional(),
  efakturUnit: z.string().max(10).nullable().optional(),
  /** A stock item with stock history cannot become a service. */
  itemType: z.enum(['stock', 'service']).optional(),
  /** null clears it (service purchases then post to 5900). */
  expenseAccountId: z.string().min(1).nullable().optional(),
  barcode: z.string().max(40).nullable().optional(),
})
export type InventoryUpdateItemRequest = z.infer<typeof inventoryUpdateItemRequestSchema>

export const inventoryUpdateItemResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), item: inventoryItemSchema }),
  z.object({
    ok: z.literal(false),
    code: z.enum([
      'INVENTORY_INSUFFICIENT_STOCK',
      'INVENTORY_INVALID_INPUT',
      'INVENTORY_ITEM_NOT_FOUND',
    ]),
    message: z.string(),
  }),
])
export type InventoryUpdateItemResponse = z.infer<typeof inventoryUpdateItemResponseSchema>

/**
 * `inventory:softDeleteItem` — stamps `deleted_at` on the row. The list
 * view excludes tombstones by default; `inventory:listItems` accepts
 * `includeDeleted` to surface them so an admin can review what was
 * removed. Mirrors the masters `softDeleteCustomer` / `softDeleteSupplier`
 * pattern. Throws `item_not_found` when the id is unknown or already
 * soft-deleted.
 */
export const inventorySoftDeleteItemRequestSchema = z.object({
  id: z.string().min(1),
})
export type InventorySoftDeleteItemRequest = z.infer<typeof inventorySoftDeleteItemRequestSchema>

export const inventorySoftDeleteItemResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true) }),
  z.object({
    ok: z.literal(false),
    code: z.enum([
      'INVENTORY_INSUFFICIENT_STOCK',
      'INVENTORY_INVALID_INPUT',
      'INVENTORY_ITEM_NOT_FOUND',
      'INVENTORY_HAS_STOCK',
    ]),
    message: z.string(),
  }),
])
export type InventorySoftDeleteItemResponse = z.infer<typeof inventorySoftDeleteItemResponseSchema>

/**
 * `inventory:receiveStock` — stock-in. `qty` and `unitCost` are
 * decimal-precise strings; `unitCost` falls back to the item's
 * `defaultCost` when omitted.
 */
export const inventoryReceiveStockRequestSchema = z.object({
  itemId: z.string().min(1),
  warehouseId: z.string().min(1),
  qty: positiveDecimal(),
  unitCost: nonNegativeDecimal().optional(),
  refType: z.string().optional(),
  refId: z.string().optional(),
  lots: lotsSchema.optional(),
})
export type InventoryReceiveStockRequest = z.infer<typeof inventoryReceiveStockRequestSchema>

export const inventoryReceiveStockResponseSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    level: z.object({
      itemId: z.string().min(1),
      warehouseId: z.string().min(1),
      qty: z.string(),
      avgCost: z.string(),
    }),
  }),
  z.object({
    ok: z.literal(false),
    code: z.enum([
      'INVENTORY_INSUFFICIENT_STOCK',
      'INVENTORY_INVALID_INPUT',
      'INVENTORY_ITEM_NOT_FOUND',
      'PERIOD_CLOSED',
      'ACCOUNT_INACTIVE',
      'LOTS_NOT_TRACKED',
      'LOTS_NOT_ALLOWED',
      'LOTS_REQUIRED',
      'LOTS_QTY_MISMATCH',
      'LOTS_DUPLICATE',
      'SERIAL_QTY',
      'SERIAL_IN_STOCK',
      'LOT_DATE_MISMATCH',
      'LOT_NOT_FOUND',
      'LOT_INSUFFICIENT',
      'SERIALS_REQUIRED',
    ]),
    message: z.string(),
  }),
])
export type InventoryReceiveStockResponse = z.infer<typeof inventoryReceiveStockResponseSchema>

/**
 * `inventory:issueStock` — stock-out. Throws `insufficient_stock` when
 * `qty` exceeds on-hand.
 */
export const inventoryIssueStockRequestSchema = z.object({
  itemId: z.string().min(1),
  warehouseId: z.string().min(1),
  qty: positiveDecimal(),
  refType: z.string().optional(),
  refId: z.string().optional(),
  lots: lotsSchema.optional(),
})
export type InventoryIssueStockRequest = z.infer<typeof inventoryIssueStockRequestSchema>

export const inventoryIssueStockResponseSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    level: z.object({
      itemId: z.string().min(1),
      warehouseId: z.string().min(1),
      qty: z.string(),
      avgCost: z.string(),
    }),
  }),
  z.object({
    ok: z.literal(false),
    code: z.enum([
      'INVENTORY_INSUFFICIENT_STOCK',
      'INVENTORY_INVALID_INPUT',
      'INVENTORY_ITEM_NOT_FOUND',
      'PERIOD_CLOSED',
      'ACCOUNT_INACTIVE',
      'LOTS_NOT_TRACKED',
      'LOTS_NOT_ALLOWED',
      'LOTS_REQUIRED',
      'LOTS_QTY_MISMATCH',
      'LOTS_DUPLICATE',
      'SERIAL_QTY',
      'SERIAL_IN_STOCK',
      'LOT_DATE_MISMATCH',
      'LOT_NOT_FOUND',
      'LOT_INSUFFICIENT',
      'SERIALS_REQUIRED',
    ]),
    message: z.string(),
  }),
])
export type InventoryIssueStockResponse = z.infer<typeof inventoryIssueStockResponseSchema>

/**
 * `inventory:getStockLevel` — read the current on-hand + avg cost for
 * an item/warehouse pair. Returns `level: null` when no row exists.
 */
export const inventoryGetStockLevelRequestSchema = z.object({
  itemId: z.string().min(1),
  warehouseId: z.string().min(1),
})
export type InventoryGetStockLevelRequest = z.infer<typeof inventoryGetStockLevelRequestSchema>

export const inventoryGetStockLevelResponseSchema = z.object({
  ok: z.literal(true),
  level: z
    .object({
      itemId: z.string().min(1),
      warehouseId: z.string().min(1),
      qty: z.string(),
      avgCost: z.string(),
    })
    .nullable(),
})
export type InventoryGetStockLevelResponse = z.infer<typeof inventoryGetStockLevelResponseSchema>

export const inventoryStockLevelSchema = z.object({
  itemId: z.string().min(1),
  warehouseId: z.string().min(1),
  qty: z.string(),
  avgCost: z.string(),
})
export type InventoryStockLevel = z.infer<typeof inventoryStockLevelSchema>

export const inventoryListStockLevelsRequestSchema = z.object({
  warehouseId: z.string().optional(),
})
export type InventoryListStockLevelsRequest = z.infer<typeof inventoryListStockLevelsRequestSchema>

/** A stock level enriched with item data, valuation and the low-stock flag (B2). */
export const inventoryStockLevelDetailSchema = inventoryStockLevelSchema.extend({
  sku: z.string(),
  name: z.string(),
  uom: z.string(),
  minQty: z.string().nullable(),
  /** qty × avgCost, base currency. */
  stockValue: z.string(),
  /** qty ≤ minQty for this warehouse row. */
  isLow: z.boolean(),
})
export type InventoryStockLevelDetail = z.infer<typeof inventoryStockLevelDetailSchema>

/** Per-item totals across the selected warehouse(s); every live item is listed. */
export const inventoryItemStockTotalSchema = z.object({
  itemId: z.string().min(1),
  sku: z.string(),
  name: z.string(),
  uom: z.string(),
  qty: z.string(),
  avgCost: z.string(),
  stockValue: z.string(),
  minQty: z.string().nullable(),
  /** TOTAL qty ≤ minQty (items with no stock count as 0). */
  isLow: z.boolean(),
})
export type InventoryItemStockTotal = z.infer<typeof inventoryItemStockTotalSchema>

/**
 * `inventory:listStockLevels` — `levels` = one row per (item, warehouse)
 * (all warehouses, or `warehouseId` only); `totals` = one row per item
 * summed over the same warehouses.
 */
export const inventoryListStockLevelsResponseSchema = z.object({
  ok: z.literal(true),
  levels: z.array(inventoryStockLevelDetailSchema),
  totals: z.array(inventoryItemStockTotalSchema).optional(),
})
export type InventoryListStockLevelsResponse = z.infer<
  typeof inventoryListStockLevelsResponseSchema
>

export const inventoryStockMovementSchema = z.object({
  id: z.string().min(1),
  tsUtc: z.number().int(),
  itemId: z.string().min(1),
  warehouseId: z.string().min(1),
  qtyIn: z.string(),
  qtyOut: z.string(),
  unitCost: z.string(),
  refType: z.string().nullable(),
  refId: z.string().nullable(),
  createdByUserId: z.string().nullable(),
})
export type InventoryStockMovement = z.infer<typeof inventoryStockMovementSchema>

export const inventoryListStockMovementsRequestSchema = z.object({
  itemId: z.string().min(1),
  limit: z.number().int().positive().optional(),
})
export type InventoryListStockMovementsRequest = z.infer<
  typeof inventoryListStockMovementsRequestSchema
>

export const inventoryListStockMovementsResponseSchema = z.object({
  ok: z.literal(true),
  movements: z.array(inventoryStockMovementSchema),
})
export type InventoryListStockMovementsResponse = z.infer<
  typeof inventoryListStockMovementsResponseSchema
>

/**
 * `inventory:getDefaultWarehouse` — V1 ships with a single warehouse
 * (`code = 'MAIN'`). The renderer needs the warehouse ROW ID (not the
 * human-readable code) because every stock movement + stock_level row
 * joins on `warehouses.id`. `ensureDefaultWarehouse()` is idempotent —
 * if the row doesn't exist yet, it inserts `code = 'MAIN'`,
 * `name = 'Main Warehouse'`, `is_default = 1` and returns the row.
 *
 * The renderer calls this on mount to seed its warehouseId state so
 * the receive / issue forms always submit a valid id, never the bare
 * `MAIN` code (which would fail the `stock_movements.warehouse_id` FK).
 */
export const inventoryGetDefaultWarehouseRequestSchema = z.object({})
export type InventoryGetDefaultWarehouseRequest = z.infer<
  typeof inventoryGetDefaultWarehouseRequestSchema
>

export const warehouseSchema = z.object({
  id: z.string().min(1),
  code: z.string().min(1),
  name: z.string().min(1),
})
export type Warehouse = z.infer<typeof warehouseSchema>

export const inventoryGetDefaultWarehouseResponseSchema = z.object({
  ok: z.literal(true),
  warehouse: warehouseSchema,
})
export type InventoryGetDefaultWarehouseResponse = z.infer<
  typeof inventoryGetDefaultWarehouseResponseSchema
>

// ── Masters (customers + suppliers) ──────────────────────────────────────
//
// `customers` (todo 21) carries: id, code, name, email, phone, address,
// default_currency, tax_id, deleted_at, created_by_user_id, created_at,
// updated_at. `suppliers` mirrors customers. The IPC contract projects
// those to a camelCase JSON shape with `defaultCurrency` and `taxId` as
// nullable strings (the DB UNIQUE on `tax_id` allows multiple NULLs;
// only a non-NULL collision throws `duplicate_tax_id`).
//
// Soft-delete semantics: `deleted_at IS NULL` is the default view;
// `includeDeleted: true` returns tombstones. The list view sorts by
// `code` ASC for a deterministic scan order.

export const customerSchema = z.object({
  id: z.string().min(1),
  code: z.string().min(1),
  name: z.string().min(1),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  address: z.string().nullable(),
  defaultCurrency: z.string().min(1),
  taxId: z.string().nullable(),
  /** Payment terms in days; null ⇒ 30-day default. */
  paymentTermsDays: z.number().int().nonnegative().nullable().optional(),
  /** Coretax buyer identity (see `src/shared/efaktur.ts`); null ⇒ inferred default. */
  taxIdType: z.enum(BUYER_ID_TYPES).nullable().optional(),
  taxCountry: z.string().nullable().optional(),
  nitku: z.string().nullable().optional(),
  ppnCollector: z.enum(PPN_COLLECTOR_KINDS).nullable().optional(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
})
export type Customer = z.infer<typeof customerSchema>

export const supplierSchema = z.object({
  id: z.string().min(1),
  code: z.string().min(1),
  name: z.string().min(1),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  address: z.string().nullable(),
  defaultCurrency: z.string().min(1),
  taxId: z.string().nullable(),
  /** Payment terms in days; null ⇒ 30-day default. */
  paymentTermsDays: z.number().int().nonnegative().nullable().optional(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
})
export type Supplier = z.infer<typeof supplierSchema>

export const mastersListCustomersRequestSchema = z.object({
  limit: z.number().int().nonnegative().optional(),
  offset: z.number().int().nonnegative().optional(),
  includeDeleted: z.boolean().optional(),
})
export type MastersListCustomersRequest = z.infer<typeof mastersListCustomersRequestSchema>

export const mastersListCustomersResponseSchema = z.object({
  ok: z.literal(true),
  customers: z.array(customerSchema),
})
export type MastersListCustomersResponse = z.infer<typeof mastersListCustomersResponseSchema>

/**
 * `masters:saveCustomer` upserts (create OR update) a customer. The
 * renderer decides which by inspecting whether `id` is present —
 * creating a new customer omits `id`; editing an existing one includes
 * it. The handler picks `createCustomer` / `updateCustomer` on the
 * server side. Throws `customer_code_exists` / `duplicate_tax_id` on
 * collision.
 */
export const mastersSaveCustomerRequestSchema = z.object({
  id: z.string().optional(),
  /** Blank / omitted on create → allocated by main from the `customer` sequence. */
  code: z.string().optional(),
  name: nameSchema,
  email: contactEmailSchema,
  phone: z.string().optional(),
  address: z.string().optional(),
  defaultCurrency: z.string().min(1).optional(),
  taxId: z.string().optional(),
  /** Payment terms in days (0..3650); null clears (⇒ 30-day default). */
  paymentTermsDays: z.number().int().min(0).max(3650).nullable().optional(),
  /** Coretax buyer identity; null clears. Validated by the masters service. */
  taxIdType: z.enum(BUYER_ID_TYPES).nullable().optional(),
  taxCountry: z.string().max(3).nullable().optional(),
  nitku: z.string().max(30).nullable().optional(),
  ppnCollector: z.enum(PPN_COLLECTOR_KINDS).nullable().optional(),
})
export type MastersSaveCustomerRequest = z.infer<typeof mastersSaveCustomerRequestSchema>

/**
 * Discriminated response: success carries the new/updated customer;
 * failure carries a stable `code` field (the renderer maps it to a
 * red border on the offending form field). Mirrors the
 * `InventoryError` shape used by inventory handlers.
 */
export const mastersSaveCustomerResponseSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    customer: customerSchema,
  }),
  z.object({
    ok: z.literal(false),
    code: z.enum([
      'MASTERS_CUSTOMER_CODE_EXISTS',
      'MASTERS_SUPPLIER_CODE_EXISTS',
      'MASTERS_DUPLICATE_TAX_ID',
      'MASTERS_CUSTOMER_NOT_FOUND',
      'MASTERS_SUPPLIER_NOT_FOUND',
      'MASTERS_INVALID_INPUT',
    ]),
    message: z.string(),
  }),
])
export type MastersSaveCustomerResponse = z.infer<typeof mastersSaveCustomerResponseSchema>

export const mastersSoftDeleteCustomerRequestSchema = z.object({
  id: z.string().min(1),
})
export type MastersSoftDeleteCustomerRequest = z.infer<
  typeof mastersSoftDeleteCustomerRequestSchema
>

export const mastersSoftDeleteCustomerResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true) }),
  z.object({
    ok: z.literal(false),
    code: z.enum([
      'MASTERS_CUSTOMER_CODE_EXISTS',
      'MASTERS_SUPPLIER_CODE_EXISTS',
      'MASTERS_DUPLICATE_TAX_ID',
      'MASTERS_CUSTOMER_NOT_FOUND',
      'MASTERS_SUPPLIER_NOT_FOUND',
      'MASTERS_INVALID_INPUT',
      'MASTERS_HAS_BALANCE',
    ]),
    message: z.string(),
  }),
])
export type MastersSoftDeleteCustomerResponse = z.infer<
  typeof mastersSoftDeleteCustomerResponseSchema
>

export const mastersListSuppliersRequestSchema = z.object({
  limit: z.number().int().nonnegative().optional(),
  offset: z.number().int().nonnegative().optional(),
  includeDeleted: z.boolean().optional(),
})
export type MastersListSuppliersRequest = z.infer<typeof mastersListSuppliersRequestSchema>

export const mastersListSuppliersResponseSchema = z.object({
  ok: z.literal(true),
  suppliers: z.array(supplierSchema),
})
export type MastersListSuppliersResponse = z.infer<typeof mastersListSuppliersResponseSchema>

export const mastersSaveSupplierRequestSchema = z.object({
  id: z.string().optional(),
  /** Blank / omitted on create → allocated by main from the `supplier` sequence. */
  code: z.string().optional(),
  name: nameSchema,
  email: contactEmailSchema,
  phone: z.string().optional(),
  address: z.string().optional(),
  defaultCurrency: z.string().min(1).optional(),
  taxId: z.string().optional(),
  /** Payment terms in days (0..3650); null clears (⇒ 30-day default). */
  paymentTermsDays: z.number().int().min(0).max(3650).nullable().optional(),
})
export type MastersSaveSupplierRequest = z.infer<typeof mastersSaveSupplierRequestSchema>

export const mastersSaveSupplierResponseSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    supplier: supplierSchema,
  }),
  z.object({
    ok: z.literal(false),
    code: z.enum([
      'MASTERS_CUSTOMER_CODE_EXISTS',
      'MASTERS_SUPPLIER_CODE_EXISTS',
      'MASTERS_DUPLICATE_TAX_ID',
      'MASTERS_CUSTOMER_NOT_FOUND',
      'MASTERS_SUPPLIER_NOT_FOUND',
      'MASTERS_INVALID_INPUT',
    ]),
    message: z.string(),
  }),
])
export type MastersSaveSupplierResponse = z.infer<typeof mastersSaveSupplierResponseSchema>

export const mastersSoftDeleteSupplierRequestSchema = z.object({
  id: z.string().min(1),
})
export type MastersSoftDeleteSupplierRequest = z.infer<
  typeof mastersSoftDeleteSupplierRequestSchema
>

export const mastersSoftDeleteSupplierResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true) }),
  z.object({
    ok: z.literal(false),
    code: z.enum([
      'MASTERS_CUSTOMER_CODE_EXISTS',
      'MASTERS_SUPPLIER_CODE_EXISTS',
      'MASTERS_DUPLICATE_TAX_ID',
      'MASTERS_CUSTOMER_NOT_FOUND',
      'MASTERS_SUPPLIER_NOT_FOUND',
      'MASTERS_INVALID_INPUT',
      'MASTERS_HAS_BALANCE',
    ]),
    message: z.string(),
  }),
])
export type MastersSoftDeleteSupplierResponse = z.infer<
  typeof mastersSoftDeleteSupplierResponseSchema
>

// ── Import mapping + run (todo 17) ───────────────────────────────────────
//
// The MappingDialog (renderer) drives the import flow. The renderer
// itself is sandboxed and CANNOT read arbitrary paths, so file
// picking + header detection + preview must happen in the main
// process via IPC:
//
//   - `import:pickFile`        Open a native file dialog and return
//                              `{ fileToken, fileName, format, headers }`.
//                              The token is the ONLY way to reference the
//                              file in later calls (no renderer paths).
//   - `import:saveMapping`     Upsert a saved column-rename map.
//   - `import:listMappings`    List saved mappings (optionally filtered
//                              by entity).
//   - `import:deleteMapping`   Remove a saved mapping by id.
//   - `import:run`             Execute the pipeline against a file
//                              using the chosen mapping. Returns an
//                              `ImportResult` projection.
//   - `import:previewRows`     Dry-run the pipeline + mapping against
//                              the first 5 rows so the UI can render a
//                              preview table.
//
// All entities funnel through the SAME pipeline — entity-specific
// schema + insertRow is resolved server-side from the `entity` literal.

/** Discriminator literals that downstream handlers branch on. */
export const importEntitySchema = z.enum(['customer', 'supplier', 'item'])
export type ImportEntity = z.infer<typeof importEntitySchema>

export const importFileFormatSchema = z.enum(['xlsx', 'xls', 'csv', 'json'])
export type ImportFileFormat = z.infer<typeof importFileFormatSchema>

/** A single target field the renderer can map a source column onto. */
export const importTargetFieldSchema = z.object({
  /** Field key — what the entity's Zod schema expects (camelCase). */
  key: z.string().min(1),
  /** Human-readable label shown in the dropdown (i18n key or plain text). */
  label: z.string().min(1),
  /** Whether this field MUST be mapped for a valid import. */
  required: z.boolean(),
})
export type ImportTargetField = z.infer<typeof importTargetFieldSchema>

/** `mapping_json` shape, decoded. Stored as JSON text in the DB. */
export const importMappingJsonSchema = z.record(z.string(), z.string())
export type ImportMappingJson = z.infer<typeof importMappingJsonSchema>

export const importMappingSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  entity: importEntitySchema,
  fileFormat: importFileFormatSchema,
  mapping: importMappingJsonSchema,
  createdByUserId: z.string().nullable(),
  createdAt: z.number().int().nonnegative(),
})
export type ImportMapping = z.infer<typeof importMappingSchema>

/** `import:pickFile` — main-process file picker + header detection. */
export const importPickFileRequestSchema = z.object({
  /** Entity the picker is filtering for (used to set the dialog title). */
  entity: importEntitySchema,
})
export type ImportPickFileRequest = z.infer<typeof importPickFileRequestSchema>

export const importPickFileResponseSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    /**
     * Opaque token mapped main-side to the dialog-chosen file. Pass it to
     * `import:previewRows` / `import:run`; the renderer never sees the path.
     */
    fileToken: z.string().min(1),
    /** Display-only base name of the picked file. */
    fileName: z.string(),
    /** @deprecated alias of `fileToken` (NOT a filesystem path). */
    path: z.string().min(1),
    format: importFileFormatSchema,
    headers: z.array(z.string()),
  }),
  z.object({
    ok: z.literal(false),
    code: z.enum([
      'IMPORT_PICKER_CANCELLED',
      'IMPORT_UNSUPPORTED_FORMAT',
      'IMPORT_FILE_READ_ERROR',
    ]),
    message: z.string(),
  }),
])
export type ImportPickFileResponse = z.infer<typeof importPickFileResponseSchema>

/** `import:saveMapping` — upsert by name. */
export const importSaveMappingRequestSchema = z.object({
  name: z.string().min(1).max(120),
  entity: importEntitySchema,
  fileFormat: importFileFormatSchema,
  mapping: importMappingJsonSchema.refine((m) => Object.keys(m).length > 0, {
    message: 'mapping must contain at least one column-to-field pair',
  }),
})
export type ImportSaveMappingRequest = z.infer<typeof importSaveMappingRequestSchema>

export const importSaveMappingResponseSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    mapping: importMappingSchema,
  }),
  z.object({
    ok: z.literal(false),
    code: z.enum(['IMPORT_INVALID_INPUT']),
    message: z.string(),
  }),
])
export type ImportSaveMappingResponse = z.infer<typeof importSaveMappingResponseSchema>

/** `import:listMappings` — list saved mappings. */
export const importListMappingsRequestSchema = z.object({
  entity: importEntitySchema.optional(),
})
export type ImportListMappingsRequest = z.infer<typeof importListMappingsRequestSchema>

export const importListMappingsResponseSchema = z.object({
  ok: z.literal(true),
  mappings: z.array(importMappingSchema),
})
export type ImportListMappingsResponse = z.infer<typeof importListMappingsResponseSchema>

/** `import:deleteMapping` — remove by id. */
export const importDeleteMappingRequestSchema = z.object({
  id: z.string().min(1),
})
export type ImportDeleteMappingRequest = z.infer<typeof importDeleteMappingRequestSchema>

export const importDeleteMappingResponseSchema = z.object({
  ok: z.literal(true),
})
export type ImportDeleteMappingResponse = z.infer<typeof importDeleteMappingResponseSchema>

/** `import:run` — execute the pipeline against a file. */
export const importRunRequestSchema = z.object({
  /** Token from `import:pickFile` (raw paths are rejected). */
  fileToken: z.string().min(1).max(128),
  entity: importEntitySchema,
  fileFormat: importFileFormatSchema,
  mapping: importMappingJsonSchema,
  dryRun: z.boolean().optional(),
})
export type ImportRunRequest = z.infer<typeof importRunRequestSchema>

/** A single failed row in the import result. */
export const importFailedRowSchema = z.object({
  rowIndex: z.number().int().positive(),
  reason: z.string(),
  raw: z.record(z.string(), z.unknown()),
})
export type ImportFailedRow = z.infer<typeof importFailedRowSchema>

export const importRunResponseSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    runId: z.string().min(1),
    rowsTotal: z.number().int().nonnegative(),
    rowsOk: z.number().int().nonnegative(),
    rowsFailed: z.number().int().nonnegative(),
    failedRows: z.array(importFailedRowSchema),
    failedCsvPath: z.string().optional(),
    dryRun: z.boolean(),
  }),
  z.object({
    ok: z.literal(false),
    code: z.enum(['IMPORT_TRANSACTION_FAILED', 'IMPORT_FILE_READ_ERROR']),
    message: z.string(),
    runId: z.string().min(1),
  }),
])
export type ImportRunResponse = z.infer<typeof importRunResponseSchema>

/** `import:previewRows` — preview first N rows after applying mapping. */
export const importPreviewRowsRequestSchema = z.object({
  /** Token from `import:pickFile` (raw paths are rejected). */
  fileToken: z.string().min(1).max(128),
  entity: importEntitySchema,
  fileFormat: importFileFormatSchema,
  mapping: importMappingJsonSchema,
  limit: z.number().int().positive().max(20).optional(),
})
export type ImportPreviewRowsRequest = z.infer<typeof importPreviewRowsRequestSchema>

export const importPreviewRowsResponseSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    headers: z.array(z.string()),
    rows: z.array(z.record(z.string(), z.unknown())),
  }),
  z.object({
    ok: z.literal(false),
    code: z.enum(['IMPORT_FILE_READ_ERROR']),
    message: z.string(),
  }),
])
export type ImportPreviewRowsResponse = z.infer<typeof importPreviewRowsResponseSchema>

// ── Sales (todo 19: quotes → sales orders → invoices → payments) ───────────
//
// Mirrors the sales tables: `sales_quotes`, `sales_orders`,
// `sales_invoices`, `sales_invoice_lines`, `payments_received`. All
// monetary columns are decimal-precise strings (TEXT in the DB). The
// response shapes project to camelCase JSON.

/**
 * Optional filters shared by the document list channels (quotes, orders,
 * invoices, POs, bills). All optional; an empty request keeps the old
 * behaviour.
 *   status      any-of document statuses
 *   from / to   document date range (unix seconds, inclusive) on
 *               coalesce(issuedAtUtc, createdAt)
 *   overdueOnly invoices / bills only: posted and past the due date
 *   search      contains-match on document number / party name / party code
 */
const docListFilterFields = {
  status: z.array(z.string().min(1).max(20)).max(10).optional(),
  from: z.number().int().nonnegative().optional(),
  to: z.number().int().nonnegative().optional(),
  overdueOnly: z.boolean().optional(),
  search: z.string().max(100).optional(),
}

/** Payment clearing account: '1100' Kas (cash) / '1110' Bank. */
/** Ledger code of a cash / bank account (1100 Kas, 1110 Bank, or one added later); main checks it is one. */
export const cashAccountCodeSchema = z.string().regex(/^\d{3,6}$/)
export type CashAccountCode = z.infer<typeof cashAccountCodeSchema>

export const salesQuoteStatusSchema = z.enum(['draft', 'sent', 'accepted', 'rejected', 'invoiced'])
export type SalesQuoteStatus = z.infer<typeof salesQuoteStatusSchema>

export const salesOrderStatusSchema = z.enum(['draft', 'confirmed', 'invoiced', 'cancelled'])
export type SalesOrderStatus = z.infer<typeof salesOrderStatusSchema>

export const salesInvoiceStatusSchema = z.enum(['draft', 'posted', 'paid', 'void'])
export type SalesInvoiceStatus = z.infer<typeof salesInvoiceStatusSchema>

/** Persisted quote / SO / PO line (server-side, totals computed in main). */
export const documentLineSchema = z.object({
  id: z.string().min(1),
  itemId: z.string().nullable(),
  description: z.string(),
  qty: z.string(),
  unitPrice: z.string(),
  taxRate: z.string(),
  /** The tax code used (design D5; present only when one was). */
  taxCodeId: z.string().optional(),
  lineTotal: z.string(),
})
export type DocumentLine = z.infer<typeof documentLineSchema>

/** Line input for quote / SO / PO create + update. */
export const documentLineInputSchema = z.object({
  /** On update: the stored line this one continues (receipts point at it). */
  id: z.string().min(1).optional(),
  itemId: z.string().min(1).optional(),
  description: z.string().max(500),
  qty: positiveDecimal(),
  unitPrice: nonNegativeDecimal(),
  taxRate: taxRateDecimal(),
  taxCodeId: taxCodeIdSchema,
})
export type DocumentLineInput = z.infer<typeof documentLineInputSchema>

export const salesQuoteSchema = z.object({
  id: z.string().min(1),
  documentNumber: z.string().nullable(),
  customerId: z.string().min(1),
  /** Customer display name (joined in main). */
  customerName: z.string().nullable().optional(),
  currencyCode: z.string().min(1),
  fxRateLockedAt: z.number().int().nonnegative().nullable(),
  subtotal: z.string(),
  taxAmount: z.string().optional(),
  /** True when the line prices include tax (design D5; only when true). */
  pricesIncludeTax: z.boolean().optional(),
  total: z.string(),
  /** Server-side lines (present on list responses). */
  lines: z.array(documentLineSchema).optional(),
  status: salesQuoteStatusSchema,
  issuedAtUtc: z.number().int().nonnegative().nullable(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
})
export type SalesQuote = z.infer<typeof salesQuoteSchema>

export const salesOrderSchema = z.object({
  id: z.string().min(1),
  documentNumber: z.string().nullable(),
  customerId: z.string().min(1),
  /** Customer display name (joined in main). */
  customerName: z.string().nullable().optional(),
  currencyCode: z.string().min(1),
  fxRateLockedAt: z.number().int().nonnegative().nullable(),
  subtotal: z.string(),
  taxAmount: z.string().optional(),
  /** True when the line prices include tax (design D5; only when true). */
  pricesIncludeTax: z.boolean().optional(),
  total: z.string(),
  /** Server-side lines (present on list responses). */
  lines: z.array(documentLineSchema).optional(),
  status: salesOrderStatusSchema,
  /** How far the delivery notes of an open order got; absent before the first. */
  progress: z
    .enum(['partly_delivered', 'delivered', 'partly_invoiced', 'services_left'])
    .optional(),
  issuedAtUtc: z.number().int().nonnegative().nullable(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
})
export type SalesOrder = z.infer<typeof salesOrderSchema>

export const salesInvoiceLineSchema = z.object({
  id: z.string().min(1),
  salesInvoiceId: z.string().min(1),
  itemId: z.string().min(1),
  qty: z.string(),
  unitPrice: z.string(),
  lineTotal: z.string(),
  taxRate: z.string(),
  /** The tax code used by the line (design D5; only set when one was). */
  taxCodeId: z.string().optional(),
  currencyCode: z.string().min(1),
  fxRateLockedAt: z.number().int().nonnegative().nullable(),
})
export type SalesInvoiceLine = z.infer<typeof salesInvoiceLineSchema>

export const salesInvoiceSchema = z.object({
  id: z.string().min(1),
  documentNumber: z.string().nullable(),
  customerId: z.string().min(1),
  /** Customer display name (joined in main). */
  customerName: z.string().nullable().optional(),
  salesOrderId: z.string().min(1).nullable(),
  salesQuoteId: z.string().min(1).nullable().optional(),
  /** The delivery note this invoice was made from (only set when one was). */
  deliveryOrderId: z.string().optional(),
  currencyCode: z.string().min(1),
  fxRateLockedAt: z.number().int().nonnegative().nullable(),
  fxRateLocked: z.string(),
  subtotal: z.string(),
  taxAmount: z.string(),
  /** True when line prices include the tax (design D5; only set when true). */
  pricesIncludeTax: z.boolean().optional(),
  total: z.string(),
  /** Σ live payments (document currency), computed in main. */
  amountPaid: z.string(),
  /** Σ posted credit notes applied to the invoice (document currency). */
  amountCredited: z.string().optional(),
  /** total − amountPaid − amountCredited, never negative (document currency). */
  balanceDue: z.string(),
  /** IDR (base) equivalents at the locked rate; computed in main. */
  totalBase: z.string().optional(),
  taxAmountBase: z.string().optional(),
  balanceDueBase: z.string().optional(),
  status: salesInvoiceStatusSchema,
  /** Document date (tanggal faktur). */
  issuedAtUtc: z.number().int().nonnegative().nullable().optional(),
  postedAtUtc: z.number().int().nonnegative().nullable(),
  dueAtUtc: z.number().int().nonnegative().nullable(),
  voidedAtUtc: z.number().int().nonnegative().nullable().optional(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
})
export type SalesInvoice = z.infer<typeof salesInvoiceSchema>

export const paymentReceivedSchema = z.object({
  id: z.string().min(1),
  customerId: z.string().min(1),
  currencyCode: z.string().min(1),
  amount: z.string(),
  amountBase: z.string().nullable().optional(),
  voidedAtUtc: z.number().int().nonnegative().nullable().optional(),
  appliedToInvoiceId: z.string().min(1),
  paidAtUtc: z.number().int().nonnegative(),
  method: z.string().nullable(),
  reference: z.string().nullable(),
  /** '1100' | '1110'; null on legacy rows (account derived from method). */
  cashAccountCode: z.string().nullable().optional(),
})
export type PaymentReceived = z.infer<typeof paymentReceivedSchema>

/** Shared error envelope for sales handlers. */
export const salesErrorSchema = z.object({
  ok: z.literal(false),
  code: z.enum([
    'SALES_INSUFFICIENT_STOCK',
    'SALES_OVERPAYMENT',
    'SALES_INVALID_STATUS_TRANSITION',
    'SALES_NOT_FOUND',
    'SALES_INVALID_INPUT',
    'SALES_INVOICE_NOT_POSTED',
    'SALES_INVOICE_VOIDED',
    'SALES_PERIOD_CLOSED',
    'SALES_FX_RATE_MISSING',
    'SALES_INVOICE_HAS_PAYMENTS',
    'SALES_INVOICE_HAS_CREDIT_NOTES',
    'SALES_NOT_DRAFT',
    'SALES_RETURN_QTY_EXCEEDED',
    'LOTS_NOT_TRACKED',
    'LOTS_NOT_ALLOWED',
    'LOTS_REQUIRED',
    'LOTS_QTY_MISMATCH',
    'LOTS_DUPLICATE',
    'SERIAL_QTY',
    'SERIAL_IN_STOCK',
    'LOT_DATE_MISMATCH',
    'LOT_NOT_FOUND',
    'LOT_INSUFFICIENT',
    'SERIALS_REQUIRED',
  ]),
  message: z.string(),
})
export type SalesError = z.infer<typeof salesErrorSchema>

export const salesListQuotesRequestSchema = z.object({
  limit: z.number().int().nonnegative().optional(),
  offset: z.number().int().nonnegative().optional(),
  customerId: z.string().min(1).optional(),
  ...docListFilterFields,
})
export type SalesListQuotesRequest = z.infer<typeof salesListQuotesRequestSchema>

export const salesListQuotesResponseSchema = z.object({
  ok: z.literal(true),
  quotes: z.array(salesQuoteSchema),
})
export type SalesListQuotesResponse = z.infer<typeof salesListQuotesResponseSchema>

export const salesCreateQuoteRequestSchema = z.object({
  customerId: z.string().min(1),
  currencyCode: z.string().min(1),
  /** Lines → totals computed in main (preferred). */
  lines: z.array(documentLineInputSchema).max(500).optional(),
  /** Legacy header-only totals; ignored when `lines` is given. */
  subtotal: nonNegativeDecimal().optional(),
  total: nonNegativeDecimal().optional(),
  fxRateLockedAt: z.number().int().nonnegative().optional(),
  pricesIncludeTax: pricesIncludeTaxSchema,
})
export type SalesCreateQuoteRequest = z.infer<typeof salesCreateQuoteRequestSchema>

export const salesCreateQuoteResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), quote: salesQuoteSchema }),
  salesErrorSchema,
])
export type SalesCreateQuoteResponse = z.infer<typeof salesCreateQuoteResponseSchema>

export const salesUpdateQuoteStatusRequestSchema = z.object({
  id: z.string().min(1),
  status: salesQuoteStatusSchema,
})
export type SalesUpdateQuoteStatusRequest = z.infer<typeof salesUpdateQuoteStatusRequestSchema>

export const salesUpdateQuoteStatusResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), quote: salesQuoteSchema }),
  salesErrorSchema,
])
export type SalesUpdateQuoteStatusResponse = z.infer<typeof salesUpdateQuoteStatusResponseSchema>

export const salesListOrdersRequestSchema = z.object({
  limit: z.number().int().nonnegative().optional(),
  offset: z.number().int().nonnegative().optional(),
  customerId: z.string().min(1).optional(),
  ...docListFilterFields,
})
export type SalesListOrdersRequest = z.infer<typeof salesListOrdersRequestSchema>

export const salesListOrdersResponseSchema = z.object({
  ok: z.literal(true),
  orders: z.array(salesOrderSchema),
})
export type SalesListOrdersResponse = z.infer<typeof salesListOrdersResponseSchema>

export const salesCreateOrderRequestSchema = z.object({
  customerId: z.string().min(1),
  currencyCode: z.string().min(1),
  /** Lines → totals computed in main (preferred). */
  lines: z.array(documentLineInputSchema).max(500).optional(),
  /** Legacy header-only totals; ignored when `lines` is given. */
  subtotal: nonNegativeDecimal().optional(),
  total: nonNegativeDecimal().optional(),
  fxRateLockedAt: z.number().int().nonnegative().optional(),
  pricesIncludeTax: pricesIncludeTaxSchema,
})
export type SalesCreateOrderRequest = z.infer<typeof salesCreateOrderRequestSchema>

export const salesCreateOrderResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), order: salesOrderSchema }),
  salesErrorSchema,
])
export type SalesCreateOrderResponse = z.infer<typeof salesCreateOrderResponseSchema>

export const salesUpdateOrderStatusRequestSchema = z.object({
  id: z.string().min(1),
  status: salesOrderStatusSchema,
})
export type SalesUpdateOrderStatusRequest = z.infer<typeof salesUpdateOrderStatusRequestSchema>

export const salesUpdateOrderStatusResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), order: salesOrderSchema }),
  salesErrorSchema,
])
export type SalesUpdateOrderStatusResponse = z.infer<typeof salesUpdateOrderStatusResponseSchema>

export const salesCreateInvoiceRequestSchema = z.object({
  customerId: z.string().min(1),
  currencyCode: z.string().min(1),
  salesOrderId: z.string().min(1).optional(),
  /** Accepted quote this invoice is raised from (quote → invoiced). */
  salesQuoteId: z.string().min(1).optional(),
  fxRateLocked: positiveDecimal().optional(),
  fxRateLockedAt: z.number().int().nonnegative().optional(),
  lines: z
    .array(
      z.object({
        itemId: z.string().min(1),
        qty: positiveDecimal(),
        unitPrice: nonNegativeDecimal(),
        taxRate: taxRateDecimal().optional(),
        taxCodeId: taxCodeIdSchema,
      })
    )
    .min(1)
    .max(500),
  /** Document date (default now). */
  issuedAtUtc: z.number().int().nonnegative().optional(),
  /** Default: issuedAtUtc + the customer's paymentTermsDays (null = 30). */
  dueAtUtc: z.number().int().nonnegative().optional(),
  pricesIncludeTax: pricesIncludeTaxSchema,
})
export type SalesCreateInvoiceRequest = z.infer<typeof salesCreateInvoiceRequestSchema>

export const salesCreateInvoiceResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), invoice: salesInvoiceSchema }),
  salesErrorSchema,
])
export type SalesCreateInvoiceResponse = z.infer<typeof salesCreateInvoiceResponseSchema>

export const salesListInvoicesRequestSchema = z.object({
  limit: z.number().int().nonnegative().optional(),
  offset: z.number().int().nonnegative().optional(),
  customerId: z.string().min(1).optional(),
  ...docListFilterFields,
})
export type SalesListInvoicesRequest = z.infer<typeof salesListInvoicesRequestSchema>

export const salesListInvoicesResponseSchema = z.object({
  ok: z.literal(true),
  invoices: z.array(salesInvoiceSchema),
})
export type SalesListInvoicesResponse = z.infer<typeof salesListInvoicesResponseSchema>

export const salesGetInvoiceRequestSchema = z.object({
  id: z.string().min(1),
})
export type SalesGetInvoiceRequest = z.infer<typeof salesGetInvoiceRequestSchema>

export const salesGetInvoiceResponseSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    invoice: salesInvoiceSchema,
    lines: z.array(salesInvoiceLineSchema),
  }),
  salesErrorSchema,
])
export type SalesGetInvoiceResponse = z.infer<typeof salesGetInvoiceResponseSchema>

export const salesPostInvoiceRequestSchema = z.object({
  invoiceId: z.string().min(1),
})
export type SalesPostInvoiceRequest = z.infer<typeof salesPostInvoiceRequestSchema>

export const salesPostInvoiceResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), invoice: salesInvoiceSchema }),
  salesErrorSchema,
])
export type SalesPostInvoiceResponse = z.infer<typeof salesPostInvoiceResponseSchema>

export const salesRecordPaymentRequestSchema = z.object({
  customerId: z.string().min(1),
  invoiceId: z.string().min(1),
  amount: positiveDecimal(),
  currencyCode: z.string().min(1),
  method: z.string().optional(),
  reference: z.string().optional(),
  /** Payment date (default now); period-locked; dates the GL entry. */
  paidAtUtc: z.number().int().nonnegative().optional(),
  /** Debit account; default derived from method. */
  cashAccountCode: cashAccountCodeSchema.optional(),
})
export type SalesRecordPaymentRequest = z.infer<typeof salesRecordPaymentRequestSchema>

export const salesRecordPaymentResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), payment: paymentReceivedSchema, invoice: salesInvoiceSchema }),
  salesErrorSchema,
])
export type SalesRecordPaymentResponse = z.infer<typeof salesRecordPaymentResponseSchema>

export const salesVoidInvoiceRequestSchema = z.object({
  invoiceId: z.string().min(1),
})
export type SalesVoidInvoiceRequest = z.infer<typeof salesVoidInvoiceRequestSchema>

export const salesVoidInvoiceResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), invoice: salesInvoiceSchema }),
  salesErrorSchema,
])
export type SalesVoidInvoiceResponse = z.infer<typeof salesVoidInvoiceResponseSchema>

export const salesGetAragingsRequestSchema = z.object({
  asOf: z.number().int().nonnegative().optional(),
})
export type SalesGetAragingsRequest = z.infer<typeof salesGetAragingsRequestSchema>

export const salesAragingsSchema = z.object({
  asOf: z.number().int().nonnegative(),
  /** Currency of every amount below (base currency, IDR). */
  baseCurrency: z.string().optional(),
  buckets: z.object({
    /** Not yet due. */
    current: z.string(),
    /** 1–30 days overdue. */
    b0_30: z.string(),
    b31_60: z.string(),
    b61_90: z.string(),
    b90Plus: z.string(),
  }),
  counts: z.object({
    current: z.number().int().nonnegative(),
    b0_30: z.number().int().nonnegative(),
    b31_60: z.number().int().nonnegative(),
    b61_90: z.number().int().nonnegative(),
    b90Plus: z.number().int().nonnegative(),
  }),
  total: z.string(),
})
export type SalesAragings = z.infer<typeof salesAragingsSchema>

export const salesGetAragingsResponseSchema = z.object({
  ok: z.literal(true),
  aging: salesAragingsSchema,
})
export type SalesGetAragingsResponse = z.infer<typeof salesGetAragingsResponseSchema>

export const salesGenerateInvoicePdfRequestSchema = z.object({
  invoiceId: z.string().min(1),
})
export type SalesGenerateInvoicePdfRequest = z.infer<typeof salesGenerateInvoicePdfRequestSchema>

export const salesGenerateInvoicePdfResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), path: z.string().min(1) }),
  z.object({ ok: z.literal(false), reason: z.string() }),
])
export type SalesGenerateInvoicePdfResponse = z.infer<typeof salesGenerateInvoicePdfResponseSchema>

// ── Purchasing (todo 20: POs → vendor bills → payments) ──────────────────
//
// Mirrors the purchasing tables: `purchase_orders`, `vendor_bills`,
// `vendor_bill_lines`, `payments_made`. All monetary columns are
// decimal-precise strings (TEXT in the DB). Response shapes project to
// camelCase JSON.

export const purchaseOrderStatusSchema = z.enum([
  'draft',
  'sent',
  'confirmed',
  'billed',
  'cancelled',
])
export type PurchaseOrderStatus = z.infer<typeof purchaseOrderStatusSchema>

export const vendorBillStatusSchema = z.enum(['draft', 'posted', 'paid', 'void'])
export type VendorBillStatus = z.infer<typeof vendorBillStatusSchema>

export const purchaseOrderSchema = z.object({
  id: z.string().min(1),
  documentNumber: z.string().nullable(),
  supplierId: z.string().min(1),
  /** Supplier display name (joined in main). */
  supplierName: z.string().nullable().optional(),
  currencyCode: z.string().min(1),
  fxRateLockedAt: z.number().int().nonnegative().nullable(),
  subtotal: z.string(),
  taxAmount: z.string().optional(),
  /** True when the line prices include tax (design D5; only when true). */
  pricesIncludeTax: z.boolean().optional(),
  total: z.string(),
  /** Server-side lines (present on list responses). */
  lines: z.array(documentLineSchema).optional(),
  status: purchaseOrderStatusSchema,
  /** How far the goods receipts of an open order got; absent before the first. */
  progress: z.enum(['partly_received', 'received', 'partly_billed', 'services_left']).optional(),
  issuedAtUtc: z.number().int().nonnegative().nullable(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
})
export type PurchaseOrder = z.infer<typeof purchaseOrderSchema>

export const vendorBillLineSchema = z.object({
  id: z.string().min(1),
  vendorBillId: z.string().min(1),
  itemId: z.string().min(1),
  qty: z.string(),
  unitCost: z.string(),
  lineTotal: z.string(),
  taxRate: z.string(),
  /** The tax code used (design D5; present only when one was). */
  taxCodeId: z.string().optional(),
  currencyCode: z.string().min(1),
  fxRateLockedAt: z.number().int().nonnegative().nullable(),
})
export type VendorBillLine = z.infer<typeof vendorBillLineSchema>

export const vendorBillSchema = z.object({
  id: z.string().min(1),
  documentNumber: z.string().nullable(),
  supplierId: z.string().min(1),
  /** Supplier display name (joined in main). */
  supplierName: z.string().nullable().optional(),
  purchaseOrderId: z.string().min(1).nullable(),
  /** The goods receipt this bill was made from (only set when one was). */
  goodsReceiptId: z.string().optional(),
  currencyCode: z.string().min(1),
  fxRateLockedAt: z.number().int().nonnegative().nullable(),
  fxRateLocked: z.string(),
  subtotal: z.string(),
  taxAmount: z.string(),
  /** True when the line prices include tax (design D5; only when true). */
  pricesIncludeTax: z.boolean().optional(),
  total: z.string(),
  /** Σ live payments (bill currency), computed in main. */
  amountPaid: z.string(),
  /** Σ posted debit notes (retur pembelian) applied to the bill. */
  amountDebited: z.string().optional(),
  /** total − amountPaid − amountDebited, never negative (bill currency). */
  balanceDue: z.string(),
  /** IDR (base) equivalents at the locked rate; computed in main. */
  totalBase: z.string().optional(),
  taxAmountBase: z.string().optional(),
  balanceDueBase: z.string().optional(),
  status: vendorBillStatusSchema,
  /** Bill date (tanggal tagihan). */
  issuedAtUtc: z.number().int().nonnegative().nullable().optional(),
  postedAtUtc: z.number().int().nonnegative().nullable(),
  dueAtUtc: z.number().int().nonnegative().nullable(),
  voidedAtUtc: z.number().int().nonnegative().nullable().optional(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
})
export type VendorBill = z.infer<typeof vendorBillSchema>

export const paymentMadeSchema = z.object({
  id: z.string().min(1),
  supplierId: z.string().min(1),
  currencyCode: z.string().min(1),
  amount: z.string(),
  amountBase: z.string().nullable().optional(),
  voidedAtUtc: z.number().int().nonnegative().nullable().optional(),
  appliedToBillId: z.string().min(1),
  paidAtUtc: z.number().int().nonnegative(),
  method: z.string().nullable(),
  reference: z.string().nullable(),
  /** '1100' | '1110'; null on legacy rows (account derived from method). */
  cashAccountCode: z.string().nullable().optional(),
})
export type PaymentMade = z.infer<typeof paymentMadeSchema>

/** Shared error envelope for purchasing handlers. */
export const purchasingErrorSchema = z.object({
  ok: z.literal(false),
  code: z.enum([
    'PURCHASING_OVERPAYMENT',
    'PURCHASING_INVALID_STATUS_TRANSITION',
    'PURCHASING_NOT_FOUND',
    'PURCHASING_INVALID_INPUT',
    'PURCHASING_BILL_NOT_POSTED',
    'PURCHASING_BILL_VOIDED',
    'PURCHASING_PERIOD_CLOSED',
    'PURCHASING_FX_RATE_MISSING',
    'PURCHASING_BILL_HAS_PAYMENTS',
    'PURCHASING_BILL_HAS_DEBIT_NOTES',
    'PURCHASING_NOT_DRAFT',
    'PURCHASING_RETURN_QTY_EXCEEDED',
    'PURCHASING_INSUFFICIENT_STOCK',
    'LOTS_NOT_TRACKED',
    'LOTS_NOT_ALLOWED',
    'LOTS_REQUIRED',
    'LOTS_QTY_MISMATCH',
    'LOTS_DUPLICATE',
    'SERIAL_QTY',
    'SERIAL_IN_STOCK',
    'LOT_DATE_MISMATCH',
    'LOT_NOT_FOUND',
    'LOT_INSUFFICIENT',
    'SERIALS_REQUIRED',
  ]),
  message: z.string(),
})
export type PurchasingError = z.infer<typeof purchasingErrorSchema>

export const purchasingListPurchaseOrdersRequestSchema = z.object({
  limit: z.number().int().nonnegative().optional(),
  offset: z.number().int().nonnegative().optional(),
  supplierId: z.string().min(1).optional(),
  ...docListFilterFields,
})
export type PurchasingListPurchaseOrdersRequest = z.infer<
  typeof purchasingListPurchaseOrdersRequestSchema
>

export const purchasingListPurchaseOrdersResponseSchema = z.object({
  ok: z.literal(true),
  purchaseOrders: z.array(purchaseOrderSchema),
})
export type PurchasingListPurchaseOrdersResponse = z.infer<
  typeof purchasingListPurchaseOrdersResponseSchema
>

export const purchasingCreatePurchaseOrderRequestSchema = z.object({
  supplierId: z.string().min(1),
  currencyCode: z.string().min(1),
  /** Document date in seconds since epoch (UTC). Drives document numbering; defaults to now. */
  issuedAtUtc: z.number().int().nonnegative().optional(),
  /** Lines → totals computed in main (preferred). */
  lines: z.array(documentLineInputSchema).max(500).optional(),
  /** Legacy header-only totals; ignored when `lines` is given. */
  subtotal: nonNegativeDecimal().optional(),
  total: nonNegativeDecimal().optional(),
  fxRateLockedAt: z.number().int().nonnegative().optional(),
  pricesIncludeTax: pricesIncludeTaxSchema,
})
export type PurchasingCreatePurchaseOrderRequest = z.infer<
  typeof purchasingCreatePurchaseOrderRequestSchema
>

export const purchasingCreatePurchaseOrderResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), purchaseOrder: purchaseOrderSchema }),
  purchasingErrorSchema,
])
export type PurchasingCreatePurchaseOrderResponse = z.infer<
  typeof purchasingCreatePurchaseOrderResponseSchema
>

export const purchasingUpdatePurchaseOrderStatusRequestSchema = z.object({
  id: z.string().min(1),
  status: purchaseOrderStatusSchema,
})
export type PurchasingUpdatePurchaseOrderStatusRequest = z.infer<
  typeof purchasingUpdatePurchaseOrderStatusRequestSchema
>

export const purchasingUpdatePurchaseOrderStatusResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), purchaseOrder: purchaseOrderSchema }),
  purchasingErrorSchema,
])
export type PurchasingUpdatePurchaseOrderStatusResponse = z.infer<
  typeof purchasingUpdatePurchaseOrderStatusResponseSchema
>

export const purchasingUpdatePurchaseOrderRequestSchema = z.object({
  id: z.string().min(1),
  supplierId: z.string().min(1).optional(),
  currencyCode: z.string().min(1).optional(),
  /** Document date in seconds since epoch (UTC); DRAFT only. */
  issuedAtUtc: z.number().int().nonnegative().optional(),
  /** Replaces the stored lines; totals recomputed in main. */
  lines: z.array(documentLineInputSchema).max(500).optional(),
  subtotal: nonNegativeDecimal().optional(),
  total: nonNegativeDecimal().optional(),
  pricesIncludeTax: pricesIncludeTaxSchema,
})
export type PurchasingUpdatePurchaseOrderRequest = z.infer<
  typeof purchasingUpdatePurchaseOrderRequestSchema
>

export const purchasingUpdatePurchaseOrderResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), purchaseOrder: purchaseOrderSchema }),
  purchasingErrorSchema,
])
export type PurchasingUpdatePurchaseOrderResponse = z.infer<
  typeof purchasingUpdatePurchaseOrderResponseSchema
>

export const purchasingDeletePurchaseOrderRequestSchema = z.object({
  id: z.string().min(1),
})
export type PurchasingDeletePurchaseOrderRequest = z.infer<
  typeof purchasingDeletePurchaseOrderRequestSchema
>

export const purchasingDeletePurchaseOrderResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true) }),
  purchasingErrorSchema,
])
export type PurchasingDeletePurchaseOrderResponse = z.infer<
  typeof purchasingDeletePurchaseOrderResponseSchema
>

export const purchasingCreateVendorBillRequestSchema = z.object({
  supplierId: z.string().min(1),
  currencyCode: z.string().min(1),
  purchaseOrderId: z.string().min(1).optional(),
  fxRateLocked: positiveDecimal().optional(),
  fxRateLockedAt: z.number().int().nonnegative().optional(),
  lines: z
    .array(
      z.object({
        itemId: z.string().min(1),
        qty: positiveDecimal(),
        unitCost: nonNegativeDecimal(),
        taxRate: taxRateDecimal().optional(),
        taxCodeId: taxCodeIdSchema,
      })
    )
    .min(1)
    .max(500),
  /** Bill date (default now). */
  issuedAtUtc: z.number().int().nonnegative().optional(),
  /** Default: issuedAtUtc + the supplier's paymentTermsDays (null = 30). */
  dueAtUtc: z.number().int().nonnegative().optional(),
  pricesIncludeTax: pricesIncludeTaxSchema,
})
export type PurchasingCreateVendorBillRequest = z.infer<
  typeof purchasingCreateVendorBillRequestSchema
>

export const purchasingCreateVendorBillResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), vendorBill: vendorBillSchema }),
  purchasingErrorSchema,
])
export type PurchasingCreateVendorBillResponse = z.infer<
  typeof purchasingCreateVendorBillResponseSchema
>

export const purchasingListVendorBillsRequestSchema = z.object({
  limit: z.number().int().nonnegative().optional(),
  offset: z.number().int().nonnegative().optional(),
  supplierId: z.string().min(1).optional(),
  ...docListFilterFields,
})
export type PurchasingListVendorBillsRequest = z.infer<
  typeof purchasingListVendorBillsRequestSchema
>

export const purchasingListVendorBillsResponseSchema = z.object({
  ok: z.literal(true),
  vendorBills: z.array(vendorBillSchema),
})
export type PurchasingListVendorBillsResponse = z.infer<
  typeof purchasingListVendorBillsResponseSchema
>

export const purchasingGetVendorBillRequestSchema = z.object({
  id: z.string().min(1),
})
export type PurchasingGetVendorBillRequest = z.infer<typeof purchasingGetVendorBillRequestSchema>

export const purchasingGetVendorBillResponseSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    vendorBill: vendorBillSchema,
    lines: z.array(vendorBillLineSchema),
  }),
  purchasingErrorSchema,
])
export type PurchasingGetVendorBillResponse = z.infer<typeof purchasingGetVendorBillResponseSchema>

export const purchasingPostVendorBillRequestSchema = z.object({
  billId: z.string().min(1),
})
export type PurchasingPostVendorBillRequest = z.infer<typeof purchasingPostVendorBillRequestSchema>

export const purchasingPostVendorBillResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), vendorBill: vendorBillSchema }),
  purchasingErrorSchema,
])
export type PurchasingPostVendorBillResponse = z.infer<
  typeof purchasingPostVendorBillResponseSchema
>

export const purchasingRecordPaymentMadeRequestSchema = z.object({
  supplierId: z.string().min(1),
  billId: z.string().min(1),
  amount: positiveDecimal(),
  currencyCode: z.string().min(1),
  method: z.string().optional(),
  reference: z.string().optional(),
  /** Payment date (default now); period-locked; dates the GL entry. */
  paidAtUtc: z.number().int().nonnegative().optional(),
  /** Credit account; default derived from method. */
  cashAccountCode: cashAccountCodeSchema.optional(),
})
export type PurchasingRecordPaymentMadeRequest = z.infer<
  typeof purchasingRecordPaymentMadeRequestSchema
>

export const purchasingRecordPaymentMadeResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), payment: paymentMadeSchema, vendorBill: vendorBillSchema }),
  purchasingErrorSchema,
])
export type PurchasingRecordPaymentMadeResponse = z.infer<
  typeof purchasingRecordPaymentMadeResponseSchema
>

export const purchasingVoidVendorBillRequestSchema = z.object({
  billId: z.string().min(1),
})
export type PurchasingVoidVendorBillRequest = z.infer<typeof purchasingVoidVendorBillRequestSchema>

export const purchasingVoidVendorBillResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), vendorBill: vendorBillSchema }),
  purchasingErrorSchema,
])
export type PurchasingVoidVendorBillResponse = z.infer<
  typeof purchasingVoidVendorBillResponseSchema
>

export const purchasingGetApagingsRequestSchema = z.object({
  asOf: z.number().int().nonnegative().optional(),
})
export type PurchasingGetApagingsRequest = z.infer<typeof purchasingGetApagingsRequestSchema>

export const purchasingApagingsSchema = z.object({
  asOf: z.number().int().nonnegative(),
  /** Currency of every amount below (base currency, IDR). */
  baseCurrency: z.string().optional(),
  buckets: z.object({
    /** Not yet due. */
    current: z.string(),
    /** 1–30 days overdue. */
    b0_30: z.string(),
    b31_60: z.string(),
    b61_90: z.string(),
    b90Plus: z.string(),
  }),
  counts: z.object({
    current: z.number().int().nonnegative(),
    b0_30: z.number().int().nonnegative(),
    b31_60: z.number().int().nonnegative(),
    b61_90: z.number().int().nonnegative(),
    b90Plus: z.number().int().nonnegative(),
  }),
  total: z.string(),
})
export type PurchasingApagings = z.infer<typeof purchasingApagingsSchema>

export const purchasingGetApagingsResponseSchema = z.object({
  ok: z.literal(true),
  aging: purchasingApagingsSchema,
})
export type PurchasingGetApagingsResponse = z.infer<typeof purchasingGetApagingsResponseSchema>

export const purchasingGenerateBillPdfRequestSchema = z.object({
  billId: z.string().min(1),
})
export type PurchasingGenerateBillPdfRequest = z.infer<
  typeof purchasingGenerateBillPdfRequestSchema
>

export const purchasingGenerateBillPdfResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), path: z.string().min(1) }),
  z.object({ ok: z.literal(false), reason: z.string() }),
])
export type PurchasingGenerateBillPdfResponse = z.infer<
  typeof purchasingGenerateBillPdfResponseSchema
>

// ── Accounting (todo 22: chart of accounts + journal entries + AR/AP aging) ──
//
// Mirrors the accounting tables: `chart_of_accounts`, `journal_entries`,
// `journal_entry_lines`. All monetary columns are decimal-precise
// strings (TEXT in the DB) — see `src/main/fx/rates.ts#toDecimal` for
// the canonical 4-dp projection. Response shapes project to camelCase
// JSON.
//
// KEystone invariant: every `accounting:postJournalEntry` request
// MUST contain lines where Σdebit === Σcredit per currency. The
// service layer enforces this BEFORE any insert runs; a violation
// throws `ACCOUNTING_UNBALANCED_JOURNAL` and persists nothing. This
// is the keystone of accounting correctness; the IPC channel exists
// so the admin can post manual journal entries from the UI.

export const accountTypeSchema = z.enum(['asset', 'liability', 'equity', 'revenue', 'expense'])
export type AccountType = z.infer<typeof accountTypeSchema>

export const accountSchema = z.object({
  id: z.string().min(1),
  code: z.string().min(1),
  name: z.string().min(1),
  type: accountTypeSchema,
  parentId: z.string().nullable(),
  isActive: z.boolean(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
})
export type Account = z.infer<typeof accountSchema>

export const journalLineSchema = z.object({
  id: z.string().min(1),
  journalEntryId: z.string().min(1),
  accountId: z.string().min(1),
  debit: z.string(),
  credit: z.string(),
  currencyCode: z.string().min(1),
  fxRateLocked: z.string(),
  /** Document currency / amount before conversion (system entries). */
  originalCurrencyCode: z.string().nullable().optional(),
  originalAmount: z.string().nullable().optional(),
  createdAt: z.number().int().nonnegative(),
})
export type JournalLine = z.infer<typeof journalLineSchema>

export const journalEntrySchema = z.object({
  id: z.string().min(1),
  tsUtc: z.number().int().nonnegative(),
  memo: z.string(),
  refType: z.string().nullable(),
  refId: z.string().nullable(),
  /** Resolved document kind (e.g. 'sales_invoice'); null when unresolved. */
  linkType: z.string().nullable().optional(),
  /** Resolved document id; null when unresolved. */
  linkId: z.string().nullable().optional(),
  /** Resolved document number for display; null when unresolved. */
  documentNumber: z.string().nullable().optional(),
  postedByUserId: z.string().nullable(),
  createdAt: z.number().int().nonnegative(),
  lines: z.array(journalLineSchema),
})
export type JournalEntry = z.infer<typeof journalEntrySchema>

export const agingBucketsSchema = z.object({
  /** Not yet due. */
  current: z.string(),
  /** 1–30 days overdue. */
  b0_30: z.string(),
  b31_60: z.string(),
  b61_90: z.string(),
  b90Plus: z.string(),
})
export type AgingBuckets = z.infer<typeof agingBucketsSchema>

export const agingReportSchema = z.object({
  asOf: z.number().int().nonnegative(),
  baseCurrency: z.string().optional(),
  buckets: agingBucketsSchema,
  counts: z.object({
    current: z.number().int().nonnegative(),
    b0_30: z.number().int().nonnegative(),
    b31_60: z.number().int().nonnegative(),
    b61_90: z.number().int().nonnegative(),
    b90Plus: z.number().int().nonnegative(),
  }),
  total: z.string(),
})
export type AgingReport = z.infer<typeof agingReportSchema>

/** Shared error envelope for accounting handlers. */
export const accountingErrorSchema = z.object({
  ok: z.literal(false),
  code: z.enum([
    'ACCOUNTING_ACCOUNT_CODE_EXISTS',
    'ACCOUNTING_ACCOUNT_NOT_FOUND',
    'ACCOUNTING_ACCOUNT_INACTIVE',
    'ACCOUNTING_UNBALANCED_JOURNAL',
    'ACCOUNTING_LINE_MUST_BE_SINGLE_SIDED',
    'ACCOUNTING_INVALID_ACCOUNT_TYPE',
    'ACCOUNTING_INVALID_INPUT',
    'ACCOUNTING_PERIOD_CLOSED',
    'ACCOUNTING_ENTRY_IMMUTABLE',
    'ACCOUNTING_SYSTEM_REF_TYPE',
  ]),
  message: z.string(),
})
export type AccountingError = z.infer<typeof accountingErrorSchema>

export const accountingListAccountsRequestSchema = z.object({
  includeInactive: z.boolean().optional(),
  limit: z.number().int().nonnegative().optional(),
  offset: z.number().int().nonnegative().optional(),
})
export type AccountingListAccountsRequest = z.infer<typeof accountingListAccountsRequestSchema>

export const accountingListAccountsResponseSchema = z.object({
  ok: z.literal(true),
  accounts: z.array(accountSchema),
})
export type AccountingListAccountsResponse = z.infer<typeof accountingListAccountsResponseSchema>

export const accountingCreateAccountRequestSchema = z.object({
  code: z.string().min(1),
  name: z.string().min(1),
  type: z.string().min(1),
  parentId: z.string().min(1).optional(),
})
export type AccountingCreateAccountRequest = z.infer<typeof accountingCreateAccountRequestSchema>

export const accountingCreateAccountResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), account: accountSchema }),
  accountingErrorSchema,
])
export type AccountingCreateAccountResponse = z.infer<typeof accountingCreateAccountResponseSchema>

export const accountingUpdateAccountRequestSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1).optional(),
  type: z.string().min(1).optional(),
  parentId: z.string().min(1).nullable().optional(),
})
export type AccountingUpdateAccountRequest = z.infer<typeof accountingUpdateAccountRequestSchema>

export const accountingUpdateAccountResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), account: accountSchema }),
  accountingErrorSchema,
])
export type AccountingUpdateAccountResponse = z.infer<typeof accountingUpdateAccountResponseSchema>

export const accountingDeactivateAccountRequestSchema = z.object({
  id: z.string().min(1),
})
export type AccountingDeactivateAccountRequest = z.infer<
  typeof accountingDeactivateAccountRequestSchema
>

export const accountingDeactivateAccountResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true) }),
  accountingErrorSchema,
])
export type AccountingDeactivateAccountResponse = z.infer<
  typeof accountingDeactivateAccountResponseSchema
>

export const accountingPostJournalEntryRequestSchema = z.object({
  tsUtc: z.number().int().nonnegative(),
  memo: z.string().min(1),
  refType: z.string().min(1).optional(),
  refId: z.string().min(1).optional(),
  lines: z
    .array(
      z.object({
        accountId: z.string().min(1),
        debit: nonNegativeDecimal(),
        credit: nonNegativeDecimal(),
        currencyCode: z.string().min(1),
        fxRateLocked: positiveDecimal().optional(),
      })
    )
    .min(2)
    .max(500),
})
export type AccountingPostJournalEntryRequest = z.infer<
  typeof accountingPostJournalEntryRequestSchema
>

export const accountingPostJournalEntryResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), entry: journalEntrySchema }),
  accountingErrorSchema,
])
export type AccountingPostJournalEntryResponse = z.infer<
  typeof accountingPostJournalEntryResponseSchema
>

export const accountingUpdateJournalEntryRequestSchema = z.object({
  id: z.string().min(1),
  memo: z.string().min(1),
  tsUtc: z.number().int().nonnegative().optional(),
  lines: z
    .array(
      z.object({
        accountId: z.string().min(1),
        debit: nonNegativeDecimal(),
        credit: nonNegativeDecimal(),
        currencyCode: z.string().min(1),
        fxRateLocked: positiveDecimal().optional(),
      })
    )
    .min(2)
    .max(500),
})
export type AccountingUpdateJournalEntryRequest = z.infer<
  typeof accountingUpdateJournalEntryRequestSchema
>

export const accountingUpdateJournalEntryResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), entry: journalEntrySchema }),
  accountingErrorSchema,
])
export type AccountingUpdateJournalEntryResponse = z.infer<
  typeof accountingUpdateJournalEntryResponseSchema
>

export const accountingListJournalEntriesRequestSchema = z.object({
  limit: z.number().int().nonnegative().optional(),
  offset: z.number().int().nonnegative().optional(),
  accountId: z.string().min(1).optional(),
  /**
   * Only the entries of one document (its postings, void reversal and
   * applied payments). When set, limit/offset/accountId are ignored.
   */
  document: z
    .object({
      docType: z.enum(['sales_invoice', 'vendor_bill']),
      docId: z.string().min(1),
    })
    .optional(),
})
export type AccountingListJournalEntriesRequest = z.infer<
  typeof accountingListJournalEntriesRequestSchema
>

export const accountingListJournalEntriesResponseSchema = z.object({
  ok: z.literal(true),
  entries: z.array(journalEntrySchema),
})
export type AccountingListJournalEntriesResponse = z.infer<
  typeof accountingListJournalEntriesResponseSchema
>

export const accountingGetJournalEntryRequestSchema = z.object({
  id: z.string().min(1),
})
export type AccountingGetJournalEntryRequest = z.infer<
  typeof accountingGetJournalEntryRequestSchema
>

export const accountingGetJournalEntryResponseSchema = z.object({
  ok: z.literal(true),
  entry: journalEntrySchema.nullable(),
})
export type AccountingGetJournalEntryResponse = z.infer<
  typeof accountingGetJournalEntryResponseSchema
>

export const accountingGetAccountBalanceRequestSchema = z.object({
  accountId: z.string().min(1),
  asOf: z.number().int().nonnegative(),
})
export type AccountingGetAccountBalanceRequest = z.infer<
  typeof accountingGetAccountBalanceRequestSchema
>

export const accountingGetAccountBalanceResponseSchema = z.object({
  ok: z.literal(true),
  balance: z.string(),
})
export type AccountingGetAccountBalanceResponse = z.infer<
  typeof accountingGetAccountBalanceResponseSchema
>

export const accountingGetAragingsRequestSchema = z.object({
  asOf: z.number().int().nonnegative(),
})
export type AccountingGetAragingsRequest = z.infer<typeof accountingGetAragingsRequestSchema>

export const accountingGetAragingsResponseSchema = z.object({
  ok: z.literal(true),
  aging: agingReportSchema,
})
export type AccountingGetAragingsResponse = z.infer<typeof accountingGetAragingsResponseSchema>

export const accountingGetApagingsRequestSchema = z.object({
  asOf: z.number().int().nonnegative(),
})
export type AccountingGetApagingsRequest = z.infer<typeof accountingGetApagingsRequestSchema>

export const accountingGetApagingsResponseSchema = z.object({
  ok: z.literal(true),
  aging: agingReportSchema,
})
export type AccountingGetApagingsResponse = z.infer<typeof accountingGetApagingsResponseSchema>

// ── Business additions (remediation): documents, payments, ledger, sequences ──
//
//   sales:getQuote / sales:getOrder / purchasing:getPurchaseOrder
//       header + server-side lines.
//   sales:voidPayment / purchasing:voidPaymentMade
//       reverse a payment (reversing GL entry; paid → posted). Required
//       before an invoice / bill with payments can be voided.
//   accounting:getTrialBalance
//       main-side trial balance (decimal.js, every line, base currency).
//   accounting:closePeriod (admin) / accounting:getClosedPeriod
//       period lock: no journal / document write dated on or before
//       `closedThroughDate` ('YYYY-MM-DD', UTC day; null = open).
//   sequences:list / sequences:update (admin) / sequences:peek
//       document-number + master-code sequences (main allocates).

export const salesGetQuoteRequestSchema = z.object({ id: z.string().min(1) })
export type SalesGetQuoteRequest = z.infer<typeof salesGetQuoteRequestSchema>
export const salesGetQuoteResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), quote: salesQuoteSchema, lines: z.array(documentLineSchema) }),
  salesErrorSchema,
])
export type SalesGetQuoteResponse = z.infer<typeof salesGetQuoteResponseSchema>

export const salesGetOrderRequestSchema = z.object({ id: z.string().min(1) })
export type SalesGetOrderRequest = z.infer<typeof salesGetOrderRequestSchema>
export const salesGetOrderResponseSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    order: salesOrderSchema,
    lines: z.array(documentLineSchema),
    /** With `progress: 'services_left'`: the services no invoice has yet. */
    openServiceLines: z.array(documentLineSchema).optional(),
  }),
  salesErrorSchema,
])
export type SalesGetOrderResponse = z.infer<typeof salesGetOrderResponseSchema>

export const salesVoidPaymentRequestSchema = z.object({ paymentId: z.string().min(1) })
export type SalesVoidPaymentRequest = z.infer<typeof salesVoidPaymentRequestSchema>
export const salesVoidPaymentResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), payment: paymentReceivedSchema, invoice: salesInvoiceSchema }),
  salesErrorSchema,
])
export type SalesVoidPaymentResponse = z.infer<typeof salesVoidPaymentResponseSchema>

/** `sales:listInvoicePayments` — every payment applied to an invoice (incl. voided). */
export const salesListInvoicePaymentsRequestSchema = z.object({ invoiceId: z.string().min(1) })
export type SalesListInvoicePaymentsRequest = z.infer<typeof salesListInvoicePaymentsRequestSchema>
export const salesListInvoicePaymentsResponseSchema = z.object({
  ok: z.literal(true),
  payments: z.array(paymentReceivedSchema),
})
export type SalesListInvoicePaymentsResponse = z.infer<
  typeof salesListInvoicePaymentsResponseSchema
>

export const purchasingGetPurchaseOrderRequestSchema = z.object({ id: z.string().min(1) })
export type PurchasingGetPurchaseOrderRequest = z.infer<
  typeof purchasingGetPurchaseOrderRequestSchema
>
export const purchasingGetPurchaseOrderResponseSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    purchaseOrder: purchaseOrderSchema,
    lines: z.array(documentLineSchema),
    /** With `progress: 'services_left'`: the services no bill has yet. */
    openServiceLines: z.array(documentLineSchema).optional(),
  }),
  purchasingErrorSchema,
])
export type PurchasingGetPurchaseOrderResponse = z.infer<
  typeof purchasingGetPurchaseOrderResponseSchema
>

export const purchasingVoidPaymentMadeRequestSchema = z.object({ paymentId: z.string().min(1) })
export type PurchasingVoidPaymentMadeRequest = z.infer<
  typeof purchasingVoidPaymentMadeRequestSchema
>
export const purchasingVoidPaymentMadeResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), payment: paymentMadeSchema, vendorBill: vendorBillSchema }),
  purchasingErrorSchema,
])
export type PurchasingVoidPaymentMadeResponse = z.infer<
  typeof purchasingVoidPaymentMadeResponseSchema
>

/** `purchasing:listBillPayments` — every payment applied to a bill (incl. voided). */
export const purchasingListBillPaymentsRequestSchema = z.object({ billId: z.string().min(1) })
export type PurchasingListBillPaymentsRequest = z.infer<
  typeof purchasingListBillPaymentsRequestSchema
>
export const purchasingListBillPaymentsResponseSchema = z.object({
  ok: z.literal(true),
  payments: z.array(paymentMadeSchema),
})
export type PurchasingListBillPaymentsResponse = z.infer<
  typeof purchasingListBillPaymentsResponseSchema
>

export const accountingGetTrialBalanceRequestSchema = z.object({
  asOf: z.number().int().nonnegative().optional(),
})
export type AccountingGetTrialBalanceRequest = z.infer<
  typeof accountingGetTrialBalanceRequestSchema
>
export const trialBalanceRowSchema = z.object({
  accountId: z.string().min(1),
  code: z.string(),
  name: z.string(),
  type: accountTypeSchema,
  isActive: z.boolean(),
  debit: z.string(),
  credit: z.string(),
  balance: z.string(),
})
export type TrialBalanceRow = z.infer<typeof trialBalanceRowSchema>
export const accountingGetTrialBalanceResponseSchema = z.object({
  ok: z.literal(true),
  asOf: z.number().int().nonnegative(),
  baseCurrency: z.string(),
  rows: z.array(trialBalanceRowSchema),
  totalDebit: z.string(),
  totalCredit: z.string(),
  isBalanced: z.boolean(),
})
export type AccountingGetTrialBalanceResponse = z.infer<
  typeof accountingGetTrialBalanceResponseSchema
>

export const accountingClosePeriodRequestSchema = z.object({
  closedThroughDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullable(),
})
export type AccountingClosePeriodRequest = z.infer<typeof accountingClosePeriodRequestSchema>
export const accountingClosePeriodResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), closedThroughDate: z.string().nullable() }),
  accountingErrorSchema,
])
export type AccountingClosePeriodResponse = z.infer<typeof accountingClosePeriodResponseSchema>

export const accountingGetClosedPeriodRequestSchema = z.object({})
export type AccountingGetClosedPeriodRequest = z.infer<
  typeof accountingGetClosedPeriodRequestSchema
>
export const accountingGetClosedPeriodResponseSchema = z.object({
  ok: z.literal(true),
  closedThroughDate: z.string().nullable(),
})
export type AccountingGetClosedPeriodResponse = z.infer<
  typeof accountingGetClosedPeriodResponseSchema
>

export const sequenceTypeSchema = z.enum([
  'sales_invoice',
  'sales_order',
  'sales_quote',
  'purchase_order',
  'vendor_bill',
  'customer',
  'supplier',
  'inventory_item',
  'journal_entry',
  'sales_credit_note',
  'purchase_debit_note',
  'stock_adjustment',
  'stock_transfer',
  'delivery_order',
  'goods_receipt',
  'purchase_request',
  'work_order',
])
export const sequenceResetPolicySchema = z.enum(['never', 'yearly', 'monthly'])

export const sequencesListRequestSchema = z.object({})
export type SequencesListRequest = z.infer<typeof sequencesListRequestSchema>
export const sequencesListResponseSchema = z.object({
  ok: z.literal(true),
  sequences: z.array(
    z.object({
      type: sequenceTypeSchema,
      pattern: z.string(),
      nextNumber: z.number().int().positive(),
      resetPolicy: sequenceResetPolicySchema,
      preview: z.string(),
    })
  ),
})
export type SequencesListResponse = z.infer<typeof sequencesListResponseSchema>

export const sequencesUpdateRequestSchema = z.object({
  type: sequenceTypeSchema,
  pattern: z.string().min(1).max(60),
  nextNumber: z.number().int().positive().max(1_000_000_000),
  resetPolicy: sequenceResetPolicySchema,
})
export type SequencesUpdateRequest = z.infer<typeof sequencesUpdateRequestSchema>
export const sequencesUpdateResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true) }),
  z.object({ ok: z.literal(false), reason: z.string() }),
])
export type SequencesUpdateResponse = z.infer<typeof sequencesUpdateResponseSchema>

export const sequencesPeekRequestSchema = z.object({ type: sequenceTypeSchema })
export type SequencesPeekRequest = z.infer<typeof sequencesPeekRequestSchema>
export const sequencesPeekResponseSchema = z.object({ ok: z.literal(true), code: z.string() })
export type SequencesPeekResponse = z.infer<typeof sequencesPeekResponseSchema>

// ── Reports (todo 23: inline CSV + PDF export toolbar) ──────────────────────
//
// The ReportToolbar renderer component serializes a list page's CURRENT
// visible rows + column headers into a printable HTML string, then asks
// main to render it via `webContents.printToPDF`. Main owns printToPDF
// because it is a main-process-only API.
//
// CSV export is purely client-side (Blob download) — only the PDF path
// needs IPC.
//
// Failure envelope is a discriminated union. The renderer maps each
// failure reason to a stable i18n message; adding a new reason is a
// breaking change for any UI that switches on the literal.

/**
 * `reports:toPdf` — request body.
 *
 * `html` is a self-contained printable HTML document built by the
 * renderer (it owns the row filtering + column labels). `filename` is
 * the basename (no extension) main should use when writing the PDF
 * (and the fallback HTML). Both are bounded so a runaway payload
 * can't blow the renderer→main pipe.
 */
export const reportsToPdfRequestSchema = z.object({
  html: z.string().min(1).max(PRINT_HTML_MAX_CHARS),
  filename: z
    .string()
    .min(1)
    .max(120)
    .regex(/^[A-Za-z0-9._-]+$/, {
      message: 'filename must be a safe basename (letters, digits, dot, dash, underscore)',
    }),
})
export type ReportsToPdfRequest = z.infer<typeof reportsToPdfRequestSchema>

/**
 * Stable failure reasons the renderer can map to a Toast. Mirrors the
 * categories the main-process `renderToPdf` discriminates on.
 */
export const reportsPdfFailureReasonSchema = z.enum(['pdf_timeout', 'no_printers', 'error'])
export type ReportsPdfFailureReason = z.infer<typeof reportsPdfFailureReasonSchema>

export const reportsToPdfResponseSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    path: z.string().min(1),
  }),
  z.object({
    ok: z.literal(false),
    reason: reportsPdfFailureReasonSchema,
    /** Present when the main process wrote a printable HTML fallback. */
    fallbackPath: z.string().min(1).optional(),
    /** Free-form message for logs / dev consoles. */
    message: z.string().optional(),
  }),
])
export type ReportsToPdfResponse = z.infer<typeof reportsToPdfResponseSchema>

/**
 * `reports:print` — open the OS print dialog for a self-contained HTML
 * document (rendered by main in a hidden, sandboxed, JS-disabled
 * window). Same 2MB cap as `reports:toPdf`.
 */
export const reportsPrintRequestSchema = z.object({
  html: z.string().min(1).max(PRINT_HTML_MAX_CHARS),
  title: z.string().max(200).optional(),
})
export type ReportsPrintRequest = z.infer<typeof reportsPrintRequestSchema>

export const reportsPrintResponseSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    /**
     * True when the document was opened as a PDF in the system's PDF app
     * (Windows / Linux) for printing there, rather than printed directly.
     */
    openedExternally: z.boolean().optional(),
  }),
  z.object({
    ok: z.literal(false),
    reason: z.enum(['cancelled', 'error']),
    message: z.string().optional(),
  }),
])
export type ReportsPrintResponse = z.infer<typeof reportsPrintResponseSchema>

// ── App healthcheck (4th skeleton channel) ───────────────────────────────

export const appHealthcheckRequestSchema = z.object({
  requestId: z.string().min(1),
})
export type AppHealthcheckRequest = z.infer<typeof appHealthcheckRequestSchema>

export const appHealthcheckResponseSchema = z.object({
  ok: z.literal(true),
  appVersion: z.string(),
  runtime: z.literal('main'),
  /**
   * The OS's preferred UI language (BCP-47, e.g. "en-US", "id-ID"). The
   * renderer's own `navigator.language` is pinned by `--lang`, so first
   * launch uses this to pick Indonesian or English.
   */
  systemLanguage: z.string().optional(),
})
export type AppHealthcheckResponse = z.infer<typeof appHealthcheckResponseSchema>

// The renderer's UI language, mirrored to main so the next launch can set
// Chromium's `--lang` (native date pickers) to match before the window opens.
export const appSetUiLocaleRequestSchema = z.object({
  locale: z.enum(UI_LOCALES),
})
export type AppSetUiLocaleRequest = z.infer<typeof appSetUiLocaleRequestSchema>

export const appSetUiLocaleResponseSchema = z.object({ ok: z.boolean() })
export type AppSetUiLocaleResponse = z.infer<typeof appSetUiLocaleResponseSchema>

// ── Settings + FX (todo 26) ──────────────────────────────────────────────
//
// `settings:get` returns every key/value pair from the `settings` table
// (the renderer reads the full snapshot on mount; later writes are
// single-key upserts via `settings:set`). The DB value column is
// nullable in the schema (`text('value')` — distinct from `app_meta`
// which is NOT NULL) so a missing row is indistinguishable from a
// null-valued one; we return `value: null` for both cases to keep the
// renderer code shape trivial.
//
// `settings:set` accepts `{ key, value }`. The main process records the
// authenticated session's user id against `updated_by_user_id` (never a
// renderer-supplied id) and only accepts allow-listed keys. The handler
// also emits an `audit_log` row (`entity='settings'`,
// `action='update'`) when the value actually changes, so the audit
// trail reflects every preference change.
//
// `fx:listRates` returns the most recent rows from `fx_rates` (the
// renderer just renders a table; the FIFO pruning policy is a later
// todo). `fx:refresh` delegates to `refreshFxRates()` (todo 11), which
// in V1 always runs in stub mode and writes one fixed USD→IDR row.
//
// WHY a single fx:listRates (vs paginated): the table is small (one
// row per provider-refresh × currency-pair; in V1 stub mode that's
// exactly one row) and the renderer doesn't filter — pagination can
// land alongside the FX provider todo.

export const settingsGetRequestSchema = z.object({})
export type SettingsGetRequest = z.infer<typeof settingsGetRequestSchema>

export const settingsEntrySchema = z.object({
  key: z.string().min(1),
  value: z.string().nullable(),
  updatedAt: z.number().int().nonnegative(),
})
export type SettingsEntry = z.infer<typeof settingsEntrySchema>

export const settingsGetResponseSchema = z.object({
  ok: z.literal(true),
  settings: z.array(settingsEntrySchema),
})
export type SettingsGetResponse = z.infer<typeof settingsGetResponseSchema>

/**
 * The actor is derived main-side from the caller's session; a legacy
 * `actorUserId` field is ignored (stripped by the schema). Keys must be
 * on the main-side allow-list (`src/main/settings/allowlist.ts`).
 */
export const settingsSetRequestSchema = z.object({
  key: z.string().min(1).max(120),
  value: z.string().nullable(),
})
export type SettingsSetRequest = z.infer<typeof settingsSetRequestSchema>

export const settingsSetResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), changed: z.boolean().optional() }),
  z.object({
    ok: z.literal(false),
    reason: z.enum(['UNKNOWN_KEY', 'FORBIDDEN', 'INVALID_VALUE']),
    message: z.string(),
  }),
])
export type SettingsSetResponse = z.infer<typeof settingsSetResponseSchema>

export const fxRateSchema = z.object({
  id: z.string().min(1),
  baseCurrency: z.string().min(1),
  quoteCurrency: z.string().min(1),
  rate: z.string(),
  asOfUtc: z.number().int().nonnegative(),
  source: z.string().nullable(),
})
export type FxRate = z.infer<typeof fxRateSchema>

export const fxListRatesRequestSchema = z.object({
  limit: z.number().int().nonnegative().max(500).optional(),
})
export type FxListRatesRequest = z.infer<typeof fxListRatesRequestSchema>

export const fxListRatesResponseSchema = z.object({
  ok: z.literal(true),
  rates: z.array(fxRateSchema),
})
export type FxListRatesResponse = z.infer<typeof fxListRatesResponseSchema>

export const fxRefreshRequestSchema = z.object({})
export type FxRefreshRequest = z.infer<typeof fxRefreshRequestSchema>

export const fxRefreshResponseSchema = z.object({
  ok: z.literal(true),
  rowsWritten: z.number().int().nonnegative(),
  source: z.string(),
})
export type FxRefreshResponse = z.infer<typeof fxRefreshResponseSchema>

/**
 * `fx:setRate` (admin) — record a manual exchange rate. `rate` = quote
 * units per 1 base unit (positive decimal string); `date` is an optional
 * `YYYY-MM-DD` effective date (default: now).
 */
export const fxSetRateRequestSchema = z.object({
  base: z.string().regex(/^[A-Za-z]{3}$/),
  quote: z.string().regex(/^[A-Za-z]{3}$/),
  rate: z.string().regex(/^\d{1,12}(\.\d{1,10})?$/, { message: 'rate must be a positive decimal' }),
  date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
})
export type FxSetRateRequest = z.infer<typeof fxSetRateRequestSchema>

export const fxSetRateResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), rate: fxRateSchema }),
  z.object({
    ok: z.literal(false),
    reason: z.enum(['INVALID_RATE', 'UNKNOWN_CURRENCY', 'SAME_CURRENCY', 'INVALID_DATE']),
    message: z.string(),
  }),
])
export type FxSetRateResponse = z.infer<typeof fxSetRateResponseSchema>

/**
 * `fx:quote` — the rate a new document in `currency` would lock right now
 * (IDR per 1 unit), so forms can show IDR equivalents before saving.
 * `rate` is null when no rate is recorded for that currency.
 */
export const fxQuoteRequestSchema = z.object({
  currency: z.string().regex(/^[A-Za-z]{3}$/),
})
export type FxQuoteRequest = z.infer<typeof fxQuoteRequestSchema>

export const fxQuoteResponseSchema = z.object({
  ok: z.literal(true),
  currency: z.string(),
  baseCurrency: z.string(),
  rate: z.string().nullable(),
  asOfUtc: z.number().int().nonnegative().nullable(),
  source: z.string().nullable(),
})
export type FxQuoteResponse = z.infer<typeof fxQuoteResponseSchema>

// ── Support bundle (todo 39) ─────────────────────────────────────────────
//
// Writes a diagnostics zip to `userData/support/support-{yyyymmdd-hhmmss}.zip`
// with the last 100 audit rows (no payloads), the redacted electron-log
// files and a `manifest.json`. The bundle NEVER contains `erp.db`,
// business-table data, passwords or session tokens.

/** `support:generateBundle` — request is empty; main collects + zips. */
export const supportGenerateBundleRequestSchema = z.object({})
export type SupportGenerateBundleRequest = z.infer<typeof supportGenerateBundleRequestSchema>

export const supportGenerateBundleResponseSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    path: z.string().min(1),
    sizeBytes: z.number().int().nonnegative(),
  }),
  z.object({ ok: z.literal(false), reason: z.string() }),
])
export type SupportGenerateBundleResponse = z.infer<typeof supportGenerateBundleResponseSchema>

// ── Backup (todo 27) ─────────────────────────────────────────────────────
//
// Hot-safe DB snapshots (todo 34) already provide createSnapshot /
// listSnapshots / pruneSnapshots. The IPC surface here exposes the
// renderer-facing manual controls and a list view; the nightly
// auto-rotate scheduler (todo 27's other half) lives in
// `src/main/backup/scheduler.ts` and uses the same primitives — it
// does NOT need a separate IPC channel because the renderer never
// triggers it directly.

/** SnapshotMeta projected for the renderer — matches the snapshot module. */
export const snapshotMetaSchema = z.object({
  ok: z.literal(true),
  path: z.string().min(1),
  sizeBytes: z.number().int().nonnegative(),
  sha256: z.string().min(1),
  createdAt: z.number().int().nonnegative(),
  /** Names of companies the snapshot had to leave out; absent when complete. */
  missing: z.array(z.string()).optional(),
})
export type SnapshotMeta = z.infer<typeof snapshotMetaSchema>

/**
 * `backup:createNow` — request is empty; the main process snapshots
 * the live DB into `userData/backups/erp-{yyyymmdd-hhmmss}.zip` using
 * better-sqlite3's `db.backup()` (hot-safe under concurrent writes),
 * audits the action, and returns the snapshot metadata.
 */
export const backupCreateNowRequestSchema = z.object({})
export type BackupCreateNowRequest = z.infer<typeof backupCreateNowRequestSchema>

export const backupCreateNowResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), meta: snapshotMetaSchema }),
  z.object({ ok: z.literal(false), reason: z.string() }),
])
export type BackupCreateNowResponse = z.infer<typeof backupCreateNowResponseSchema>

/** `backup:list` — list existing snapshots, newest first. */
export const backupListRequestSchema = z.object({})
export type BackupListRequest = z.infer<typeof backupListRequestSchema>

/** What was wrong with the latest backup; absent after a complete one. */
export const backupProblemSchema = z.object({
  at: z.number().int(),
  /** Why no backup was made. */
  reason: z.string().optional(),
  /** Names of companies that are not in the latest backup. */
  missing: z.array(z.string()).optional(),
})
export type BackupProblem = z.infer<typeof backupProblemSchema>

export const backupListResponseSchema = z.object({
  ok: z.literal(true),
  snapshots: z.array(snapshotMetaSchema),
  problem: backupProblemSchema.optional(),
})
export type BackupListResponse = z.infer<typeof backupListResponseSchema>

/** `backup:prune` — manual prune trigger. `keep` defaults to 7 (todo 27 spec). */
export const backupPruneRequestSchema = z.object({
  keep: z.number().int().nonnegative().optional(),
})
export type BackupPruneRequest = z.infer<typeof backupPruneRequestSchema>

export const backupPruneResponseSchema = z.object({
  ok: z.literal(true),
  deleted: z.array(z.string().min(1)),
})
export type BackupPruneResponse = z.infer<typeof backupPruneResponseSchema>

// ── Restore (todo 28) ────────────────────────────────────────────────────
//
// Restore is relaunch-based: the renderer asks for a restore (`restore:request`),
// the main process writes `restore-pending.json` and quits, and the next boot
// (src/main/index.ts, BEFORE initDb) performs the atomic swap. The renderer
// then reads `restore:lastResult` on boot to surface a banner.
//
//   `restore:listPending`  does a pending restore exist right now?
//   `restore:request`      write the pending marker + (main side) quit.
//   `restore:lastResult`   read the last-restore result for the banner.

/** `restore:listPending` — request is empty. */
export const restoreListPendingRequestSchema = z.object({})
export type RestoreListPendingRequest = z.infer<typeof restoreListPendingRequestSchema>

export const restoreListPendingResponseSchema = z.object({
  ok: z.literal(true),
  pending: z.boolean(),
})
export type RestoreListPendingResponse = z.infer<typeof restoreListPendingResponseSchema>

/**
 * `restore:request` — the snapshot to restore on next launch, by FILE
 * NAME as listed by `backup:list` (e.g. `erp-20260905-030000.zip`). Main
 * resolves it inside `userData/backups`; paths are rejected.
 */
export const restoreRequestRequestSchema = z.object({
  snapshotName: z.string().min(1).max(160),
})
export type RestoreRequestRequest = z.infer<typeof restoreRequestRequestSchema>

export const restoreRequestResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true) }),
  z.object({ ok: z.literal(false), reason: z.string() }),
])
export type RestoreRequestResponse = z.infer<typeof restoreRequestResponseSchema>

/** `restore:lastResult` — request is empty; the response carries the last outcome. */
export const restoreLastResultRequestSchema = z.object({})
export type RestoreLastResultRequest = z.infer<typeof restoreLastResultRequestSchema>

export const restoreLastResultSchema = z.object({
  success: z.boolean(),
  at: z.number().int().nonnegative(),
  reason: z.string().optional(),
  /** After restoring an older backup of another PC: the account that works. */
  signInAs: z.string().optional(),
})
export type RestoreLastResult = z.infer<typeof restoreLastResultSchema>

export const restoreLastResultResponseSchema = z.object({
  ok: z.literal(true),
  lastRestore: restoreLastResultSchema.nullable(),
})
export type RestoreLastResultResponse = z.infer<typeof restoreLastResultResponseSchema>

// ── Audit log viewer (todo 30) ────────────────────────────────────────────
//
// The renderer reads (never writes) the `audit_log` table through two
// admin-only IPC channels. The handler at `src/main/ipc/audit-handler.ts`
// validates the raw session token via `validateSession`, requires
// `role === 'admin'`, and returns either the requested page of rows or
// a structured `{ ok: false, reason }` envelope.
//
//   `audit:list`      paginated, filterable query (joined to
//                     `users.username` so the renderer can render the
//                     actor column without a second round-trip). Filter
//                     shapes are all optional so the page can mount
//                     with no query and just show the most recent rows.
//   `audit:entities`  the distinct `entity` values currently present in
//                     `audit_log` — drives the filter dropdown so the
//                     user can't pick an entity that has zero history.
//
// SECURITY: there is NO `audit:update` or `audit:delete` channel. The
// renderer CANNOT mutate audit rows through any IPC surface; the
// underlying table has no UPDATE/DELETE handler wired either. This is
// the plan's "no admin can rewrite history" invariant for todo 30.
//
// All request payloads carry `sessionToken` (raw, not the hash) — main
// hashes it itself and looks up the session; the renderer persists the
// raw token under `erp.session` (see `AuthContext.tsx`) and never
// round-trips through `auth:validateSession` again for the same window.

/** Single audit row projected for the renderer. */
export const auditLogEntrySchema = z.object({
  id: z.string().min(1),
  actorUserId: z.string().nullable(),
  actorUsername: z.string().nullable(),
  entity: z.string().min(1),
  entityId: z.string().min(1),
  action: z.string().min(1),
  beforeJson: z.string().nullable(),
  afterJson: z.string().nullable(),
  tsUtc: z.number().int().nonnegative(),
})
export type AuditLogEntry = z.infer<typeof auditLogEntrySchema>

/**
 * `audit:list` request.
 *
 * Every field is optional. The handler ignores the optional filter
 * fields when their value is `undefined`; an empty string is also
 * treated as "no filter" by the SQL layer so the renderer can submit a
 * blank dropdown without bespoke marshalling. `limit` caps at 500 rows
 * per page — a hard ceiling so a runaway client can't pin the main
 * process reading the entire history into memory.
 */
export const auditListRequestSchema = z.object({
  sessionToken: z.string().min(1),
  entity: z.string().optional(),
  action: z.string().optional(),
  actorUsername: z.string().optional(),
  fromUtc: z.number().int().nonnegative().optional(),
  toUtc: z.number().int().nonnegative().optional(),
  limit: z.number().int().positive().max(500).optional(),
  offset: z.number().int().nonnegative().optional(),
})
export type AuditListRequest = z.infer<typeof auditListRequestSchema>

/** Discriminated response. Success is `{ ok: true, rows, total }`. */
export const auditListResponseSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    rows: z.array(auditLogEntrySchema),
    total: z.number().int().nonnegative(),
  }),
  z.object({
    ok: z.literal(false),
    reason: z.enum(['forbidden', 'invalid_session', 'error']),
  }),
])
export type AuditListResponse = z.infer<typeof auditListResponseSchema>

/**
 * `audit:entities` request — admin-only, no body. Returns the distinct
 * `entity` values currently present in `audit_log`, sorted ascending so
 * the dropdown is deterministic.
 */
export const auditListEntitiesRequestSchema = z.object({
  sessionToken: z.string().min(1),
})
export type AuditListEntitiesRequest = z.infer<typeof auditListEntitiesRequestSchema>

export const auditListEntitiesResponseSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    entities: z.array(z.string().min(1)),
  }),
  z.object({
    ok: z.literal(false),
    reason: z.enum(['forbidden', 'invalid_session', 'error']),
  }),
])
export type AuditListEntitiesResponse = z.infer<typeof auditListEntitiesResponseSchema>

// ── Recently Deleted / Trash ─────────────────────────────────────────────

export const trashItemSchema = z.object({
  id: z.string(),
  entity: z.string(),
  code: z.string(),
  name: z.string(),
  deletedAt: z.number().int().nonnegative(),
  deletedBy: z.string().nullable(),
  canRestore: z.boolean(),
  details: z.record(z.string(), z.unknown()).nullable(),
})
export type TrashItem = z.infer<typeof trashItemSchema>

export const trashListRequestSchema = z.object({
  entity: z.string().optional(),
})
export type TrashListRequest = z.infer<typeof trashListRequestSchema>

export const trashListResponseSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    items: z.array(trashItemSchema),
    /** Set when history-only deletions older than the newest 500 are left out. */
    olderLeftOut: z.boolean().optional(),
  }),
  z.object({
    ok: z.literal(false),
    error: z.string(),
  }),
])
export type TrashListResponse = z.infer<typeof trashListResponseSchema>

export const trashRestoreRequestSchema = z.object({
  entity: z.string().min(1),
  id: z.string().min(1),
})
export type TrashRestoreRequest = z.infer<typeof trashRestoreRequestSchema>

export const trashRestoreResponseSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    restored: z.boolean(),
  }),
  z.object({
    ok: z.literal(false),
    error: z.string(),
  }),
])
export type TrashRestoreResponse = z.infer<typeof trashRestoreResponseSchema>

// ── B2 (Phase 1): financial / sales / tax reports, inventory operations,
// users, company profile, attachments, notifications ─────────────────────
//
// Conventions: every range is `{ from, to }` in unix-epoch SECONDS, both
// ends inclusive. Money is a 4-dp decimal STRING in the base currency
// (IDR) unless stated otherwise. Services live in src/main/accounting/
// reports.ts, src/main/reports/{business,efaktur}.ts, src/main/inventory/
// operations.ts, src/main/{users,company,attachments,notifications}/.

const b2Epoch = () => z.number().int().nonnegative()
const b2RangeShape = { from: b2Epoch(), to: b2Epoch() }
const b2RangeOk = (r: { from: number; to: number }) => r.from <= r.to
const b2RangeMsg = { message: 'from must be on or before to', path: ['to'] }

/** Generic B2 error envelope (stable `code`, free-form `message`). */
export const b2ErrorSchema = z.object({
  ok: z.literal(false),
  code: z.string(),
  message: z.string(),
  /** Extra machine-readable detail (e.g. password policy reason). */
  detail: z.string().optional(),
})
export type B2Error = z.infer<typeof b2ErrorSchema>

// reports:profitLoss ───────────────────────────────────────────────────────

/**
 * `reports:profitLoss` — GL P&L for [from, to]; optional comparison
 * period (both compareFrom and compareTo must be given).
 * net revenue = revenue − sales returns (4200); gross profit = net
 * revenue − COGS (5100); net profit = gross profit − other expenses.
 */
export const reportsProfitLossRequestSchema = z
  .object({ ...b2RangeShape, compareFrom: b2Epoch().optional(), compareTo: b2Epoch().optional() })
  .refine(b2RangeOk, b2RangeMsg)
  .refine((r) => (r.compareFrom === undefined) === (r.compareTo === undefined), {
    message: 'compareFrom and compareTo go together',
    path: ['compareTo'],
  })
export type ReportsProfitLossRequest = z.infer<typeof reportsProfitLossRequestSchema>

const plTotalsSchema = z.object({
  revenue: z.string(),
  salesReturns: z.string(),
  netRevenue: z.string(),
  cogs: z.string(),
  grossProfit: z.string(),
  expenses: z.string(),
  netProfit: z.string(),
})
export const profitLossReportSchema = z.object({
  baseCurrency: z.string(),
  from: z.number().int(),
  to: z.number().int(),
  compareFrom: z.number().int().nullable(),
  compareTo: z.number().int().nullable(),
  sections: z.array(
    z.object({
      key: z.enum(['revenue', 'salesReturns', 'cogs', 'expenses']),
      rows: z.array(
        z.object({
          accountId: z.string(),
          code: z.string(),
          name: z.string(),
          amount: z.string(),
          compareAmount: z.string().nullable(),
        })
      ),
      subtotal: z.string(),
      compareSubtotal: z.string().nullable(),
    })
  ),
  totals: plTotalsSchema,
  compareTotals: plTotalsSchema.nullable(),
})
export type ProfitLossReport = z.infer<typeof profitLossReportSchema>
export const reportsProfitLossResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), report: profitLossReportSchema }),
  b2ErrorSchema,
])
export type ReportsProfitLossResponse = z.infer<typeof reportsProfitLossResponseSchema>

// reports:balanceSheet ─────────────────────────────────────────────────────

/**
 * `reports:balanceSheet` — assets / liabilities / equity as of `asOf`.
 * Equity carries two computed rows (`computed`: 'retainedEarnings' =
 * P&L before Jan 1 of asOf's year, 'currentYearEarnings').
 */
export const reportsBalanceSheetRequestSchema = z.object({ asOf: b2Epoch() })
export type ReportsBalanceSheetRequest = z.infer<typeof reportsBalanceSheetRequestSchema>
export const balanceSheetReportSchema = z.object({
  baseCurrency: z.string(),
  asOf: z.number().int(),
  fiscalYearStart: z.number().int(),
  sections: z.array(
    z.object({
      key: z.enum(['assets', 'liabilities', 'equity']),
      rows: z.array(
        z.object({
          accountId: z.string().nullable(),
          code: z.string().nullable(),
          name: z.string(),
          amount: z.string(),
          computed: z.enum(['retainedEarnings', 'currentYearEarnings']).nullable(),
        })
      ),
      subtotal: z.string(),
    })
  ),
  retainedEarnings: z.string(),
  currentYearEarnings: z.string(),
  totalAssets: z.string(),
  totalLiabilities: z.string(),
  totalEquity: z.string(),
  totalLiabilitiesAndEquity: z.string(),
  difference: z.string(),
  isBalanced: z.boolean(),
})
export type BalanceSheetReport = z.infer<typeof balanceSheetReportSchema>
export const reportsBalanceSheetResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), report: balanceSheetReportSchema }),
  b2ErrorSchema,
])
export type ReportsBalanceSheetResponse = z.infer<typeof reportsBalanceSheetResponseSchema>

// reports:cashFlow ─────────────────────────────────────────────────────────

/** `reports:cashFlow` — direct method over Kas 1100 + Bank 1110. */
export const reportsCashFlowRequestSchema = z.object(b2RangeShape).refine(b2RangeOk, b2RangeMsg)
export type ReportsCashFlowRequest = z.infer<typeof reportsCashFlowRequestSchema>
export const cashFlowReportSchema = z.object({
  baseCurrency: z.string(),
  from: z.number().int(),
  to: z.number().int(),
  openingCash: z.string(),
  closingCash: z.string(),
  netChange: z.string(),
  categories: z.array(
    z.object({
      key: z.enum(['customerReceipts', 'supplierPayments', 'expenses', 'capital', 'other']),
      inflow: z.string(),
      outflow: z.string(),
      net: z.string(),
    })
  ),
  accounts: z.array(
    z.object({
      accountId: z.string(),
      code: z.string(),
      name: z.string(),
      opening: z.string(),
      closing: z.string(),
    })
  ),
  isReconciled: z.boolean(),
})
export type CashFlowReport = z.infer<typeof cashFlowReportSchema>
export const reportsCashFlowResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), report: cashFlowReportSchema }),
  b2ErrorSchema,
])
export type ReportsCashFlowResponse = z.infer<typeof reportsCashFlowResponseSchema>

// reports:generalLedger ────────────────────────────────────────────────────

/**
 * `reports:generalLedger` — one account. Balances are in the account's
 * NORMAL direction (`normalSide`): positive = normal balance.
 * `linkType`/`linkId` open the source document (payments link to their
 * invoice / bill); `documentNumber` when known.
 */
export const reportsGeneralLedgerRequestSchema = z
  .object({ accountId: z.string().min(1), ...b2RangeShape })
  .refine(b2RangeOk, b2RangeMsg)
export type ReportsGeneralLedgerRequest = z.infer<typeof reportsGeneralLedgerRequestSchema>
const docLinkShape = {
  refType: z.string().nullable(),
  refId: z.string().nullable(),
  linkType: z.string().nullable(),
  linkId: z.string().nullable(),
  documentNumber: z.string().nullable(),
}
export const generalLedgerReportSchema = z.object({
  baseCurrency: z.string(),
  account: z.object({
    id: z.string(),
    code: z.string(),
    name: z.string(),
    type: accountTypeSchema,
  }),
  normalSide: z.enum(['debit', 'credit']),
  from: z.number().int(),
  to: z.number().int(),
  openingBalance: z.string(),
  totalDebit: z.string(),
  totalCredit: z.string(),
  closingBalance: z.string(),
  rows: z.array(
    z.object({
      journalEntryId: z.string(),
      lineId: z.string(),
      tsUtc: z.number().int(),
      memo: z.string(),
      debit: z.string(),
      credit: z.string(),
      balance: z.string(),
      ...docLinkShape,
    })
  ),
})
export type GeneralLedgerReport = z.infer<typeof generalLedgerReportSchema>
export const reportsGeneralLedgerResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), report: generalLedgerReportSchema }),
  b2ErrorSchema,
])
export type ReportsGeneralLedgerResponse = z.infer<typeof reportsGeneralLedgerResponseSchema>

// reports:salesByCustomer / purchasesBySupplier ────────────────────────────

/**
 * Party reports: posted/paid invoices (bills) by document date, less
 * posted credit (debit) notes. `subtotal` = DPP, `net` = subtotal − returns.
 */
export const reportsRangeRequestSchema = z.object(b2RangeShape).refine(b2RangeOk, b2RangeMsg)
export type ReportsRangeRequest = z.infer<typeof reportsRangeRequestSchema>
const partyAmountsShape = {
  documentCount: z.number().int(),
  subtotal: z.string(),
  tax: z.string(),
  total: z.string(),
  returns: z.string(),
  net: z.string(),
}
export const partyReportSchema = z.object({
  baseCurrency: z.string(),
  from: z.number().int(),
  to: z.number().int(),
  rows: z.array(
    z.object({ partyId: z.string(), code: z.string(), name: z.string(), ...partyAmountsShape })
  ),
  totals: z.object(partyAmountsShape),
})
export type PartyReport = z.infer<typeof partyReportSchema>
export const reportsPartyResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), report: partyReportSchema }),
  b2ErrorSchema,
])
export type ReportsPartyResponse = z.infer<typeof reportsPartyResponseSchema>

// reports:salesByItem ──────────────────────────────────────────────────────

/** Net qty / revenue (excl. PPN) / COGS (actual issue cost) / margin per item. */
export const itemSalesReportSchema = z.object({
  baseCurrency: z.string(),
  from: z.number().int(),
  to: z.number().int(),
  rows: z.array(
    z.object({
      itemId: z.string(),
      sku: z.string(),
      name: z.string(),
      qty: z.string(),
      revenue: z.string(),
      cogs: z.string(),
      margin: z.string(),
      marginPct: z.string().nullable(),
    })
  ),
  totals: z.object({
    qty: z.string(),
    revenue: z.string(),
    cogs: z.string(),
    margin: z.string(),
    marginPct: z.string().nullable(),
  }),
})
export type ItemSalesReport = z.infer<typeof itemSalesReportSchema>
export const reportsSalesByItemResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), report: itemSalesReportSchema }),
  b2ErrorSchema,
])
export type ReportsSalesByItemResponse = z.infer<typeof reportsSalesByItemResponseSchema>

// reports:salesByPeriod ────────────────────────────────────────────────────

export const reportGranularitySchema = z.enum(['day', 'week', 'month'])
export type ReportGranularity = z.infer<typeof reportGranularitySchema>

/** Buckets in local time: day 'YYYY-MM-DD', week = Monday 'YYYY-MM-DD', month 'YYYY-MM'. */
export const reportsSalesByPeriodRequestSchema = z
  .object({ ...b2RangeShape, granularity: reportGranularitySchema })
  .refine(b2RangeOk, b2RangeMsg)
export type ReportsSalesByPeriodRequest = z.infer<typeof reportsSalesByPeriodRequestSchema>
export const periodSalesReportSchema = z.object({
  baseCurrency: z.string(),
  from: z.number().int(),
  to: z.number().int(),
  granularity: reportGranularitySchema,
  rows: z.array(
    z.object({
      key: z.string(),
      from: z.number().int(),
      to: z.number().int(),
      invoiceCount: z.number().int(),
      subtotal: z.string(),
      tax: z.string(),
      total: z.string(),
      returns: z.string(),
      net: z.string(),
    })
  ),
})
export type PeriodSalesReport = z.infer<typeof periodSalesReportSchema>
export const reportsSalesByPeriodResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), report: periodSalesReportSchema }),
  b2ErrorSchema,
])
export type ReportsSalesByPeriodResponse = z.infer<typeof reportsSalesByPeriodResponseSchema>

// reports:agingByParty ──────────────────────────────────────────────────

/**
 * `reports:agingByParty` — GL open items grouped per customer (`ar`) or
 * supplier (`ap`) as of a date. `totals` equals the AR/AP aging report for
 * the same `asOf`, so a breakdown always adds up to the bucket cards.
 */
export const reportsAgingByPartyRequestSchema = z.object({
  kind: z.enum(['ar', 'ap']),
  asOf: z.number().int().nonnegative(),
})
export type ReportsAgingByPartyRequest = z.infer<typeof reportsAgingByPartyRequestSchema>

const agingBucketKeySchema = z.enum(['current', 'b0_30', 'b31_60', 'b61_90', 'b90Plus'])
export const agingByPartyReportSchema = z.object({
  kind: z.enum(['ar', 'ap']),
  asOf: z.number().int(),
  baseCurrency: z.string(),
  parties: z.array(
    z.object({
      partyId: z.string(),
      partyName: z.string(),
      buckets: agingBucketsSchema,
      counts: agingReportSchema.shape.counts,
      total: z.string(),
      items: z.array(
        z.object({
          docId: z.string(),
          docType: z.enum(['sales_invoice', 'vendor_bill']),
          documentNumber: z.string().nullable(),
          dueAtUtc: z.number().int(),
          open: z.string(),
          bucket: agingBucketKeySchema,
        })
      ),
    })
  ),
  totals: agingReportSchema,
})
export type AgingByPartyReport = z.infer<typeof agingByPartyReportSchema>
export const reportsAgingByPartyResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), report: agingByPartyReportSchema }),
  b2ErrorSchema,
])
export type ReportsAgingByPartyResponse = z.infer<typeof reportsAgingByPartyResponseSchema>

// reports:ppnSummary / reports:exportEfaktur ───────────────────────────────

const ppnDocRowSchema = z.object({
  id: z.string(),
  documentNumber: z.string().nullable(),
  dateUtc: z.number().int(),
  partyId: z.string(),
  partyName: z.string(),
  npwp: z.string().nullable(),
  currencyCode: z.string(),
  fxRateLocked: z.string(),
  dpp: z.string(),
  ppn: z.string(),
})
const vatStatusSchema = z.enum(['payable', 'overpaid', 'nil'])
/** PPN Keluaran (invoices − credit notes) vs PPN Masukan (bills − debit notes), per month. */
export const ppnSummaryReportSchema = z.object({
  baseCurrency: z.string(),
  from: z.number().int(),
  to: z.number().int(),
  months: z.array(
    z.object({
      key: z.string(),
      from: z.number().int(),
      to: z.number().int(),
      ppnKeluaran: z.string(),
      ppnMasukan: z.string(),
      net: z.string(),
      status: vatStatusSchema,
    })
  ),
  totals: z.object({
    ppnKeluaran: z.string(),
    ppnMasukan: z.string(),
    net: z.string(),
    status: vatStatusSchema,
  }),
  invoices: z.array(ppnDocRowSchema),
  creditNotes: z.array(ppnDocRowSchema),
  bills: z.array(ppnDocRowSchema),
  debitNotes: z.array(ppnDocRowSchema),
})
export type PpnSummaryReport = z.infer<typeof ppnSummaryReportSchema>
export const reportsPpnSummaryResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), report: ppnSummaryReportSchema }),
  b2ErrorSchema,
])
export type ReportsPpnSummaryResponse = z.infer<typeof reportsPpnSummaryResponseSchema>

/** An invoice left out of (or flagged in) the e-Faktur export, with why. */
const efakturIssueSchema = z.object({
  invoiceId: z.string(),
  documentNumber: z.string(),
  reason: z.string(),
  detail: z.string().optional(),
})
export type EfakturIssue = z.infer<typeof efakturIssueSchema>

/**
 * `reports:exportEfaktur` — writes the DJP Coretax bulk-import XML
 * (PPN Keluaran) to `<userData>/exports/` and returns the file paths
 * (≤ 1,000 fakturs per file). Coretax assigns the faktur number on
 * upload; our invoice number is RefDesc. `skipped` lists invoices that
 * cannot form a valid faktur (with a reason); `warnings` flags exported
 * ones that need attention (late upload, unmapped unit).
 */
export const reportsExportEfakturResponseSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    paths: z.array(z.string().min(1)),
    invoiceCount: z.number().int(),
    lineCount: z.number().int(),
    skipped: z.array(efakturIssueSchema),
    warnings: z.array(efakturIssueSchema),
  }),
  b2ErrorSchema,
])
export type ReportsExportEfakturResponse = z.infer<typeof reportsExportEfakturResponseSchema>

// reports:dashboardSummary ─────────────────────────────────────────────────

/**
 * `reports:dashboardSummary` — headline P&L (GL), AR/AP aging as of
 * `to` (same open-item function as every aging screen), cash/bank at
 * `to`, current inventory value, and a revenue series bucketed by day
 * (≤ 31 days), week (≤ 120 days) or month.
 */
export const dashboardSummarySchema = z.object({
  baseCurrency: z.string(),
  from: z.number().int(),
  to: z.number().int(),
  revenue: z.string(),
  salesReturns: z.string(),
  netRevenue: z.string(),
  cogs: z.string(),
  grossProfit: z.string(),
  operatingExpenses: z.string(),
  netProfit: z.string(),
  ar: agingReportSchema,
  ap: agingReportSchema,
  cash: z.object({ cash: z.string(), bank: z.string(), total: z.string() }),
  inventoryValue: z.string(),
  granularity: reportGranularitySchema,
  series: z.array(
    z.object({
      key: z.string(),
      from: z.number().int(),
      to: z.number().int(),
      revenue: z.string(),
      expenses: z.string(),
      netProfit: z.string(),
    })
  ),
})
export type DashboardSummary = z.infer<typeof dashboardSummarySchema>
export const reportsDashboardSummaryResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), summary: dashboardSummarySchema }),
  b2ErrorSchema,
])
export type ReportsDashboardSummaryResponse = z.infer<typeof reportsDashboardSummaryResponseSchema>

// inventory: warehouses ────────────────────────────────────────────────────

export const warehouseDetailSchema = z.object({
  id: z.string(),
  code: z.string(),
  name: z.string(),
  isDefault: z.boolean(),
  /** The built-in MAIN warehouse: documents post here and its code is fixed. */
  isSystem: z.boolean(),
})
export type WarehouseDetail = z.infer<typeof warehouseDetailSchema>

export const inventoryListWarehousesRequestSchema = z.object({})
export type InventoryListWarehousesRequest = z.infer<typeof inventoryListWarehousesRequestSchema>
export const inventoryListWarehousesResponseSchema = z.object({
  ok: z.literal(true),
  warehouses: z.array(warehouseDetailSchema),
})
export type InventoryListWarehousesResponse = z.infer<typeof inventoryListWarehousesResponseSchema>

/** Code: 1–20 chars A-Z 0-9 . _ - (upper-cased by main). */
export const inventoryCreateWarehouseRequestSchema = z.object({
  code: z.string().min(1).max(20),
  name: z.string().min(1).max(120),
  isDefault: z.boolean().optional(),
})
export type InventoryCreateWarehouseRequest = z.infer<typeof inventoryCreateWarehouseRequestSchema>
export const inventoryUpdateWarehouseRequestSchema = z.object({
  id: z.string().min(1),
  code: z.string().min(1).max(20).optional(),
  name: z.string().min(1).max(120).optional(),
  isDefault: z.boolean().optional(),
})
export type InventoryUpdateWarehouseRequest = z.infer<typeof inventoryUpdateWarehouseRequestSchema>
export const inventoryWarehouseResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), warehouse: warehouseDetailSchema }),
  b2ErrorSchema,
])
export type InventoryWarehouseResponse = z.infer<typeof inventoryWarehouseResponseSchema>

// inventory: stock adjustments / opname ────────────────────────────────────

const draftPostedSchema = z.enum(['draft', 'posted'])
export const stockAdjustmentKindSchema = z.enum(['adjustment', 'opname'])
export const stockAdjustmentSchema = z.object({
  id: z.string(),
  documentNumber: z.string().nullable(),
  warehouseId: z.string(),
  warehouseName: z.string(),
  kind: stockAdjustmentKindSchema,
  reason: z.string().nullable(),
  status: draftPostedSchema,
  postedAtUtc: z.number().int().nullable(),
  createdByUserId: z.string().nullable(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  lineCount: z.number().int(),
  /** Σ diffQty × unitCost (positive = stock gain). */
  totalValueDiff: z.string(),
})
export type StockAdjustment = z.infer<typeof stockAdjustmentSchema>
export const stockAdjustmentLineSchema = z.object({
  id: z.string(),
  itemId: z.string(),
  sku: z.string(),
  name: z.string(),
  uom: z.string(),
  /** On hand when the draft was created / last edited. */
  systemQty: z.string(),
  countedQty: z.string(),
  /** countedQty − systemQty (applied on post). */
  diffQty: z.string(),
  unitCost: z.string(),
  valueDiff: z.string(),
})
export type StockAdjustmentLine = z.infer<typeof stockAdjustmentLineSchema>
const stockAdjustmentWithLinesSchema = stockAdjustmentSchema.extend({
  lines: z.array(stockAdjustmentLineSchema),
})
const adjustmentLineInputSchema = z.object({
  itemId: z.string().min(1),
  countedQty: nonNegativeDecimal(),
})

/**
 * `inventory:createAdjustment` — DRAFT; snapshots system qty per line.
 * `wholeWarehouse: true` (kind 'opname' only) adds every stocked item of
 * the warehouse with counted = system, to be edited via updateAdjustment.
 */
export const inventoryCreateAdjustmentRequestSchema = z.object({
  warehouseId: z.string().min(1),
  kind: stockAdjustmentKindSchema,
  reason: z.string().max(500).nullable().optional(),
  lines: z.array(adjustmentLineInputSchema).max(5000),
  wholeWarehouse: z.boolean().optional(),
})
export type InventoryCreateAdjustmentRequest = z.infer<
  typeof inventoryCreateAdjustmentRequestSchema
>
/** `inventory:updateAdjustment` — draft only; `lines` replaces all lines (re-snapshot). */
export const inventoryUpdateAdjustmentRequestSchema = z.object({
  id: z.string().min(1),
  reason: z.string().max(500).nullable().optional(),
  lines: z.array(adjustmentLineInputSchema).min(1).max(5000).optional(),
})
export type InventoryUpdateAdjustmentRequest = z.infer<
  typeof inventoryUpdateAdjustmentRequestSchema
>
/** `inventory:postAdjustment` — stock movements + Dr/Cr 1300 vs 5300 journal. */
export const inventoryIdRequestSchema = z.object({ id: z.string().min(1) })
export type InventoryIdRequest = z.infer<typeof inventoryIdRequestSchema>
export const inventoryAdjustmentResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), adjustment: stockAdjustmentWithLinesSchema }),
  b2ErrorSchema,
])
export type InventoryAdjustmentResponse = z.infer<typeof inventoryAdjustmentResponseSchema>
export const inventoryListDocsRequestSchema = z.object({
  status: draftPostedSchema.optional(),
  warehouseId: z.string().min(1).optional(),
  limit: z.number().int().positive().max(5000).optional(),
  offset: z.number().int().nonnegative().optional(),
})
export type InventoryListDocsRequest = z.infer<typeof inventoryListDocsRequestSchema>
export const inventoryListAdjustmentsResponseSchema = z.object({
  ok: z.literal(true),
  adjustments: z.array(stockAdjustmentSchema),
})
export type InventoryListAdjustmentsResponse = z.infer<
  typeof inventoryListAdjustmentsResponseSchema
>
export const inventoryGetAdjustmentResponseSchema = z.object({
  ok: z.literal(true),
  adjustment: stockAdjustmentWithLinesSchema.nullable(),
})
export type InventoryGetAdjustmentResponse = z.infer<typeof inventoryGetAdjustmentResponseSchema>

// inventory: transfers ─────────────────────────────────────────────────────

export const stockTransferSchema = z.object({
  id: z.string(),
  documentNumber: z.string().nullable(),
  fromWarehouseId: z.string(),
  fromWarehouseName: z.string(),
  toWarehouseId: z.string(),
  toWarehouseName: z.string(),
  status: draftPostedSchema,
  note: z.string().nullable(),
  postedAtUtc: z.number().int().nullable(),
  createdByUserId: z.string().nullable(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  lineCount: z.number().int(),
})
export type StockTransfer = z.infer<typeof stockTransferSchema>
export const stockTransferLineSchema = z.object({
  id: z.string(),
  itemId: z.string(),
  sku: z.string(),
  name: z.string(),
  uom: z.string(),
  qty: z.string(),
})
const stockTransferWithLinesSchema = stockTransferSchema.extend({
  lines: z.array(stockTransferLineSchema),
})
/** `inventory:createTransfer` — draft; `postTransfer` moves qty at average cost (no GL). */
export const inventoryCreateTransferRequestSchema = z.object({
  fromWarehouseId: z.string().min(1),
  toWarehouseId: z.string().min(1),
  note: z.string().max(500).nullable().optional(),
  lines: z
    .array(z.object({ itemId: z.string().min(1), qty: positiveDecimal() }))
    .min(1)
    .max(5000),
})
export type InventoryCreateTransferRequest = z.infer<typeof inventoryCreateTransferRequestSchema>
/** `inventory:updateTransfer` — draft only; replace warehouses / note and (optionally) all lines. */
export const inventoryUpdateTransferRequestSchema = z.object({
  id: z.string().min(1),
  fromWarehouseId: z.string().min(1).optional(),
  toWarehouseId: z.string().min(1).optional(),
  note: z.string().max(500).nullable().optional(),
  lines: z
    .array(z.object({ itemId: z.string().min(1), qty: positiveDecimal() }))
    .min(1)
    .max(5000)
    .optional(),
})
export type InventoryUpdateTransferRequest = z.infer<typeof inventoryUpdateTransferRequestSchema>
export const inventoryTransferResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), transfer: stockTransferWithLinesSchema }),
  b2ErrorSchema,
])
export type InventoryTransferResponse = z.infer<typeof inventoryTransferResponseSchema>
/** `inventory:deleteTransfer` — draft only (immutable once posted). */
export const inventoryDeleteTransferResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true) }),
  b2ErrorSchema,
])
export type InventoryDeleteTransferResponse = z.infer<typeof inventoryDeleteTransferResponseSchema>
export const inventoryListTransfersResponseSchema = z.object({
  ok: z.literal(true),
  transfers: z.array(stockTransferSchema),
})
export type InventoryListTransfersResponse = z.infer<typeof inventoryListTransfersResponseSchema>
export const inventoryGetTransferResponseSchema = z.object({
  ok: z.literal(true),
  transfer: stockTransferWithLinesSchema.nullable(),
})
export type InventoryGetTransferResponse = z.infer<typeof inventoryGetTransferResponseSchema>

// inventory:getStockCard ───────────────────────────────────────────────────

/** Movements oldest first with running qty / value / avg cost; earlier ones roll into opening. */
export const inventoryGetStockCardRequestSchema = z.object({
  itemId: z.string().min(1),
  warehouseId: z.string().min(1).optional(),
  from: b2Epoch().optional(),
  to: b2Epoch().optional(),
})
export type InventoryGetStockCardRequest = z.infer<typeof inventoryGetStockCardRequestSchema>
export const stockCardSchema = z.object({
  itemId: z.string(),
  sku: z.string(),
  name: z.string(),
  uom: z.string(),
  warehouseId: z.string().nullable(),
  from: z.number().int().nullable(),
  to: z.number().int().nullable(),
  openingQty: z.string(),
  openingValue: z.string(),
  closingQty: z.string(),
  closingValue: z.string(),
  rows: z.array(
    z.object({
      movementId: z.string(),
      tsUtc: z.number().int(),
      warehouseId: z.string(),
      qtyIn: z.string(),
      qtyOut: z.string(),
      unitCost: z.string(),
      value: z.string(),
      runningQty: z.string(),
      runningValue: z.string(),
      avgCost: z.string(),
      ...docLinkShape,
    })
  ),
})
export type StockCard = z.infer<typeof stockCardSchema>
export const inventoryGetStockCardResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), card: stockCardSchema }),
  b2ErrorSchema,
])
export type InventoryGetStockCardResponse = z.infer<typeof inventoryGetStockCardResponseSchema>

// users:* (admin) ──────────────────────────────────────────────────────────

export const managedUserSchema = z.object({
  id: z.string(),
  username: z.string(),
  displayName: z.string().nullable(),
  role: userRoleSchema,
  isActive: z.boolean(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  lastLoginAt: z.number().int().nullable(),
  /** Belongs to the caller's current company; `role` is the role there. */
  member: z.boolean(),
})
export type ManagedUser = z.infer<typeof managedUserSchema>
export const usersListRequestSchema = z.object({})
export type UsersListRequest = z.infer<typeof usersListRequestSchema>
export const usersListResponseSchema = z.object({
  ok: z.literal(true),
  users: z.array(managedUserSchema),
})
export type UsersListResponse = z.infer<typeof usersListResponseSchema>
/**
 * Error codes: USERS_NOT_FOUND | USERS_USERNAME_TAKEN | USERS_INVALID_USERNAME |
 * USERS_WEAK_PASSWORD (detail: too_short | same_as_username | too_simple) |
 * USERS_CANNOT_MODIFY_SELF | USERS_LAST_ADMIN |
 * USERS_OUTSIDE_ADMIN_SCOPE (the person also belongs to a company the caller
 * does not administer) | USERS_LAST_COMPANY.
 */
export const usersCreateRequestSchema = z.object({
  username: z.string().min(3).max(64),
  displayName: z.string().max(120).nullable().optional(),
  password: z.string().min(1).max(256),
  role: userRoleSchema,
})
export type UsersCreateRequest = z.infer<typeof usersCreateRequestSchema>
export const usersUpdateRequestSchema = z.object({
  id: z.string().min(1),
  displayName: z.string().max(120).nullable().optional(),
  role: userRoleSchema.optional(),
  isActive: z.boolean().optional(),
})
export type UsersUpdateRequest = z.infer<typeof usersUpdateRequestSchema>
export const usersResetPasswordRequestSchema = z.object({
  id: z.string().min(1),
  newPassword: z.string().min(1).max(256),
})
export type UsersResetPasswordRequest = z.infer<typeof usersResetPasswordRequestSchema>
export const usersUserResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), user: managedUserSchema }),
  b2ErrorSchema,
])
export type UsersUserResponse = z.infer<typeof usersUserResponseSchema>

// company:get / company:update ─────────────────────────────────────────────

export type { CompanyProfile }
export { companyProfileSchema }
export const companyGetRequestSchema = z.object({})
export type CompanyGetRequest = z.infer<typeof companyGetRequestSchema>
export const companyGetResponseSchema = z.object({
  ok: z.literal(true),
  profile: companyProfileSchema,
})
export type CompanyGetResponse = z.infer<typeof companyGetResponseSchema>
/** `company:update` (admin) — full profile; logo = png/jpeg/webp base64 data URL ≤ ~300 KB. */
export const companyUpdateRequestSchema = companyProfileSchema
export type CompanyUpdateRequest = z.infer<typeof companyUpdateRequestSchema>
export const companyUpdateResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), profile: companyProfileSchema }),
  b2ErrorSchema,
])
export type CompanyUpdateResponse = z.infer<typeof companyUpdateResponseSchema>

// attachments:* ────────────────────────────────────────────────────────────

export const attachmentEntitySchema = z.enum([
  'sales_quote',
  'sales_order',
  'sales_invoice',
  'sales_credit_note',
  'payment_received',
  'purchase_order',
  'vendor_bill',
  'purchase_debit_note',
  'payment_made',
  'journal_entry',
  'stock_adjustment',
  'stock_transfer',
  'customer',
  'supplier',
  'item',
  'expense_claim',
])
export type AttachmentEntity = z.infer<typeof attachmentEntitySchema>
export const attachmentSchema = z.object({
  id: z.string(),
  entity: z.string(),
  entityId: z.string(),
  fileName: z.string(),
  mime: z.string().nullable(),
  sizeBytes: z.number().int(),
  createdByUserId: z.string().nullable(),
  createdAt: z.number().int(),
})
export type Attachment = z.infer<typeof attachmentSchema>
/**
 * `attachments:add` — main opens the native picker (no path from the
 * renderer). Errors: ATTACHMENT_CANCELLED | ATTACHMENT_TOO_LARGE (> 10 MB) |
 * ATTACHMENT_TYPE_NOT_ALLOWED (pdf/png/jpg/webp/xlsx/docx/csv only).
 */
export const attachmentsTargetRequestSchema = z.object({
  entity: attachmentEntitySchema,
  entityId: z.string().min(1).max(64),
})
export type AttachmentsTargetRequest = z.infer<typeof attachmentsTargetRequestSchema>
export const attachmentsAddResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), attachment: attachmentSchema }),
  b2ErrorSchema,
])
export type AttachmentsAddResponse = z.infer<typeof attachmentsAddResponseSchema>
export const attachmentsListResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), attachments: z.array(attachmentSchema) }),
  b2ErrorSchema,
])
export type AttachmentsListResponse = z.infer<typeof attachmentsListResponseSchema>
export const attachmentsIdRequestSchema = z.object({ id: z.string().min(1).max(64) })
export type AttachmentsIdRequest = z.infer<typeof attachmentsIdRequestSchema>
/** `attachments:open` / `attachments:delete` (admin or uploader; ATTACHMENT_FORBIDDEN otherwise). */
export const attachmentsOkResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true) }),
  b2ErrorSchema,
])
export type AttachmentsOkResponse = z.infer<typeof attachmentsOkResponseSchema>

// notifications:list ───────────────────────────────────────────────────────

export const notificationKindSchema = z.enum([
  'overdueInvoices',
  'billsDueSoon',
  'lowStock',
  'expiredLots',
  'expiringLots',
  'workOrdersOverdue',
  'crmActivities',
  'leaveRequestsPending',
  'expenseClaimsPending',
  'staleDrafts',
  'recurringDue',
  'backupFailed',
  'backupIncomplete',
])
export type NotificationKind = z.infer<typeof notificationKindSchema>
export const notificationSchema = z.object({
  kind: notificationKindSchema,
  severity: z.enum(['info', 'warning', 'critical']),
  count: z.number().int(),
  total: z.string().nullable(),
  entries: z.array(
    z.object({
      id: z.string(),
      refType: z.string(),
      label: z.string(),
      sublabel: z.string().nullable(),
      amount: z.string().nullable(),
      dateUtc: z.number().int().nullable(),
      days: z.number().int().nullable(),
      qty: z.string().optional(),
    })
  ),
})
export type Notification = z.infer<typeof notificationSchema>
/** `notifications:list` — derived on every call (nothing stored); only non-empty kinds. */
export const notificationsListRequestSchema = z.object({})
export type NotificationsListRequest = z.infer<typeof notificationsListRequestSchema>
export const notificationsListResponseSchema = z.object({
  ok: z.literal(true),
  generatedAt: z.number().int(),
  notifications: z.array(notificationSchema),
})
export type NotificationsListResponse = z.infer<typeof notificationsListResponseSchema>

// ── end B2 ──────────────────────────────────────────────────────────────────

// ── Phase 1 (B1): document editing, receipts, returns, statements, ──────
// ── recurring invoices, global search, party summaries ────────────────────
//
// Every amount is a decimal string; base amounts are IDR. Dates are unix
// seconds. See the main-side services for the full semantics:
//   src/main/sales/{service,credit-notes,statement}.ts
//   src/main/purchasing/{service,debit-notes,statement}.ts
//   src/main/recurring/service.ts, src/main/search/service.ts

const invoiceLineInputSchema = z.object({
  itemId: z.string().min(1),
  qty: positiveDecimal(),
  unitPrice: nonNegativeDecimal(),
  taxRate: taxRateDecimal().optional(),
  taxCodeId: taxCodeIdSchema,
})

/** sales:updateInvoice — DRAFT only; omitted fields keep their value. */
export const salesUpdateInvoiceRequestSchema = z.object({
  invoiceId: z.string().min(1),
  customerId: z.string().min(1).optional(),
  currencyCode: z.string().min(1).optional(),
  /** null unlinks; a different id releases the old SO and consumes the new one. */
  salesOrderId: z.string().min(1).nullable().optional(),
  fxRateLocked: positiveDecimal().optional(),
  lines: z.array(invoiceLineInputSchema).min(1).max(500).optional(),
  issuedAtUtc: z.number().int().nonnegative().optional(),
  /** Omitted + (issuedAtUtc or customer changed) ⇒ re-derived from payment terms. */
  dueAtUtc: z.number().int().nonnegative().optional(),
  pricesIncludeTax: pricesIncludeTaxSchema,
})
export type SalesUpdateInvoiceRequest = z.infer<typeof salesUpdateInvoiceRequestSchema>
export const salesUpdateInvoiceResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), invoice: salesInvoiceSchema }),
  salesErrorSchema,
])
export type SalesUpdateInvoiceResponse = z.infer<typeof salesUpdateInvoiceResponseSchema>

/** sales:deleteInvoice — DRAFT only; soft delete; frees a linked SO / quote. */
export const salesDeleteInvoiceRequestSchema = z.object({ invoiceId: z.string().min(1) })
export type SalesDeleteInvoiceRequest = z.infer<typeof salesDeleteInvoiceRequestSchema>
export const salesDeleteInvoiceResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true) }),
  salesErrorSchema,
])
export type SalesDeleteInvoiceResponse = z.infer<typeof salesDeleteInvoiceResponseSchema>

/** sales:deleteQuote — DRAFT (or rejected) only; soft delete; refuses when already invoiced. */
export const salesDeleteQuoteRequestSchema = z.object({ id: z.string().min(1) })
export type SalesDeleteQuoteRequest = z.infer<typeof salesDeleteQuoteRequestSchema>
export const salesDeleteQuoteResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true) }),
  salesErrorSchema,
])
export type SalesDeleteQuoteResponse = z.infer<typeof salesDeleteQuoteResponseSchema>

/** sales:deleteOrder — DRAFT only; soft delete; refuses when referenced by an invoice. */
export const salesDeleteOrderRequestSchema = z.object({ id: z.string().min(1) })
export type SalesDeleteOrderRequest = z.infer<typeof salesDeleteOrderRequestSchema>
export const salesDeleteOrderResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true) }),
  salesErrorSchema,
])
export type SalesDeleteOrderResponse = z.infer<typeof salesDeleteOrderResponseSchema>

/** sales:updateQuote / sales:updateOrder — DRAFT only; lines replace the stored ones. */
export const salesUpdateQuoteRequestSchema = z.object({
  id: z.string().min(1),
  customerId: z.string().min(1).optional(),
  currencyCode: z.string().min(1).optional(),
  lines: z.array(documentLineInputSchema).max(500).optional(),
})
export type SalesUpdateQuoteRequest = z.infer<typeof salesUpdateQuoteRequestSchema>
export const salesUpdateQuoteResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), quote: salesQuoteSchema }),
  salesErrorSchema,
])
export type SalesUpdateQuoteResponse = z.infer<typeof salesUpdateQuoteResponseSchema>

export const salesUpdateOrderRequestSchema = salesUpdateQuoteRequestSchema
export type SalesUpdateOrderRequest = z.infer<typeof salesUpdateOrderRequestSchema>
export const salesUpdateOrderResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), order: salesOrderSchema }),
  salesErrorSchema,
])
export type SalesUpdateOrderResponse = z.infer<typeof salesUpdateOrderResponseSchema>

/** sales:recordCustomerReceipt — one receipt split over several invoices (one transaction). */
export const salesRecordCustomerReceiptRequestSchema = z.object({
  customerId: z.string().min(1),
  paidAtUtc: z.number().int().nonnegative(),
  cashAccountCode: cashAccountCodeSchema,
  method: z.string().max(50).optional(),
  reference: z.string().max(200).optional(),
  allocations: z
    .array(z.object({ invoiceId: z.string().min(1), amount: positiveDecimal() }))
    .min(1)
    .max(200),
})
export type SalesRecordCustomerReceiptRequest = z.infer<
  typeof salesRecordCustomerReceiptRequestSchema
>
export const salesRecordCustomerReceiptResponseSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    payments: z.array(paymentReceivedSchema),
    invoices: z.array(salesInvoiceSchema),
  }),
  salesErrorSchema,
])
export type SalesRecordCustomerReceiptResponse = z.infer<
  typeof salesRecordCustomerReceiptResponseSchema
>

/** sales:listOpenInvoices — posted invoices of a customer with balanceDue > 0. */
export const salesListOpenInvoicesRequestSchema = z.object({ customerId: z.string().min(1) })
export type SalesListOpenInvoicesRequest = z.infer<typeof salesListOpenInvoicesRequestSchema>
export const salesListOpenInvoicesResponseSchema = z.object({
  ok: z.literal(true),
  invoices: z.array(salesInvoiceSchema),
})
export type SalesListOpenInvoicesResponse = z.infer<typeof salesListOpenInvoicesResponseSchema>

/** Statement row (kartu piutang / hutang). Bills reuse 'invoice', debit notes 'credit_note'. */
export const statementRowSchema = z.object({
  date: z.number().int(),
  documentNumber: z.string().nullable(),
  refType: z.enum([
    'invoice',
    'invoice_void',
    'payment',
    'payment_void',
    'credit_note',
    'credit_note_void',
  ]),
  refId: z.string(),
  reference: z.string().nullable(),
  currencyCode: z.string(),
  debit: z.string(),
  credit: z.string(),
  debitBase: z.string(),
  creditBase: z.string(),
  /** Running balance (base) after this row. */
  balanceBase: z.string(),
  /** Running balance in the row's currency after this row. */
  balance: z.string(),
})
export type StatementRow = z.infer<typeof statementRowSchema>

const currencyAmountSchema = z.object({ currencyCode: z.string(), amount: z.string() })

export const partyStatementSchema = z.object({
  partyId: z.string(),
  partyCode: z.string(),
  partyName: z.string(),
  from: z.number().int().nullable(),
  to: z.number().int().nullable(),
  baseCurrency: z.string(),
  openingBalanceBase: z.string(),
  closingBalanceBase: z.string(),
  openingBalances: z.array(currencyAmountSchema),
  closingBalances: z.array(currencyAmountSchema),
  rows: z.array(statementRowSchema),
})
export type PartyStatement = z.infer<typeof partyStatementSchema>

export const salesGetCustomerStatementRequestSchema = z.object({
  customerId: z.string().min(1),
  from: z.number().int().nonnegative().optional(),
  to: z.number().int().nonnegative().optional(),
})
export type SalesGetCustomerStatementRequest = z.infer<
  typeof salesGetCustomerStatementRequestSchema
>
export const salesGetCustomerStatementResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), statement: partyStatementSchema }),
  salesErrorSchema,
])
export type SalesGetCustomerStatementResponse = z.infer<
  typeof salesGetCustomerStatementResponseSchema
>

// Credit notes (Nota Kredit / Retur Penjualan)

export const creditNoteStatusSchema = z.enum(['draft', 'posted', 'void'])

export const creditNoteSchema = z.object({
  id: z.string(),
  documentNumber: z.string().nullable(),
  customerId: z.string(),
  customerName: z.string().nullable(),
  invoiceId: z.string().nullable(),
  invoiceDocumentNumber: z.string().nullable(),
  currencyCode: z.string(),
  fxRateLocked: z.string(),
  subtotal: z.string(),
  taxAmount: z.string(),
  total: z.string(),
  totalBase: z.string().nullable(),
  status: creditNoteStatusSchema,
  reason: z.string().nullable(),
  issuedAtUtc: z.number().int().nullable(),
  postedAtUtc: z.number().int().nullable(),
  voidedAtUtc: z.number().int().nullable(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
})
export type CreditNote = z.infer<typeof creditNoteSchema>

export const creditNoteLineSchema = z.object({
  id: z.string(),
  creditNoteId: z.string(),
  itemId: z.string().nullable(),
  description: z.string(),
  qty: z.string(),
  unitPrice: z.string(),
  taxRate: z.string(),
  /** The tax code used (design D5; present only when one was). */
  taxCodeId: z.string().optional(),
  lineSubtotal: z.string(),
  lineTax: z.string(),
  restock: z.boolean(),
})
export type CreditNoteLine = z.infer<typeof creditNoteLineSchema>

/**
 * sales:createCreditNote — DRAFT. With `invoiceId`: lines pick items from
 * the invoice (qty ≤ returnable; price/tax copied). Standalone: customerId
 * required, every line needs unitPrice. `restock` defaults to true when an
 * item is given.
 */
export const salesCreateCreditNoteRequestSchema = z.object({
  invoiceId: z.string().min(1).optional(),
  customerId: z.string().min(1).optional(),
  currencyCode: z.string().min(1).optional(),
  fxRateLocked: positiveDecimal().optional(),
  issuedAtUtc: z.number().int().nonnegative().optional(),
  reason: z.string().max(500).optional(),
  pricesIncludeTax: pricesIncludeTaxSchema,
  lines: z
    .array(
      z.object({
        itemId: z.string().min(1).optional(),
        description: z.string().max(500).optional(),
        qty: positiveDecimal(),
        unitPrice: nonNegativeDecimal().optional(),
        taxRate: taxRateDecimal().optional(),
        taxCodeId: taxCodeIdSchema,
        restock: z.boolean().optional(),
      })
    )
    .min(1)
    .max(500),
})
export type SalesCreateCreditNoteRequest = z.infer<typeof salesCreateCreditNoteRequestSchema>

const creditNoteResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), creditNote: creditNoteSchema }),
  salesErrorSchema,
])
export const salesCreateCreditNoteResponseSchema = creditNoteResponseSchema
export type SalesCreateCreditNoteResponse = z.infer<typeof salesCreateCreditNoteResponseSchema>

export const salesPostCreditNoteRequestSchema = z.object({ creditNoteId: z.string().min(1) })
export type SalesPostCreditNoteRequest = z.infer<typeof salesPostCreditNoteRequestSchema>
export const salesPostCreditNoteResponseSchema = creditNoteResponseSchema
export type SalesPostCreditNoteResponse = z.infer<typeof salesPostCreditNoteResponseSchema>

export const salesVoidCreditNoteRequestSchema = z.object({ creditNoteId: z.string().min(1) })
export type SalesVoidCreditNoteRequest = z.infer<typeof salesVoidCreditNoteRequestSchema>
export const salesVoidCreditNoteResponseSchema = creditNoteResponseSchema
export type SalesVoidCreditNoteResponse = z.infer<typeof salesVoidCreditNoteResponseSchema>

export const salesListCreditNotesRequestSchema = z.object({
  customerId: z.string().min(1).optional(),
  invoiceId: z.string().min(1).optional(),
  status: z.array(creditNoteStatusSchema).max(3).optional(),
  limit: z.number().int().nonnegative().optional(),
  offset: z.number().int().nonnegative().optional(),
})
export type SalesListCreditNotesRequest = z.infer<typeof salesListCreditNotesRequestSchema>
export const salesListCreditNotesResponseSchema = z.object({
  ok: z.literal(true),
  creditNotes: z.array(creditNoteSchema),
})
export type SalesListCreditNotesResponse = z.infer<typeof salesListCreditNotesResponseSchema>

export const salesGetCreditNoteRequestSchema = z.object({ id: z.string().min(1) })
export type SalesGetCreditNoteRequest = z.infer<typeof salesGetCreditNoteRequestSchema>
export const salesGetCreditNoteResponseSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    creditNote: creditNoteSchema,
    lines: z.array(creditNoteLineSchema),
  }),
  salesErrorSchema,
])
export type SalesGetCreditNoteResponse = z.infer<typeof salesGetCreditNoteResponseSchema>

/** sales:getReturnableLines — per item: invoiced / already returned / still returnable. */
export const salesGetReturnableLinesRequestSchema = z.object({ invoiceId: z.string().min(1) })
export type SalesGetReturnableLinesRequest = z.infer<typeof salesGetReturnableLinesRequestSchema>
export const salesGetReturnableLinesResponseSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    lines: z.array(
      z.object({
        itemId: z.string(),
        itemName: z.string().nullable(),
        unitPrice: z.string(),
        taxRate: z.string(),
        invoicedQty: z.string(),
        returnedQty: z.string(),
        returnableQty: z.string(),
      })
    ),
  }),
  salesErrorSchema,
])
export type SalesGetReturnableLinesResponse = z.infer<typeof salesGetReturnableLinesResponseSchema>

// Purchasing mirrors

export const purchasingUpdateVendorBillRequestSchema = z.object({
  billId: z.string().min(1),
  supplierId: z.string().min(1).optional(),
  currencyCode: z.string().min(1).optional(),
  purchaseOrderId: z.string().min(1).nullable().optional(),
  fxRateLocked: positiveDecimal().optional(),
  lines: z
    .array(
      z.object({
        itemId: z.string().min(1),
        qty: positiveDecimal(),
        unitCost: nonNegativeDecimal(),
        taxRate: taxRateDecimal().optional(),
        taxCodeId: taxCodeIdSchema,
      })
    )
    .min(1)
    .max(500)
    .optional(),
  issuedAtUtc: z.number().int().nonnegative().optional(),
  dueAtUtc: z.number().int().nonnegative().optional(),
  pricesIncludeTax: pricesIncludeTaxSchema,
})
export type PurchasingUpdateVendorBillRequest = z.infer<
  typeof purchasingUpdateVendorBillRequestSchema
>
export const purchasingUpdateVendorBillResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), vendorBill: vendorBillSchema }),
  purchasingErrorSchema,
])
export type PurchasingUpdateVendorBillResponse = z.infer<
  typeof purchasingUpdateVendorBillResponseSchema
>

export const purchasingDeleteVendorBillRequestSchema = z.object({ billId: z.string().min(1) })
export type PurchasingDeleteVendorBillRequest = z.infer<
  typeof purchasingDeleteVendorBillRequestSchema
>
export const purchasingDeleteVendorBillResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true) }),
  purchasingErrorSchema,
])
export type PurchasingDeleteVendorBillResponse = z.infer<
  typeof purchasingDeleteVendorBillResponseSchema
>

export const purchasingRecordSupplierPaymentRequestSchema = z.object({
  supplierId: z.string().min(1),
  paidAtUtc: z.number().int().nonnegative(),
  cashAccountCode: cashAccountCodeSchema,
  method: z.string().max(50).optional(),
  reference: z.string().max(200).optional(),
  allocations: z
    .array(z.object({ billId: z.string().min(1), amount: positiveDecimal() }))
    .min(1)
    .max(200),
})
export type PurchasingRecordSupplierPaymentRequest = z.infer<
  typeof purchasingRecordSupplierPaymentRequestSchema
>
export const purchasingRecordSupplierPaymentResponseSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    payments: z.array(paymentMadeSchema),
    vendorBills: z.array(vendorBillSchema),
  }),
  purchasingErrorSchema,
])
export type PurchasingRecordSupplierPaymentResponse = z.infer<
  typeof purchasingRecordSupplierPaymentResponseSchema
>

export const purchasingListOpenBillsRequestSchema = z.object({ supplierId: z.string().min(1) })
export type PurchasingListOpenBillsRequest = z.infer<typeof purchasingListOpenBillsRequestSchema>
export const purchasingListOpenBillsResponseSchema = z.object({
  ok: z.literal(true),
  vendorBills: z.array(vendorBillSchema),
})
export type PurchasingListOpenBillsResponse = z.infer<typeof purchasingListOpenBillsResponseSchema>

export const purchasingGetSupplierStatementRequestSchema = z.object({
  supplierId: z.string().min(1),
  from: z.number().int().nonnegative().optional(),
  to: z.number().int().nonnegative().optional(),
})
export type PurchasingGetSupplierStatementRequest = z.infer<
  typeof purchasingGetSupplierStatementRequestSchema
>
export const purchasingGetSupplierStatementResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), statement: partyStatementSchema }),
  purchasingErrorSchema,
])
export type PurchasingGetSupplierStatementResponse = z.infer<
  typeof purchasingGetSupplierStatementResponseSchema
>

export const debitNoteSchema = z.object({
  id: z.string(),
  documentNumber: z.string().nullable(),
  supplierId: z.string(),
  supplierName: z.string().nullable(),
  billId: z.string().nullable(),
  billDocumentNumber: z.string().nullable(),
  currencyCode: z.string(),
  fxRateLocked: z.string(),
  subtotal: z.string(),
  taxAmount: z.string(),
  total: z.string(),
  totalBase: z.string().nullable(),
  status: creditNoteStatusSchema,
  reason: z.string().nullable(),
  issuedAtUtc: z.number().int().nullable(),
  postedAtUtc: z.number().int().nullable(),
  voidedAtUtc: z.number().int().nullable(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
})
export type DebitNote = z.infer<typeof debitNoteSchema>

export const debitNoteLineSchema = z.object({
  id: z.string(),
  debitNoteId: z.string(),
  itemId: z.string().nullable(),
  description: z.string(),
  qty: z.string(),
  unitCost: z.string(),
  taxRate: z.string(),
  /** The tax code used (design D5; present only when one was). */
  taxCodeId: z.string().optional(),
  lineSubtotal: z.string(),
  lineTax: z.string(),
  restock: z.boolean(),
})
export type DebitNoteLine = z.infer<typeof debitNoteLineSchema>

export const purchasingCreateDebitNoteRequestSchema = z.object({
  billId: z.string().min(1).optional(),
  supplierId: z.string().min(1).optional(),
  currencyCode: z.string().min(1).optional(),
  fxRateLocked: positiveDecimal().optional(),
  issuedAtUtc: z.number().int().nonnegative().optional(),
  reason: z.string().max(500).optional(),
  pricesIncludeTax: pricesIncludeTaxSchema,
  lines: z
    .array(
      z.object({
        itemId: z.string().min(1).optional(),
        description: z.string().max(500).optional(),
        qty: positiveDecimal(),
        unitCost: nonNegativeDecimal().optional(),
        taxRate: taxRateDecimal().optional(),
        taxCodeId: taxCodeIdSchema,
        restock: z.boolean().optional(),
      })
    )
    .min(1)
    .max(500),
})
export type PurchasingCreateDebitNoteRequest = z.infer<
  typeof purchasingCreateDebitNoteRequestSchema
>

const debitNoteResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), debitNote: debitNoteSchema }),
  purchasingErrorSchema,
])
export const purchasingCreateDebitNoteResponseSchema = debitNoteResponseSchema
export type PurchasingCreateDebitNoteResponse = z.infer<
  typeof purchasingCreateDebitNoteResponseSchema
>

export const purchasingPostDebitNoteRequestSchema = z.object({ debitNoteId: z.string().min(1) })
export type PurchasingPostDebitNoteRequest = z.infer<typeof purchasingPostDebitNoteRequestSchema>
export const purchasingPostDebitNoteResponseSchema = debitNoteResponseSchema
export type PurchasingPostDebitNoteResponse = z.infer<typeof purchasingPostDebitNoteResponseSchema>

export const purchasingVoidDebitNoteRequestSchema = z.object({ debitNoteId: z.string().min(1) })
export type PurchasingVoidDebitNoteRequest = z.infer<typeof purchasingVoidDebitNoteRequestSchema>
export const purchasingVoidDebitNoteResponseSchema = debitNoteResponseSchema
export type PurchasingVoidDebitNoteResponse = z.infer<typeof purchasingVoidDebitNoteResponseSchema>

export const purchasingListDebitNotesRequestSchema = z.object({
  supplierId: z.string().min(1).optional(),
  billId: z.string().min(1).optional(),
  status: z.array(creditNoteStatusSchema).max(3).optional(),
  limit: z.number().int().nonnegative().optional(),
  offset: z.number().int().nonnegative().optional(),
})
export type PurchasingListDebitNotesRequest = z.infer<typeof purchasingListDebitNotesRequestSchema>
export const purchasingListDebitNotesResponseSchema = z.object({
  ok: z.literal(true),
  debitNotes: z.array(debitNoteSchema),
})
export type PurchasingListDebitNotesResponse = z.infer<
  typeof purchasingListDebitNotesResponseSchema
>

export const purchasingGetDebitNoteRequestSchema = z.object({ id: z.string().min(1) })
export type PurchasingGetDebitNoteRequest = z.infer<typeof purchasingGetDebitNoteRequestSchema>
export const purchasingGetDebitNoteResponseSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    debitNote: debitNoteSchema,
    lines: z.array(debitNoteLineSchema),
  }),
  purchasingErrorSchema,
])
export type PurchasingGetDebitNoteResponse = z.infer<typeof purchasingGetDebitNoteResponseSchema>

export const purchasingGetReturnableLinesRequestSchema = z.object({ billId: z.string().min(1) })
export type PurchasingGetReturnableLinesRequest = z.infer<
  typeof purchasingGetReturnableLinesRequestSchema
>
export const purchasingGetReturnableLinesResponseSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    lines: z.array(
      z.object({
        itemId: z.string(),
        itemName: z.string().nullable(),
        unitCost: z.string(),
        taxRate: z.string(),
        billedQty: z.string(),
        returnedQty: z.string(),
        returnableQty: z.string(),
      })
    ),
  }),
  purchasingErrorSchema,
])
export type PurchasingGetReturnableLinesResponse = z.infer<
  typeof purchasingGetReturnableLinesResponseSchema
>

// Party summaries (customer / supplier detail header)

export const partySummarySchema = z.object({
  partyId: z.string(),
  baseCurrency: z.string(),
  /** Net receivable (customer) / payable (supplier), base. */
  outstandingBase: z.string(),
  /** Open balance of posted documents past due, base. */
  overdueBase: z.string(),
  /** Posted documents with balanceDue > 0. */
  openDocumentCount: z.number().int().nonnegative(),
  lastActivityAt: z.number().int().nullable(),
})
export type PartySummary = z.infer<typeof partySummarySchema>

const mastersSummaryErrorSchema = z.object({
  ok: z.literal(false),
  code: z.enum(['MASTERS_CUSTOMER_NOT_FOUND', 'MASTERS_SUPPLIER_NOT_FOUND']),
  message: z.string(),
})

export const mastersGetCustomerSummaryRequestSchema = z.object({ customerId: z.string().min(1) })
export type MastersGetCustomerSummaryRequest = z.infer<
  typeof mastersGetCustomerSummaryRequestSchema
>
export const mastersGetCustomerSummaryResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), summary: partySummarySchema }),
  mastersSummaryErrorSchema,
])
export type MastersGetCustomerSummaryResponse = z.infer<
  typeof mastersGetCustomerSummaryResponseSchema
>

export const mastersGetSupplierSummaryRequestSchema = z.object({ supplierId: z.string().min(1) })
export type MastersGetSupplierSummaryRequest = z.infer<
  typeof mastersGetSupplierSummaryRequestSchema
>
export const mastersGetSupplierSummaryResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), summary: partySummarySchema }),
  mastersSummaryErrorSchema,
])
export type MastersGetSupplierSummaryResponse = z.infer<
  typeof mastersGetSupplierSummaryResponseSchema
>

// Recurring invoices

const localDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)

export const recurringLineSchema = z.object({
  itemId: z.string().min(1),
  qty: positiveDecimal(),
  unitPrice: nonNegativeDecimal(),
  taxRate: taxRateDecimal().optional(),
  taxCodeId: taxCodeIdSchema,
})

export const recurringTemplateSchema = z.object({
  id: z.string(),
  customerId: z.string(),
  customerName: z.string().nullable(),
  currencyCode: z.string(),
  lines: z.array(
    z.object({
      itemId: z.string(),
      qty: z.string(),
      unitPrice: z.string(),
      taxRate: z.string().optional(),
      taxCodeId: z.string().optional(),
    })
  ),
  /** True when the line prices include tax (only set when true). */
  pricesIncludeTax: z.boolean().optional(),
  interval: z.enum(['weekly', 'monthly']),
  nextRunDate: z.string(),
  endDate: z.string().nullable(),
  isActive: z.boolean(),
  lastInvoiceId: z.string().nullable(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
})
export type RecurringTemplate = z.infer<typeof recurringTemplateSchema>

const recurringErrorSchema = z.object({
  ok: z.literal(false),
  code: z.enum(['RECURRING_NOT_FOUND', 'RECURRING_INVALID_INPUT']),
  message: z.string(),
})

export const recurringListRequestSchema = z.object({ customerId: z.string().min(1).optional() })
export type RecurringListRequest = z.infer<typeof recurringListRequestSchema>
export const recurringListResponseSchema = z.object({
  ok: z.literal(true),
  templates: z.array(recurringTemplateSchema),
})
export type RecurringListResponse = z.infer<typeof recurringListResponseSchema>

export const recurringCreateRequestSchema = z.object({
  customerId: z.string().min(1),
  currencyCode: z.string().min(1),
  lines: z.array(recurringLineSchema).min(1).max(200),
  pricesIncludeTax: pricesIncludeTaxSchema,
  interval: z.enum(['weekly', 'monthly']),
  /** First run date (local 'YYYY-MM-DD'). */
  nextRunDate: localDateSchema,
  endDate: localDateSchema.nullable().optional(),
  isActive: z.boolean().optional(),
})
export type RecurringCreateRequest = z.infer<typeof recurringCreateRequestSchema>
const recurringTemplateResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), template: recurringTemplateSchema }),
  recurringErrorSchema,
])
export const recurringCreateResponseSchema = recurringTemplateResponseSchema
export type RecurringCreateResponse = z.infer<typeof recurringCreateResponseSchema>

export const recurringUpdateRequestSchema = z.object({
  id: z.string().min(1),
  customerId: z.string().min(1).optional(),
  currencyCode: z.string().min(1).optional(),
  lines: z.array(recurringLineSchema).min(1).max(200).optional(),
  pricesIncludeTax: pricesIncludeTaxSchema,
  interval: z.enum(['weekly', 'monthly']).optional(),
  nextRunDate: localDateSchema.optional(),
  endDate: localDateSchema.nullable().optional(),
  isActive: z.boolean().optional(),
})
export type RecurringUpdateRequest = z.infer<typeof recurringUpdateRequestSchema>
export const recurringUpdateResponseSchema = recurringTemplateResponseSchema
export type RecurringUpdateResponse = z.infer<typeof recurringUpdateResponseSchema>

export const recurringDeleteRequestSchema = z.object({ id: z.string().min(1) })
export type RecurringDeleteRequest = z.infer<typeof recurringDeleteRequestSchema>
export const recurringDeleteResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true) }),
  recurringErrorSchema,
])
export type RecurringDeleteResponse = z.infer<typeof recurringDeleteResponseSchema>

/** recurring:runDue — create DRAFT invoices for every due template (today default = local date). */
export const recurringRunDueRequestSchema = z.object({ today: localDateSchema.optional() })
export type RecurringRunDueRequest = z.infer<typeof recurringRunDueRequestSchema>
export const recurringRunDueResponseSchema = z.object({
  ok: z.literal(true),
  created: z.array(
    z.object({ templateId: z.string(), invoiceId: z.string(), runDate: z.string() })
  ),
  errors: z.array(z.object({ templateId: z.string(), message: z.string() })),
})
export type RecurringRunDueResponse = z.infer<typeof recurringRunDueResponseSchema>

// Global search

export const searchHitSchema = z.object({
  entity: z.enum([
    'customer',
    'supplier',
    'item',
    'invoice',
    'bill',
    'quote',
    'order',
    'purchase_order',
    'credit_note',
    'debit_note',
  ]),
  id: z.string(),
  title: z.string(),
  subtitle: z.string().nullable(),
  /** Document status code (documents only). */
  status: z.string().nullable(),
  /** Phase-2 route key; `id` is the route parameter. */
  route: z.enum([
    'customerDetail',
    'supplierDetail',
    'itemDetail',
    'invoiceDetail',
    'billDetail',
    'quoteDetail',
    'orderDetail',
    'poDetail',
    'creditNoteDetail',
    'debitNoteDetail',
  ]),
})
export type SearchHit = z.infer<typeof searchHitSchema>

export const searchGlobalRequestSchema = z.object({
  query: z.string().max(100),
  /** Hits per entity group (default 5, max 25). */
  limit: z.number().int().min(1).max(25).optional(),
})
export type SearchGlobalRequest = z.infer<typeof searchGlobalRequestSchema>
export const searchGlobalResponseSchema = z.object({
  ok: z.literal(true),
  groups: z.array(
    z.object({ entity: searchHitSchema.shape.entity, hits: z.array(searchHitSchema) })
  ),
})
export type SearchGlobalResponse = z.infer<typeof searchGlobalResponseSchema>

// ── Channel registry ─────────────────────────────────────────────────────

/**
 * Generic description of one IPC channel: the channel name as a literal,
 * the parsed request type, and the parsed response type. Use this as a
 * compile-time hint when wrapping a channel in a typed helper.
 *
 * The runtime registry below (`ipcChannels`) is the actual source of
 * truth — `validateIpcArgs` consults it directly.
 */
export interface IpcChannel<Req, Res> {
  readonly channel: string
  readonly request: Req
  readonly response: Res
}

/**
 * Discriminated result returned by `validateIpcArgs`. The preload
 * branches on `.ok` — `true` means the payload was Zod-validated and
 * safe to send to main, `false` means the payload failed schema
 * validation (or the channel name is unknown).
 */
export type IpcValidationOk<T> = { readonly ok: true; readonly data: T }
export type IpcValidationErr = {
  readonly ok: false
  readonly error: string
  readonly issues: ReadonlyArray<{ readonly path: string; readonly message: string }>
}
export type IpcValidationResult<T> = IpcValidationOk<T> | IpcValidationErr

/**
 * Runtime registry of every IPC channel the renderer may invoke.
 *
 * Keep this list small and obvious — every entry must have a paired
 * `ipcMain.handle(...)` in `src/main/ipc/index.ts`. Adding a new
 * channel without updating both sides is a typecheck error because the
 * preload helper derives its method set from this object.
 */
export const ipcChannels = {
  'auth:login': {
    channel: 'auth:login',
    description: 'Authenticate a user; returns a session token + id + username + role',
    requestSchema: authLoginRequestSchema,
    responseSchema: authLoginResponseSchema,
  },
  'auth:validateSession': {
    channel: 'auth:validateSession',
    description:
      'Validate a persisted session token; returns the user when the session is still valid',
    requestSchema: authValidateSessionRequestSchema,
    responseSchema: authValidateSessionResponseSchema,
  },
  'auth:logout': {
    channel: 'auth:logout',
    description: 'Revoke a session token (idempotent)',
    requestSchema: authLogoutRequestSchema,
    responseSchema: authLogoutResponseSchema,
  },
  'auth:lock': {
    channel: 'auth:lock',
    description:
      'Idle lock: unbind the caller session in main and revoke the token (unlock = full re-login)',
    requestSchema: authLockRequestSchema,
    responseSchema: authLockResponseSchema,
  },
  'auth:needsSetup': {
    channel: 'auth:needsSetup',
    description: 'First-run check: true while no user exists yet',
    requestSchema: authNeedsSetupRequestSchema,
    responseSchema: authNeedsSetupResponseSchema,
  },
  'auth:createInitialAdmin': {
    channel: 'auth:createInitialAdmin',
    description:
      'First-run only: create the first administrator (refused once any user exists) and sign in',
    requestSchema: authCreateInitialAdminRequestSchema,
    responseSchema: authCreateInitialAdminResponseSchema,
  },
  'auth:getMode': {
    channel: 'auth:getMode',
    description: 'Single-user mode: one active admin + auto sign-in preference',
    requestSchema: authGetModeRequestSchema,
    responseSchema: authGetModeResponseSchema,
  },
  'auth:getRecoveryStatus': {
    channel: 'auth:getRecoveryStatus',
    description: 'When the signed-in administrator created their recovery code (null = none)',
    requestSchema: authGetRecoveryStatusRequestSchema,
    responseSchema: authGetRecoveryStatusResponseSchema,
  },
  'auth:createRecoveryCode': {
    channel: 'auth:createRecoveryCode',
    description: 'Create or replace the own recovery code (needs the current password)',
    requestSchema: authCreateRecoveryCodeRequestSchema,
    responseSchema: authCreateRecoveryCodeResponseSchema,
  },
  'auth:resetWithRecoveryCode': {
    channel: 'auth:resetWithRecoveryCode',
    description: 'Forgot password: set a new one with the recovery code',
    requestSchema: authResetWithRecoveryCodeRequestSchema,
    responseSchema: authResetWithRecoveryCodeResponseSchema,
  },
  'onboarding:getStatus': {
    channel: 'onboarding:getStatus',
    description: 'Getting-started checklist: company profile, first records, backups',
    requestSchema: onboardingGetStatusRequestSchema,
    responseSchema: onboardingGetStatusResponseSchema,
  },
  'auth:autoLogin': {
    channel: 'auth:autoLogin',
    description: 'Single-user mode: sign the sole active admin in without a password',
    requestSchema: authAutoLoginRequestSchema,
    responseSchema: authAutoLoginResponseSchema,
  },
  'inventory:listItems': {
    channel: 'inventory:listItems',
    description: 'List inventory master items from the items table with optional pagination',
    requestSchema: inventoryListItemsRequestSchema,
    responseSchema: inventoryListItemsResponseSchema,
  },
  'inventory:createItem': {
    channel: 'inventory:createItem',
    description: 'Create an inventory master item',
    requestSchema: inventoryCreateItemRequestSchema,
    responseSchema: inventoryCreateItemResponseSchema,
  },
  'inventory:updateItem': {
    channel: 'inventory:updateItem',
    description: 'Update an existing inventory master item',
    requestSchema: inventoryUpdateItemRequestSchema,
    responseSchema: inventoryUpdateItemResponseSchema,
  },

  'inventory:softDeleteItem': {
    channel: 'inventory:softDeleteItem',
    description:
      'Soft-delete an inventory item (sets deleted_at; never physically removes the row)',
    requestSchema: inventorySoftDeleteItemRequestSchema,
    responseSchema: inventorySoftDeleteItemResponseSchema,
  },
  'inventory:receiveStock': {
    channel: 'inventory:receiveStock',
    description: 'Receive stock into a warehouse (stock-in movement + moving-average cost)',
    requestSchema: inventoryReceiveStockRequestSchema,
    responseSchema: inventoryReceiveStockResponseSchema,
  },
  'inventory:issueStock': {
    channel: 'inventory:issueStock',
    description: 'Issue stock out of a warehouse (stock-out movement)',
    requestSchema: inventoryIssueStockRequestSchema,
    responseSchema: inventoryIssueStockResponseSchema,
  },
  'inventory:getStockLevel': {
    channel: 'inventory:getStockLevel',
    description: 'Read the current on-hand quantity + average cost for an item/warehouse pair',
    requestSchema: inventoryGetStockLevelRequestSchema,
    responseSchema: inventoryGetStockLevelResponseSchema,
  },
  'inventory:listStockLevels': {
    channel: 'inventory:listStockLevels',
    description: 'List all stock levels, optionally filtered by warehouse',
    requestSchema: inventoryListStockLevelsRequestSchema,
    responseSchema: inventoryListStockLevelsResponseSchema,
  },
  'inventory:listStockMovements': {
    channel: 'inventory:listStockMovements',
    description: 'List recent stock movements for an item',
    requestSchema: inventoryListStockMovementsRequestSchema,
    responseSchema: inventoryListStockMovementsResponseSchema,
  },
  'inventory:getDefaultWarehouse': {
    channel: 'inventory:getDefaultWarehouse',
    description:
      'Resolve the V1 default warehouse (code=MAIN) and return its row id. Renderer must call this on mount so the receive / issue forms submit a valid warehouse_id, not the bare "MAIN" code (FK constraint on stock_movements.warehouse_id → warehouses.id).',
    requestSchema: inventoryGetDefaultWarehouseRequestSchema,
    responseSchema: inventoryGetDefaultWarehouseResponseSchema,
  },
  'masters:listCustomers': {
    channel: 'masters:listCustomers',
    description: 'List customers with optional pagination + includeDeleted flag',
    requestSchema: mastersListCustomersRequestSchema,
    responseSchema: mastersListCustomersResponseSchema,
  },
  'masters:saveCustomer': {
    channel: 'masters:saveCustomer',
    description: 'Create or update a customer (presence of `id` switches create vs update)',
    requestSchema: mastersSaveCustomerRequestSchema,
    responseSchema: mastersSaveCustomerResponseSchema,
  },
  'masters:softDeleteCustomer': {
    channel: 'masters:softDeleteCustomer',
    description: 'Soft-delete a customer (sets deleted_at; never physically removes the row)',
    requestSchema: mastersSoftDeleteCustomerRequestSchema,
    responseSchema: mastersSoftDeleteCustomerResponseSchema,
  },
  'masters:listSuppliers': {
    channel: 'masters:listSuppliers',
    description: 'List suppliers with optional pagination + includeDeleted flag',
    requestSchema: mastersListSuppliersRequestSchema,
    responseSchema: mastersListSuppliersResponseSchema,
  },
  'masters:saveSupplier': {
    channel: 'masters:saveSupplier',
    description: 'Create or update a supplier (presence of `id` switches create vs update)',
    requestSchema: mastersSaveSupplierRequestSchema,
    responseSchema: mastersSaveSupplierResponseSchema,
  },
  'masters:softDeleteSupplier': {
    channel: 'masters:softDeleteSupplier',
    description: 'Soft-delete a supplier (sets deleted_at; never physically removes the row)',
    requestSchema: mastersSoftDeleteSupplierRequestSchema,
    responseSchema: mastersSoftDeleteSupplierResponseSchema,
  },
  'import:pickFile': {
    channel: 'import:pickFile',
    description:
      'Open a native file picker (xlsx/csv/json), detect format, return detected headers',
    requestSchema: importPickFileRequestSchema,
    responseSchema: importPickFileResponseSchema,
  },
  'import:saveMapping': {
    channel: 'import:saveMapping',
    description: 'Upsert a saved column-mapping by name (replaces if name exists)',
    requestSchema: importSaveMappingRequestSchema,
    responseSchema: importSaveMappingResponseSchema,
  },
  'import:listMappings': {
    channel: 'import:listMappings',
    description: 'List saved column-mappings, optionally filtered by entity',
    requestSchema: importListMappingsRequestSchema,
    responseSchema: importListMappingsResponseSchema,
  },
  'import:deleteMapping': {
    channel: 'import:deleteMapping',
    description: 'Remove a saved column-mapping by id (silent no-op if not found)',
    requestSchema: importDeleteMappingRequestSchema,
    responseSchema: importDeleteMappingResponseSchema,
  },
  'import:run': {
    channel: 'import:run',
    description:
      'Execute the import pipeline against a file with a column mapping (optionally dry-run)',
    requestSchema: importRunRequestSchema,
    responseSchema: importRunResponseSchema,
  },
  'import:previewRows': {
    channel: 'import:previewRows',
    description:
      'Preview the first N rows of a file after applying the column mapping (no DB write)',
    requestSchema: importPreviewRowsRequestSchema,
    responseSchema: importPreviewRowsResponseSchema,
  },
  'sales:listQuotes': {
    channel: 'sales:listQuotes',
    description: 'List sales quotes with optional pagination',
    requestSchema: salesListQuotesRequestSchema,
    responseSchema: salesListQuotesResponseSchema,
  },
  'sales:createQuote': {
    channel: 'sales:createQuote',
    description: 'Create a sales quote (draft)',
    requestSchema: salesCreateQuoteRequestSchema,
    responseSchema: salesCreateQuoteResponseSchema,
  },
  'sales:updateQuoteStatus': {
    channel: 'sales:updateQuoteStatus',
    description: 'Transition a quote through its legal status states',
    requestSchema: salesUpdateQuoteStatusRequestSchema,
    responseSchema: salesUpdateQuoteStatusResponseSchema,
  },
  'sales:listOrders': {
    channel: 'sales:listOrders',
    description: 'List sales orders with optional pagination',
    requestSchema: salesListOrdersRequestSchema,
    responseSchema: salesListOrdersResponseSchema,
  },
  'sales:createOrder': {
    channel: 'sales:createOrder',
    description: 'Create a sales order (draft)',
    requestSchema: salesCreateOrderRequestSchema,
    responseSchema: salesCreateOrderResponseSchema,
  },
  'sales:updateOrderStatus': {
    channel: 'sales:updateOrderStatus',
    description: 'Transition a sales order through its legal status states',
    requestSchema: salesUpdateOrderStatusRequestSchema,
    responseSchema: salesUpdateOrderStatusResponseSchema,
  },
  'sales:createInvoice': {
    channel: 'sales:createInvoice',
    description: 'Create an invoice from lines (draft) with per-line tax + FX snapshot',
    requestSchema: salesCreateInvoiceRequestSchema,
    responseSchema: salesCreateInvoiceResponseSchema,
  },
  'sales:listInvoices': {
    channel: 'sales:listInvoices',
    description: 'List sales invoices with optional pagination',
    requestSchema: salesListInvoicesRequestSchema,
    responseSchema: salesListInvoicesResponseSchema,
  },
  'sales:getInvoice': {
    channel: 'sales:getInvoice',
    description: 'Fetch one invoice plus its lines',
    requestSchema: salesGetInvoiceRequestSchema,
    responseSchema: salesGetInvoiceResponseSchema,
  },
  'sales:postInvoice': {
    channel: 'sales:postInvoice',
    description: 'Post an invoice (issues stock for each line in one transaction)',
    requestSchema: salesPostInvoiceRequestSchema,
    responseSchema: salesPostInvoiceResponseSchema,
  },
  'sales:recordPayment': {
    channel: 'sales:recordPayment',
    description: 'Record a payment against an invoice; flips to paid when fully settled',
    requestSchema: salesRecordPaymentRequestSchema,
    responseSchema: salesRecordPaymentResponseSchema,
  },
  'sales:voidInvoice': {
    channel: 'sales:voidInvoice',
    description: 'Void an unpaid posted invoice (restores stock)',
    requestSchema: salesVoidInvoiceRequestSchema,
    responseSchema: salesVoidInvoiceResponseSchema,
  },
  'sales:getARAgings': {
    channel: 'sales:getARAgings',
    description: 'AR aging buckets (0-30/31-60/61-90/90+) from posted unpaid invoices',
    requestSchema: salesGetAragingsRequestSchema,
    responseSchema: salesGetAragingsResponseSchema,
  },
  'sales:generateInvoicePdf': {
    channel: 'sales:generateInvoicePdf',
    description: 'Generate a printable invoice HTML (printToPDF wiring is a later todo)',
    requestSchema: salesGenerateInvoicePdfRequestSchema,
    responseSchema: salesGenerateInvoicePdfResponseSchema,
  },
  'purchasing:listPurchaseOrders': {
    channel: 'purchasing:listPurchaseOrders',
    description: 'List purchase orders with optional pagination',
    requestSchema: purchasingListPurchaseOrdersRequestSchema,
    responseSchema: purchasingListPurchaseOrdersResponseSchema,
  },
  'purchasing:createPurchaseOrder': {
    channel: 'purchasing:createPurchaseOrder',
    description: 'Create a purchase order (draft)',
    requestSchema: purchasingCreatePurchaseOrderRequestSchema,
    responseSchema: purchasingCreatePurchaseOrderResponseSchema,
  },
  'purchasing:updatePurchaseOrderStatus': {
    channel: 'purchasing:updatePurchaseOrderStatus',
    description: 'Transition a purchase order through its legal status states',
    requestSchema: purchasingUpdatePurchaseOrderStatusRequestSchema,
    responseSchema: purchasingUpdatePurchaseOrderStatusResponseSchema,
  },
  'purchasing:updatePurchaseOrder': {
    channel: 'purchasing:updatePurchaseOrder',
    description: 'Update an existing draft purchase order',
    requestSchema: purchasingUpdatePurchaseOrderRequestSchema,
    responseSchema: purchasingUpdatePurchaseOrderResponseSchema,
  },
  'purchasing:deletePurchaseOrder': {
    channel: 'purchasing:deletePurchaseOrder',
    description: 'Delete a purchase order that has no linked vendor bills',
    requestSchema: purchasingDeletePurchaseOrderRequestSchema,
    responseSchema: purchasingDeletePurchaseOrderResponseSchema,
  },
  'purchasing:createVendorBill': {
    channel: 'purchasing:createVendorBill',
    description: 'Create a vendor bill from lines (draft) with per-line tax + FX snapshot',
    requestSchema: purchasingCreateVendorBillRequestSchema,
    responseSchema: purchasingCreateVendorBillResponseSchema,
  },
  'purchasing:listVendorBills': {
    channel: 'purchasing:listVendorBills',
    description: 'List vendor bills with optional pagination',
    requestSchema: purchasingListVendorBillsRequestSchema,
    responseSchema: purchasingListVendorBillsResponseSchema,
  },
  'purchasing:getVendorBill': {
    channel: 'purchasing:getVendorBill',
    description: 'Fetch one vendor bill plus its lines',
    requestSchema: purchasingGetVendorBillRequestSchema,
    responseSchema: purchasingGetVendorBillResponseSchema,
  },
  'purchasing:postVendorBill': {
    channel: 'purchasing:postVendorBill',
    description: 'Post a vendor bill (receives stock for each line in one transaction)',
    requestSchema: purchasingPostVendorBillRequestSchema,
    responseSchema: purchasingPostVendorBillResponseSchema,
  },
  'purchasing:recordPaymentMade': {
    channel: 'purchasing:recordPaymentMade',
    description: 'Record a payment against a vendor bill; flips to paid when fully settled',
    requestSchema: purchasingRecordPaymentMadeRequestSchema,
    responseSchema: purchasingRecordPaymentMadeResponseSchema,
  },
  'purchasing:voidVendorBill': {
    channel: 'purchasing:voidVendorBill',
    description: 'Void an unpaid posted vendor bill (reverses received stock)',
    requestSchema: purchasingVoidVendorBillRequestSchema,
    responseSchema: purchasingVoidVendorBillResponseSchema,
  },
  'purchasing:getAPAgings': {
    channel: 'purchasing:getAPAgings',
    description: 'AP aging buckets (0-30/31-60/61-90/90+) from posted unpaid vendor bills',
    requestSchema: purchasingGetApagingsRequestSchema,
    responseSchema: purchasingGetApagingsResponseSchema,
  },
  'purchasing:generateBillPdf': {
    channel: 'purchasing:generateBillPdf',
    description: 'Generate a printable vendor-bill HTML (printToPDF wiring is a later todo)',
    requestSchema: purchasingGenerateBillPdfRequestSchema,
    responseSchema: purchasingGenerateBillPdfResponseSchema,
  },
  'accounting:listAccounts': {
    channel: 'accounting:listAccounts',
    description: 'List chart-of-accounts entries with optional includeInactive toggle',
    requestSchema: accountingListAccountsRequestSchema,
    responseSchema: accountingListAccountsResponseSchema,
  },
  'accounting:createAccount': {
    channel: 'accounting:createAccount',
    description:
      'Create a new chart-of-accounts entry (throws ACCOUNTING_ACCOUNT_CODE_EXISTS on duplicate code)',
    requestSchema: accountingCreateAccountRequestSchema,
    responseSchema: accountingCreateAccountResponseSchema,
  },
  'accounting:updateAccount': {
    channel: 'accounting:updateAccount',
    description: 'Update a chart-of-accounts entry by id (name / type / parentId)',
    requestSchema: accountingUpdateAccountRequestSchema,
    responseSchema: accountingUpdateAccountResponseSchema,
  },
  'accounting:deactivateAccount': {
    channel: 'accounting:deactivateAccount',
    description: 'Soft-deactivate a chart-of-accounts entry (sets is_active = 0)',
    requestSchema: accountingDeactivateAccountRequestSchema,
    responseSchema: accountingDeactivateAccountResponseSchema,
  },
  'accounting:postJournalEntry': {
    channel: 'accounting:postJournalEntry',
    description:
      'Post a balanced journal entry (Σdebit === Σcredit per currency). Throws ACCOUNTING_UNBALANCED_JOURNAL when the invariant is violated; NOTHING is persisted on rejection.',
    requestSchema: accountingPostJournalEntryRequestSchema,
    responseSchema: accountingPostJournalEntryResponseSchema,
  },
  'accounting:updateJournalEntry': {
    channel: 'accounting:updateJournalEntry',
    description: 'Update an existing journal entry (memo and lines)',
    requestSchema: accountingUpdateJournalEntryRequestSchema,
    responseSchema: accountingUpdateJournalEntryResponseSchema,
  },
  'accounting:listJournalEntries': {
    channel: 'accounting:listJournalEntries',
    description: 'List posted journal entries (newest first) with optional per-account filter',
    requestSchema: accountingListJournalEntriesRequestSchema,
    responseSchema: accountingListJournalEntriesResponseSchema,
  },
  'accounting:getJournalEntry': {
    channel: 'accounting:getJournalEntry',
    description: 'Fetch one journal entry plus its lines (null when soft-deleted)',
    requestSchema: accountingGetJournalEntryRequestSchema,
    responseSchema: accountingGetJournalEntryResponseSchema,
  },
  'accounting:getAccountBalance': {
    channel: 'accounting:getAccountBalance',
    description: 'Get the running balance (Σdebit − Σcredit) for an account at or before asOf',
    requestSchema: accountingGetAccountBalanceRequestSchema,
    responseSchema: accountingGetAccountBalanceResponseSchema,
  },
  'accounting:getARAgings': {
    channel: 'accounting:getARAgings',
    description:
      'AR aging buckets (0-30/31-60/61-90/90+) sourced from journal_entry_lines aggregated by the AR account (code 1200 by default)',
    requestSchema: accountingGetAragingsRequestSchema,
    responseSchema: accountingGetAragingsResponseSchema,
  },
  'accounting:getAPAgings': {
    channel: 'accounting:getAPAgings',
    description:
      'AP aging buckets (0-30/31-60/61-90/90+) sourced from journal_entry_lines aggregated by the AP account (code 2100 by default)',
    requestSchema: accountingGetApagingsRequestSchema,
    responseSchema: accountingGetApagingsResponseSchema,
  },
  'sales:getQuote': {
    channel: 'sales:getQuote',
    description: 'Read a sales quote with its server-side lines',
    requestSchema: salesGetQuoteRequestSchema,
    responseSchema: salesGetQuoteResponseSchema,
  },
  'sales:getOrder': {
    channel: 'sales:getOrder',
    description: 'Read a sales order with its server-side lines',
    requestSchema: salesGetOrderRequestSchema,
    responseSchema: salesGetOrderResponseSchema,
  },
  'sales:voidPayment': {
    channel: 'sales:voidPayment',
    description: 'Void a customer payment (reversing GL entry; re-opens a paid invoice)',
    requestSchema: salesVoidPaymentRequestSchema,
    responseSchema: salesVoidPaymentResponseSchema,
  },
  'sales:listInvoicePayments': {
    channel: 'sales:listInvoicePayments',
    description:
      'List every payment applied to an invoice (voided ones flagged) for the detail panel',
    requestSchema: salesListInvoicePaymentsRequestSchema,
    responseSchema: salesListInvoicePaymentsResponseSchema,
  },
  'purchasing:getPurchaseOrder': {
    channel: 'purchasing:getPurchaseOrder',
    description: 'Read a purchase order with its server-side lines',
    requestSchema: purchasingGetPurchaseOrderRequestSchema,
    responseSchema: purchasingGetPurchaseOrderResponseSchema,
  },
  'purchasing:voidPaymentMade': {
    channel: 'purchasing:voidPaymentMade',
    description: 'Void a supplier payment (reversing GL entry; re-opens a paid bill)',
    requestSchema: purchasingVoidPaymentMadeRequestSchema,
    responseSchema: purchasingVoidPaymentMadeResponseSchema,
  },
  'purchasing:listBillPayments': {
    channel: 'purchasing:listBillPayments',
    description:
      'List every payment applied to a vendor bill (voided ones flagged) for the detail panel',
    requestSchema: purchasingListBillPaymentsRequestSchema,
    responseSchema: purchasingListBillPaymentsResponseSchema,
  },
  'accounting:getTrialBalance': {
    channel: 'accounting:getTrialBalance',
    description: 'Trial balance in the base currency computed in main over every journal line',
    requestSchema: accountingGetTrialBalanceRequestSchema,
    responseSchema: accountingGetTrialBalanceResponseSchema,
  },
  'accounting:closePeriod': {
    channel: 'accounting:closePeriod',
    description: 'Admin: set (or clear) the closed-through date for period locking',
    requestSchema: accountingClosePeriodRequestSchema,
    responseSchema: accountingClosePeriodResponseSchema,
  },
  'accounting:getClosedPeriod': {
    channel: 'accounting:getClosedPeriod',
    description: 'Read the current closed-through date (null = no period closed)',
    requestSchema: accountingGetClosedPeriodRequestSchema,
    responseSchema: accountingGetClosedPeriodResponseSchema,
  },
  'sequences:list': {
    channel: 'sequences:list',
    description: 'List document-number / master-code sequences with a preview of the next code',
    requestSchema: sequencesListRequestSchema,
    responseSchema: sequencesListResponseSchema,
  },
  'sequences:update': {
    channel: 'sequences:update',
    description: 'Admin: update a sequence pattern / next number / reset policy',
    requestSchema: sequencesUpdateRequestSchema,
    responseSchema: sequencesUpdateResponseSchema,
  },
  'sequences:peek': {
    channel: 'sequences:peek',
    description: 'Preview the next code of a sequence without consuming it',
    requestSchema: sequencesPeekRequestSchema,
    responseSchema: sequencesPeekResponseSchema,
  },
  'app:healthcheck': {
    channel: 'app:healthcheck',
    description: 'Smoke-check the main process; returns app version + runtime tag',
    requestSchema: appHealthcheckRequestSchema,
    responseSchema: appHealthcheckResponseSchema,
  },
  'app:setUiLocale': {
    channel: 'app:setUiLocale',
    description:
      "Save the UI language so the next launch sets Chromium's --lang (native date pickers) to match",
    requestSchema: appSetUiLocaleRequestSchema,
    responseSchema: appSetUiLocaleResponseSchema,
  },
  'reports:toPdf': {
    channel: 'reports:toPdf',
    description:
      'Render a printable HTML document (built by the renderer from a list page) into a PDF via webContents.printToPDF, with a 30s timeout and an HTML fallback when the PDF generator is unavailable',
    requestSchema: reportsToPdfRequestSchema,
    responseSchema: reportsToPdfResponseSchema,
  },
  'reports:print': {
    channel: 'reports:print',
    description:
      'Open the OS print dialog for a renderer-built HTML document, rendered in a hidden sandboxed offscreen window (no scripts, no network)',
    requestSchema: reportsPrintRequestSchema,
    responseSchema: reportsPrintResponseSchema,
  },
  'settings:get': {
    channel: 'settings:get',
    description:
      'Return the full snapshot of the `settings` table as a list of { key, value, updatedAt } entries; the Settings page reads it on mount to populate the locale/currency/module toggles',
    requestSchema: settingsGetRequestSchema,
    responseSchema: settingsGetResponseSchema,
  },
  'settings:set': {
    channel: 'settings:set',
    description:
      'Upsert a single (key, value) row in the `settings` table; emits an audit_log entry on actual value change so every preference flip is recorded',
    requestSchema: settingsSetRequestSchema,
    responseSchema: settingsSetResponseSchema,
  },
  'fx:listRates': {
    channel: 'fx:listRates',
    description:
      'List recent fx_rates rows (most recent first) so the Settings ▸ FX Rates tab can render a read-only table',
    requestSchema: fxListRatesRequestSchema,
    responseSchema: fxListRatesResponseSchema,
  },
  'fx:refresh': {
    channel: 'fx:refresh',
    description:
      'Trigger a manual FX rate refresh; in V1 always runs in stub mode (writes one fixed USD→IDR row, source "stub") via the todo-11 refreshFxRates() service',
    requestSchema: fxRefreshRequestSchema,
    responseSchema: fxRefreshResponseSchema,
  },
  'fx:quote': {
    channel: 'fx:quote',
    description:
      'Current rate (IDR per 1 unit) a new document in the given currency would lock; null when none recorded',
    requestSchema: fxQuoteRequestSchema,
    responseSchema: fxQuoteResponseSchema,
  },
  'fx:setRate': {
    channel: 'fx:setRate',
    description:
      'Admin: record a manual exchange rate (quote per 1 base) in fx_rates so foreign-currency documents can lock a rate',
    requestSchema: fxSetRateRequestSchema,
    responseSchema: fxSetRateResponseSchema,
  },
  'audit:list': {
    channel: 'audit:list',
    description:
      'Admin-only paginated, filtered read of the audit_log table (joined to users.username). Read-only — there is no audit:update / audit:delete channel by design.',
    requestSchema: auditListRequestSchema,
    responseSchema: auditListResponseSchema,
  },
  'audit:entities': {
    channel: 'audit:entities',
    description:
      'Admin-only enumeration of the distinct entity values currently present in audit_log (sorted ascending). Drives the audit viewer entity filter dropdown.',
    requestSchema: auditListEntitiesRequestSchema,
    responseSchema: auditListEntitiesResponseSchema,
  },
  'backup:createNow': {
    channel: 'backup:createNow',
    description:
      'Hot-safe snapshot of the live DB into userData/backups via better-sqlite3 db.backup(). Audits the action and returns the SnapshotMeta.',
    requestSchema: backupCreateNowRequestSchema,
    responseSchema: backupCreateNowResponseSchema,
  },
  'backup:list': {
    channel: 'backup:list',
    description: 'List existing snapshots in userData/backups, newest first.',
    requestSchema: backupListRequestSchema,
    responseSchema: backupListResponseSchema,
  },
  'backup:prune': {
    channel: 'backup:prune',
    description:
      'Manual prune trigger — deletes all but the newest `keep` snapshots (default 7). Audits each deletion batch.',
    requestSchema: backupPruneRequestSchema,
    responseSchema: backupPruneResponseSchema,
  },
  'restore:listPending': {
    channel: 'restore:listPending',
    description:
      'Does a restore-pending marker exist right now? (read-only; drives the renderer warning).',
    requestSchema: restoreListPendingRequestSchema,
    responseSchema: restoreListPendingResponseSchema,
  },
  'restore:request': {
    channel: 'restore:request',
    description:
      'Write the restore-pending marker for a snapshot and quit the app; the next boot performs the atomic swap.',
    requestSchema: restoreRequestRequestSchema,
    responseSchema: restoreRequestResponseSchema,
  },
  'restore:lastResult': {
    channel: 'restore:lastResult',
    description:
      'Read the last-restore result (success/failure + reason) so the renderer can surface a boot banner.',
    requestSchema: restoreLastResultRequestSchema,
    responseSchema: restoreLastResultResponseSchema,
  },
  'support:generateBundle': {
    channel: 'support:generateBundle',
    description:
      'Write a diagnostics zip to userData/support/ (audit excerpt + redacted logs + manifest). Never contains erp.db, business data, passwords or session tokens.',
    requestSchema: supportGenerateBundleRequestSchema,
    responseSchema: supportGenerateBundleResponseSchema,
  },
  'trash:list': {
    channel: 'trash:list',
    description:
      'List recently deleted records across all ERP menus with deletion timestamp, actor, and snapshot details.',
    requestSchema: trashListRequestSchema,
    responseSchema: trashListResponseSchema,
  },
  'trash:restore': {
    channel: 'trash:restore',
    description: 'Restore a soft-deleted record back to active state across ERP modules.',
    requestSchema: trashRestoreRequestSchema,
    responseSchema: trashRestoreResponseSchema,
  },
  // ── B2 channels ──
  'reports:profitLoss': {
    channel: 'reports:profitLoss',
    description: 'GL profit & loss (IDR) for a date range with optional comparison period',
    requestSchema: reportsProfitLossRequestSchema,
    responseSchema: reportsProfitLossResponseSchema,
  },
  'reports:balanceSheet': {
    channel: 'reports:balanceSheet',
    description: 'GL balance sheet as of a date with computed current-year earnings and isBalanced',
    requestSchema: reportsBalanceSheetRequestSchema,
    responseSchema: reportsBalanceSheetResponseSchema,
  },
  'reports:cashFlow': {
    channel: 'reports:cashFlow',
    description: 'Direct-method cash flow over cash (1100) and bank (1110) grouped by category',
    requestSchema: reportsCashFlowRequestSchema,
    responseSchema: reportsCashFlowResponseSchema,
  },
  'reports:generalLedger': {
    channel: 'reports:generalLedger',
    description:
      'General ledger for one account: opening balance, rows with running balance and document links',
    requestSchema: reportsGeneralLedgerRequestSchema,
    responseSchema: reportsGeneralLedgerResponseSchema,
  },
  'reports:salesByCustomer': {
    channel: 'reports:salesByCustomer',
    description: 'Posted/paid sales less credit notes per customer (IDR)',
    requestSchema: reportsRangeRequestSchema,
    responseSchema: reportsPartyResponseSchema,
  },
  'reports:salesByItem': {
    channel: 'reports:salesByItem',
    description: 'Net qty, revenue, COGS and margin per item (IDR)',
    requestSchema: reportsRangeRequestSchema,
    responseSchema: reportsSalesByItemResponseSchema,
  },
  'reports:salesByPeriod': {
    channel: 'reports:salesByPeriod',
    description: 'Sales bucketed by day, week or month (IDR)',
    requestSchema: reportsSalesByPeriodRequestSchema,
    responseSchema: reportsSalesByPeriodResponseSchema,
  },
  'reports:purchasesBySupplier': {
    channel: 'reports:purchasesBySupplier',
    description: 'Posted/paid purchases less debit notes per supplier (IDR)',
    requestSchema: reportsRangeRequestSchema,
    responseSchema: reportsPartyResponseSchema,
  },
  'reports:agingByParty': {
    channel: 'reports:agingByParty',
    description: 'AR/AP aging grouped per customer/supplier from GL open items (IDR)',
    requestSchema: reportsAgingByPartyRequestSchema,
    responseSchema: reportsAgingByPartyResponseSchema,
  },
  'reports:ppnSummary': {
    channel: 'reports:ppnSummary',
    description: 'PPN Keluaran vs Masukan per month with invoice/bill DPP and PPN lists',
    requestSchema: reportsRangeRequestSchema,
    responseSchema: reportsPpnSummaryResponseSchema,
  },
  'reports:exportEfaktur': {
    channel: 'reports:exportEfaktur',
    description:
      'Write the DJP Coretax e-Faktur import XML to userData/exports and return its paths',
    requestSchema: reportsRangeRequestSchema,
    responseSchema: reportsExportEfakturResponseSchema,
  },
  'reports:dashboardSummary': {
    channel: 'reports:dashboardSummary',
    description:
      'Dashboard KPIs from the GL: P&L, AR/AP aging, cash, inventory value, revenue series',
    requestSchema: reportsRangeRequestSchema,
    responseSchema: reportsDashboardSummaryResponseSchema,
  },
  'inventory:listWarehouses': {
    channel: 'inventory:listWarehouses',
    description: 'List every warehouse',
    requestSchema: inventoryListWarehousesRequestSchema,
    responseSchema: inventoryListWarehousesResponseSchema,
  },
  'inventory:createWarehouse': {
    channel: 'inventory:createWarehouse',
    description: 'Create a warehouse',
    requestSchema: inventoryCreateWarehouseRequestSchema,
    responseSchema: inventoryWarehouseResponseSchema,
  },
  'inventory:updateWarehouse': {
    channel: 'inventory:updateWarehouse',
    description: 'Rename / re-code / set default on a warehouse',
    requestSchema: inventoryUpdateWarehouseRequestSchema,
    responseSchema: inventoryWarehouseResponseSchema,
  },
  'inventory:createAdjustment': {
    channel: 'inventory:createAdjustment',
    description: 'Create a draft stock adjustment / opname (snapshots system qty)',
    requestSchema: inventoryCreateAdjustmentRequestSchema,
    responseSchema: inventoryAdjustmentResponseSchema,
  },
  'inventory:updateAdjustment': {
    channel: 'inventory:updateAdjustment',
    description: 'Edit a draft stock adjustment (reason / counted lines)',
    requestSchema: inventoryUpdateAdjustmentRequestSchema,
    responseSchema: inventoryAdjustmentResponseSchema,
  },
  'inventory:postAdjustment': {
    channel: 'inventory:postAdjustment',
    description:
      'Post a stock adjustment: stock movements + Inventory vs Selisih Persediaan journal',
    requestSchema: inventoryIdRequestSchema,
    responseSchema: inventoryAdjustmentResponseSchema,
  },
  'inventory:listAdjustments': {
    channel: 'inventory:listAdjustments',
    description: 'List stock adjustments / opname',
    requestSchema: inventoryListDocsRequestSchema,
    responseSchema: inventoryListAdjustmentsResponseSchema,
  },
  'inventory:getAdjustment': {
    channel: 'inventory:getAdjustment',
    description: 'Get one stock adjustment with lines',
    requestSchema: inventoryIdRequestSchema,
    responseSchema: inventoryGetAdjustmentResponseSchema,
  },
  'inventory:createTransfer': {
    channel: 'inventory:createTransfer',
    description: 'Create a draft warehouse-to-warehouse stock transfer',
    requestSchema: inventoryCreateTransferRequestSchema,
    responseSchema: inventoryTransferResponseSchema,
  },
  'inventory:postTransfer': {
    channel: 'inventory:postTransfer',
    description: 'Post a stock transfer (moves qty at average cost, no GL)',
    requestSchema: inventoryIdRequestSchema,
    responseSchema: inventoryTransferResponseSchema,
  },
  'inventory:updateTransfer': {
    channel: 'inventory:updateTransfer',
    description: 'Update a draft warehouse transfer (warehouses / note / lines)',
    requestSchema: inventoryUpdateTransferRequestSchema,
    responseSchema: inventoryTransferResponseSchema,
  },
  'inventory:deleteTransfer': {
    channel: 'inventory:deleteTransfer',
    description:
      'Discard a draft warehouse transfer (hard delete; drafts have no stock / GL impact)',
    requestSchema: inventoryIdRequestSchema,
    responseSchema: inventoryDeleteTransferResponseSchema,
  },
  'inventory:listTransfers': {
    channel: 'inventory:listTransfers',
    description: 'List stock transfers',
    requestSchema: inventoryListDocsRequestSchema,
    responseSchema: inventoryListTransfersResponseSchema,
  },
  'inventory:getTransfer': {
    channel: 'inventory:getTransfer',
    description: 'Get one stock transfer with lines',
    requestSchema: inventoryIdRequestSchema,
    responseSchema: inventoryGetTransferResponseSchema,
  },
  'inventory:getStockCard': {
    channel: 'inventory:getStockCard',
    description: 'Stock card: movements with running qty, value, average cost and document links',
    requestSchema: inventoryGetStockCardRequestSchema,
    responseSchema: inventoryGetStockCardResponseSchema,
  },
  'users:list': {
    channel: 'users:list',
    description: 'List users (admin)',
    requestSchema: usersListRequestSchema,
    responseSchema: usersListResponseSchema,
  },
  'users:create': {
    channel: 'users:create',
    description: 'Create a user (admin)',
    requestSchema: usersCreateRequestSchema,
    responseSchema: usersUserResponseSchema,
  },
  'users:update': {
    channel: 'users:update',
    description: 'Update display name / role / active flag (admin)',
    requestSchema: usersUpdateRequestSchema,
    responseSchema: usersUserResponseSchema,
  },
  'users:resetPassword': {
    channel: 'users:resetPassword',
    description: 'Set a new password for a user (admin)',
    requestSchema: usersResetPasswordRequestSchema,
    responseSchema: usersUserResponseSchema,
  },
  'company:get': {
    channel: 'company:get',
    description: 'Read the company profile',
    requestSchema: companyGetRequestSchema,
    responseSchema: companyGetResponseSchema,
  },
  'company:update': {
    channel: 'company:update',
    description: 'Update the company profile (admin)',
    requestSchema: companyUpdateRequestSchema,
    responseSchema: companyUpdateResponseSchema,
  },
  'attachments:add': {
    channel: 'attachments:add',
    description: 'Pick a file in a native dialog and attach it to a record',
    requestSchema: attachmentsTargetRequestSchema,
    responseSchema: attachmentsAddResponseSchema,
  },
  'attachments:list': {
    channel: 'attachments:list',
    description: 'List attachments of a record',
    requestSchema: attachmentsTargetRequestSchema,
    responseSchema: attachmentsListResponseSchema,
  },
  'attachments:open': {
    channel: 'attachments:open',
    description: 'Open an attachment with the OS default application',
    requestSchema: attachmentsIdRequestSchema,
    responseSchema: attachmentsOkResponseSchema,
  },
  'attachments:delete': {
    channel: 'attachments:delete',
    description: 'Delete an attachment (admin or uploader)',
    requestSchema: attachmentsIdRequestSchema,
    responseSchema: attachmentsOkResponseSchema,
  },
  'notifications:list': {
    channel: 'notifications:list',
    description:
      'Derived alerts: overdue invoices, bills due, low stock, stale drafts, recurring due',
    requestSchema: notificationsListRequestSchema,
    responseSchema: notificationsListResponseSchema,
  },
  // ── end B2 channels ──
  // ── Phase 1 (B1): documents, returns, statements, recurring, search ──
  'sales:updateInvoice': {
    channel: 'sales:updateInvoice',
    description: 'Edit a DRAFT invoice (customer, currency, SO link, lines, dates)',
    requestSchema: salesUpdateInvoiceRequestSchema,
    responseSchema: salesUpdateInvoiceResponseSchema,
  },
  'sales:deleteInvoice': {
    channel: 'sales:deleteInvoice',
    description: 'Soft-delete a DRAFT invoice; frees a linked SO / quote',
    requestSchema: salesDeleteInvoiceRequestSchema,
    responseSchema: salesDeleteInvoiceResponseSchema,
  },
  'sales:updateQuote': {
    channel: 'sales:updateQuote',
    description: 'Edit a DRAFT quote (customer, currency, lines)',
    requestSchema: salesUpdateQuoteRequestSchema,
    responseSchema: salesUpdateQuoteResponseSchema,
  },
  'sales:updateOrder': {
    channel: 'sales:updateOrder',
    description: 'Edit a DRAFT sales order (customer, currency, lines)',
    requestSchema: salesUpdateOrderRequestSchema,
    responseSchema: salesUpdateOrderResponseSchema,
  },
  'sales:deleteQuote': {
    channel: 'sales:deleteQuote',
    description: 'Soft-delete a DRAFT or rejected quote; refuses when already invoiced',
    requestSchema: salesDeleteQuoteRequestSchema,
    responseSchema: salesDeleteQuoteResponseSchema,
  },
  'sales:deleteOrder': {
    channel: 'sales:deleteOrder',
    description: 'Soft-delete a DRAFT sales order; refuses when referenced by an invoice',
    requestSchema: salesDeleteOrderRequestSchema,
    responseSchema: salesDeleteOrderResponseSchema,
  },
  'sales:recordCustomerReceipt': {
    channel: 'sales:recordCustomerReceipt',
    description: 'Record one customer receipt allocated across several invoices (one transaction)',
    requestSchema: salesRecordCustomerReceiptRequestSchema,
    responseSchema: salesRecordCustomerReceiptResponseSchema,
  },
  'sales:listOpenInvoices': {
    channel: 'sales:listOpenInvoices',
    description: 'Posted invoices of a customer with an open balance (receipt allocation)',
    requestSchema: salesListOpenInvoicesRequestSchema,
    responseSchema: salesListOpenInvoicesResponseSchema,
  },
  'sales:getCustomerStatement': {
    channel: 'sales:getCustomerStatement',
    description:
      'Customer statement (kartu piutang): opening balance, chronological rows, closing balance',
    requestSchema: salesGetCustomerStatementRequestSchema,
    responseSchema: salesGetCustomerStatementResponseSchema,
  },
  'sales:createCreditNote': {
    channel: 'sales:createCreditNote',
    description: 'Create a DRAFT credit note (sales return) from an invoice or standalone',
    requestSchema: salesCreateCreditNoteRequestSchema,
    responseSchema: salesCreateCreditNoteResponseSchema,
  },
  'sales:postCreditNote': {
    channel: 'sales:postCreditNote',
    description:
      'Post a credit note: GL (Dr 4200 / Dr PPN Keluaran / Cr AR), restock, reduce the invoice balance',
    requestSchema: salesPostCreditNoteRequestSchema,
    responseSchema: salesPostCreditNoteResponseSchema,
  },
  'sales:voidCreditNote': {
    channel: 'sales:voidCreditNote',
    description: 'Void a credit note (posted: exact GL reversal + stock back out)',
    requestSchema: salesVoidCreditNoteRequestSchema,
    responseSchema: salesVoidCreditNoteResponseSchema,
  },
  'sales:listCreditNotes': {
    channel: 'sales:listCreditNotes',
    description: 'List credit notes with optional customer / invoice / status filters',
    requestSchema: salesListCreditNotesRequestSchema,
    responseSchema: salesListCreditNotesResponseSchema,
  },
  'sales:getCreditNote': {
    channel: 'sales:getCreditNote',
    description: 'Read a credit note with its lines',
    requestSchema: salesGetCreditNoteRequestSchema,
    responseSchema: salesGetCreditNoteResponseSchema,
  },
  'sales:getReturnableLines': {
    channel: 'sales:getReturnableLines',
    description: 'Per-item returnable quantities of an invoice',
    requestSchema: salesGetReturnableLinesRequestSchema,
    responseSchema: salesGetReturnableLinesResponseSchema,
  },
  'purchasing:updateVendorBill': {
    channel: 'purchasing:updateVendorBill',
    description: 'Edit a DRAFT vendor bill (supplier, currency, PO link, lines, dates)',
    requestSchema: purchasingUpdateVendorBillRequestSchema,
    responseSchema: purchasingUpdateVendorBillResponseSchema,
  },
  'purchasing:deleteVendorBill': {
    channel: 'purchasing:deleteVendorBill',
    description: 'Soft-delete a DRAFT vendor bill; frees a linked PO',
    requestSchema: purchasingDeleteVendorBillRequestSchema,
    responseSchema: purchasingDeleteVendorBillResponseSchema,
  },
  'purchasing:recordSupplierPayment': {
    channel: 'purchasing:recordSupplierPayment',
    description: 'Record one supplier payment allocated across several bills (one transaction)',
    requestSchema: purchasingRecordSupplierPaymentRequestSchema,
    responseSchema: purchasingRecordSupplierPaymentResponseSchema,
  },
  'purchasing:listOpenBills': {
    channel: 'purchasing:listOpenBills',
    description: 'Posted bills of a supplier with an open balance (payment allocation)',
    requestSchema: purchasingListOpenBillsRequestSchema,
    responseSchema: purchasingListOpenBillsResponseSchema,
  },
  'purchasing:getSupplierStatement': {
    channel: 'purchasing:getSupplierStatement',
    description:
      'Supplier statement (kartu hutang): opening balance, chronological rows, closing balance',
    requestSchema: purchasingGetSupplierStatementRequestSchema,
    responseSchema: purchasingGetSupplierStatementResponseSchema,
  },
  'purchasing:createDebitNote': {
    channel: 'purchasing:createDebitNote',
    description: 'Create a DRAFT debit note (purchase return) from a bill or standalone',
    requestSchema: purchasingCreateDebitNoteRequestSchema,
    responseSchema: purchasingCreateDebitNoteResponseSchema,
  },
  'purchasing:postDebitNote': {
    channel: 'purchasing:postDebitNote',
    description:
      'Post a debit note: GL (Dr AP / Cr Inventory / Cr PPN Masukan), stock out, reduce the bill balance',
    requestSchema: purchasingPostDebitNoteRequestSchema,
    responseSchema: purchasingPostDebitNoteResponseSchema,
  },
  'purchasing:voidDebitNote': {
    channel: 'purchasing:voidDebitNote',
    description: 'Void a debit note (posted: exact GL reversal + stock back in)',
    requestSchema: purchasingVoidDebitNoteRequestSchema,
    responseSchema: purchasingVoidDebitNoteResponseSchema,
  },
  'purchasing:listDebitNotes': {
    channel: 'purchasing:listDebitNotes',
    description: 'List debit notes with optional supplier / bill / status filters',
    requestSchema: purchasingListDebitNotesRequestSchema,
    responseSchema: purchasingListDebitNotesResponseSchema,
  },
  'purchasing:getDebitNote': {
    channel: 'purchasing:getDebitNote',
    description: 'Read a debit note with its lines',
    requestSchema: purchasingGetDebitNoteRequestSchema,
    responseSchema: purchasingGetDebitNoteResponseSchema,
  },
  'purchasing:getReturnableLines': {
    channel: 'purchasing:getReturnableLines',
    description: 'Per-item returnable quantities of a vendor bill',
    requestSchema: purchasingGetReturnableLinesRequestSchema,
    responseSchema: purchasingGetReturnableLinesResponseSchema,
  },
  'masters:getCustomerSummary': {
    channel: 'masters:getCustomerSummary',
    description:
      'Customer header numbers: outstanding, overdue, open documents, last activity (base currency)',
    requestSchema: mastersGetCustomerSummaryRequestSchema,
    responseSchema: mastersGetCustomerSummaryResponseSchema,
  },
  'masters:getSupplierSummary': {
    channel: 'masters:getSupplierSummary',
    description:
      'Supplier header numbers: outstanding, overdue, open documents, last activity (base currency)',
    requestSchema: mastersGetSupplierSummaryRequestSchema,
    responseSchema: mastersGetSupplierSummaryResponseSchema,
  },
  'recurring:list': {
    channel: 'recurring:list',
    description: 'List recurring invoice templates',
    requestSchema: recurringListRequestSchema,
    responseSchema: recurringListResponseSchema,
  },
  'recurring:create': {
    channel: 'recurring:create',
    description: 'Create a recurring invoice template',
    requestSchema: recurringCreateRequestSchema,
    responseSchema: recurringCreateResponseSchema,
  },
  'recurring:update': {
    channel: 'recurring:update',
    description: 'Update a recurring invoice template',
    requestSchema: recurringUpdateRequestSchema,
    responseSchema: recurringUpdateResponseSchema,
  },
  'recurring:delete': {
    channel: 'recurring:delete',
    description: 'Delete a recurring invoice template (created invoices stay)',
    requestSchema: recurringDeleteRequestSchema,
    responseSchema: recurringDeleteResponseSchema,
  },
  'recurring:runDue': {
    channel: 'recurring:runDue',
    description:
      'Create DRAFT invoices for every due recurring template and advance their schedule',
    requestSchema: recurringRunDueRequestSchema,
    responseSchema: recurringRunDueResponseSchema,
  },
  'search:global': {
    channel: 'search:global',
    description:
      'Global search across customers, suppliers, items and documents (grouped hits with route keys)',
    requestSchema: searchGlobalRequestSchema,
    responseSchema: searchGlobalResponseSchema,
  },
  // Optional modules (bank, assets, POS, projects, payroll).
  ...moduleChannels,
} as const satisfies Record<string, IpcChannelDescriptor>

export type IpcChannelName = keyof typeof ipcChannels

/**
 * The full IpcChannel<Req, Res> projection for one entry in the
 * registry. Carries the parsed request/response types so callers can
 * do `type Foo = ChannelTypes<'auth:login'>`.
 */
export type ChannelTypes<K extends IpcChannelName> = IpcChannel<
  z.infer<(typeof ipcChannels)[K]['requestSchema']>,
  z.infer<(typeof ipcChannels)[K]['responseSchema']>
>

/**
 * Lookup the runtime registry for a channel name and return either the
 * descriptor (with parsed schemas) or undefined.
 */
export type IpcChannelDescriptor = {
  readonly channel: string
  readonly description: string
  readonly requestSchema: z.ZodTypeAny
  readonly responseSchema: z.ZodTypeAny
}

/**
 * Validate an inbound IPC payload against the channel's request schema.
 *
 * Returns a discriminated union: `{ ok: true, data }` on success,
 * `{ ok: false, error, issues }` on failure. Unknown channel names
 * return the failure branch — never throws — so the preload can treat
 * a malformed channel as a hard validation error instead of an
 * uncaught exception.
 */
export function validateIpcArgs<K extends IpcChannelName>(
  channel: K,
  args: unknown
): IpcValidationResult<z.infer<(typeof ipcChannels)[K]['requestSchema']>>
export function validateIpcArgs(channel: string, args: unknown): IpcValidationResult<unknown> {
  const def = (ipcChannels as Record<string, IpcChannelDescriptor | undefined>)[channel]
  if (!def) {
    return {
      ok: false,
      error: `Unknown IPC channel: ${channel}`,
      issues: [],
    }
  }

  const result = def.requestSchema.safeParse(args)
  if (!result.success) {
    return {
      ok: false,
      error: `IPC payload failed schema validation for channel "${channel}"`,
      issues: result.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    }
  }

  return { ok: true, data: result.data }
}

/**
 * Strongly-typed accessor: invoke a channel from the main-process side
 * with the parsed request type. Returns a discriminated result that
 * the handler in `src/main/ipc/index.ts` can `if (!result.ok) throw`
 * on, keeping the validation logic in one place.
 */
export function validateIpcResponse<K extends IpcChannelName>(
  channel: K,
  payload: unknown
): IpcValidationResult<z.infer<(typeof ipcChannels)[K]['responseSchema']>>
export function validateIpcResponse(
  channel: string,
  payload: unknown
): IpcValidationResult<unknown> {
  const def = (ipcChannels as Record<string, IpcChannelDescriptor | undefined>)[channel]
  if (!def) {
    return {
      ok: false,
      error: `Unknown IPC channel: ${channel}`,
      issues: [],
    }
  }

  const result = def.responseSchema.safeParse(payload)
  if (!result.success) {
    return {
      ok: false,
      error: `IPC response failed schema validation for channel "${channel}"`,
      issues: result.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    }
  }

  return { ok: true, data: result.data }
}
