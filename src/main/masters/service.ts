/**
 * Masters service (plan todo 21) — customers + suppliers CRUD.
 *
 * Two master-data entities with parallel shapes (customers are
 * referenced by Sales / todo 19; suppliers by Purchasing / todo 20).
 * Both tables are owned here BEFORE those module-specific schemas so
 * the FK targets exist when they land.
 *
 * Data shape: the DB stores snake_case columns (`default_currency`,
 * `tax_id`, `created_by_user_id`); the public API returns camelCase
 * (`defaultCurrency`, `taxId`, `createdByUserId`) matching the shared
 * IPC contract in `src/shared/ipc.ts`. Every mapping happens at the
 * row boundary via `toCustomerShape` / `toSupplierShape`.
 *
 * Soft-delete: NEVER physically remove rows — `deleted_at = now` only.
 * The audit log retains the full history; the default list view
 * excludes soft-deleted rows; `includeDeleted: true` returns them.
 *
 * Uniqueness:
 *   - `code` is the operator-visible unique identifier (per-table).
 *     A collision throws `customer_code_exists` / `supplier_code_exists`.
 *   - `tax_id` is UNIQUE per table (multiple NULLs allowed — SQLite
 *     UNIQUE permits that). A non-NULL collision throws
 *     `duplicate_tax_id`. The uniqueness scope is per-table; a
 *     customer and a supplier may share a `tax_id` (different
 *     business entities).
 *
 * Audit: every create/update/soft-delete is recorded through
 * `audit(...)` from `src/main/audit/writer.ts` (entity `customer` /
 * `supplier`).
 */
import { nanoid } from 'nanoid'
import {
  BUYER_ID_TYPES,
  type BuyerIdType,
  COUNTRY_CODE_RE,
  digitsOnly,
  NITKU_RE,
  PPN_COLLECTOR_KINDS,
  type PpnCollectorKind,
  toDjpCountryCode,
} from '../../shared/efaktur'
import { audit } from '../audit/writer'
import { getDb } from '../db/connection'
import { UNLIMITED_ROWS } from '../db/list-limit'
import { baseCurrency } from '../region/service'
import { allocateSequence } from '../sequences/service'

/** Coretax buyer identity (customers only; see `src/shared/efaktur.ts`). */
export interface CustomerTaxFields {
  /** null ⇒ 'tin' when `taxId` is set. */
  taxIdType: BuyerIdType | null
  /** DJP country code; null ⇒ 'IDN'. */
  taxCountry: string | null
  /** Registered 22-digit branch NITKU; null ⇒ head office (NPWP + 000000). */
  nitku: string | null
  /** Appointed PPN collector ⇒ TrxCode 02 (government) / 03 (other). */
  ppnCollector: PpnCollectorKind | null
}

/** Public customer shape (camelCase — mirrors `src/shared/ipc.ts`). */
export interface Customer extends CustomerTaxFields {
  id: string
  code: string
  name: string
  email: string | null
  phone: string | null
  address: string | null
  defaultCurrency: string
  taxId: string | null
  /** Payment terms in days (null ⇒ the 30-day default applies). */
  paymentTermsDays: number | null
  createdAt: number
  updatedAt: number
}

/** Public supplier shape (parallel to Customer). */
export interface Supplier {
  id: string
  code: string
  name: string
  email: string | null
  phone: string | null
  address: string | null
  defaultCurrency: string
  taxId: string | null
  /** Payment terms in days (null ⇒ the 30-day default applies). */
  paymentTermsDays: number | null
  createdAt: number
  updatedAt: number
}

/** Internal customers row (snake_case — as stored in SQLite). */
interface CustomerRow {
  id: string
  code: string
  name: string
  email: string | null
  phone: string | null
  address: string | null
  default_currency: string
  tax_id: string | null
  payment_terms_days: number | null
  tax_id_type: string | null
  tax_country: string | null
  nitku: string | null
  ppn_collector: string | null
  deleted_at: number | null
  created_at: number
  updated_at: number
}

/** Internal suppliers row. */
interface SupplierRow {
  id: string
  code: string
  name: string
  email: string | null
  phone: string | null
  address: string | null
  default_currency: string
  tax_id: string | null
  payment_terms_days: number | null
  deleted_at: number | null
  created_at: number
  updated_at: number
}

const CUSTOMER_COLUMNS =
  'id, code, name, email, phone, address, default_currency, tax_id, payment_terms_days, tax_id_type, tax_country, nitku, ppn_collector, deleted_at, created_at, updated_at'

const SUPPLIER_COLUMNS =
  'id, code, name, email, phone, address, default_currency, tax_id, payment_terms_days, deleted_at, created_at, updated_at'

function toCustomerShape(row: CustomerRow): Customer {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    email: row.email,
    phone: row.phone,
    address: row.address,
    defaultCurrency: row.default_currency,
    taxId: row.tax_id,
    paymentTermsDays: row.payment_terms_days,
    taxIdType: row.tax_id_type as BuyerIdType | null,
    taxCountry: row.tax_country,
    nitku: row.nitku,
    ppnCollector: row.ppn_collector as PpnCollectorKind | null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

/** Validate / canonicalise the Coretax buyer fields ('' or null clears). */
function normalizeCustomerTax(input: {
  taxIdType?: string | null | undefined
  taxCountry?: string | null | undefined
  nitku?: string | null | undefined
  ppnCollector?: string | null | undefined
}): Partial<CustomerTaxFields> {
  const out: Partial<CustomerTaxFields> = {}
  if (input.taxIdType !== undefined) {
    const v = input.taxIdType ?? ''
    if (v !== '' && !(BUYER_ID_TYPES as readonly string[]).includes(v)) {
      throw new Error(`invalid_tax_id_type: ${v}`)
    }
    out.taxIdType = v === '' ? null : (v as BuyerIdType)
  }
  if (input.taxCountry !== undefined) {
    const v = toDjpCountryCode(input.taxCountry)
    if (v !== '' && !COUNTRY_CODE_RE.test(v)) throw new Error(`invalid_tax_country: ${v}`)
    out.taxCountry = v === '' ? null : v
  }
  if (input.nitku !== undefined) {
    const raw = (input.nitku ?? '').trim()
    const v = digitsOnly(raw)
    if (raw !== '' && !NITKU_RE.test(v)) throw new Error(`invalid_nitku: ${raw}`)
    out.nitku = raw === '' ? null : v
  }
  if (input.ppnCollector !== undefined) {
    const v = input.ppnCollector ?? ''
    if (v !== '' && !(PPN_COLLECTOR_KINDS as readonly string[]).includes(v)) {
      throw new Error(`invalid_ppn_collector: ${v}`)
    }
    out.ppnCollector = v === '' ? null : (v as PpnCollectorKind)
  }
  return out
}

function toSupplierShape(row: SupplierRow): Supplier {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    email: row.email,
    phone: row.phone,
    address: row.address,
    defaultCurrency: row.default_currency,
    taxId: row.tax_id,
    paymentTermsDays: row.payment_terms_days,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function nowUtc(): number {
  return Math.floor(Date.now() / 1000)
}

/** Default payment terms (days) when a customer / supplier has none set. */
export const DEFAULT_PAYMENT_TERMS_DAYS = 30

/** Validate payment terms: null, or an integer 0..3650. */
function normalizeTerms(value: number | null | undefined): number | null {
  if (value === undefined || value === null) return null
  if (!Number.isInteger(value) || value < 0 || value > 3650) {
    throw new Error(`invalid_payment_terms: ${value}`)
  }
  return value
}

/**
 * Effective payment terms (days) for a customer or supplier — the stored
 * value, or `DEFAULT_PAYMENT_TERMS_DAYS` when unset / unknown.
 */
export function paymentTermsDaysFor(kind: 'customer' | 'supplier', id: string): number {
  const table = kind === 'customer' ? 'customers' : 'suppliers'
  const row = getDb().prepare(`SELECT payment_terms_days FROM ${table} WHERE id = ?`).get(id) as
    | { payment_terms_days: number | null }
    | undefined
  return row?.payment_terms_days ?? DEFAULT_PAYMENT_TERMS_DAYS
}

/** Create a customer. Throws on duplicate code / non-null tax_id collision. */
export function createCustomer(input: {
  /** Omitted / blank → allocated from the `customer` sequence. */
  code?: string | undefined
  name: string
  email?: string
  phone?: string
  address?: string
  defaultCurrency?: string
  taxId?: string
  paymentTermsDays?: number | null
  taxIdType?: string | null
  taxCountry?: string | null
  nitku?: string | null
  ppnCollector?: string | null
  createdByUserId: string | null
}): Customer {
  const db = getDb()
  const id = nanoid()
  const now = nowUtc()
  const defaultCurrency = input.defaultCurrency ?? baseCurrency(db)
  const requestedCode = input.code?.trim() ?? ''
  let code = requestedCode
  const tax = normalizeCustomerTax(input)

  try {
    db.transaction(() => {
      if (code === '') code = allocateSequence('customer')
      db.prepare(
        'INSERT INTO customers (id, code, name, email, phone, address, default_currency, tax_id, payment_terms_days, tax_id_type, tax_country, nitku, ppn_collector, deleted_at, created_by_user_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)'
      ).run(
        id,
        code,
        input.name,
        input.email ?? null,
        input.phone ?? null,
        input.address ?? null,
        defaultCurrency,
        input.taxId ?? null,
        normalizeTerms(input.paymentTermsDays),
        tax.taxIdType ?? null,
        tax.taxCountry ?? null,
        tax.nitku ?? null,
        tax.ppnCollector ?? null,
        input.createdByUserId,
        now,
        now
      )
    })()
  } catch (err) {
    if (err instanceof Error) {
      if (/UNIQUE constraint failed/i.test(err.message)) {
        if (/customers\.code/.test(err.message)) {
          throw new Error(`customer_code_exists: ${code}`)
        }
        if (/customers\.tax_id/.test(err.message)) {
          throw new Error(`duplicate_tax_id: ${input.taxId ?? ''}`)
        }
        throw new Error(`customer already exists: ${code}`)
      }
    }
    throw err
  }

  const row = db
    .prepare(`SELECT ${CUSTOMER_COLUMNS} FROM customers WHERE id = ?`)
    .get(id) as CustomerRow

  audit({
    actorUserId: input.createdByUserId,
    entity: 'customer',
    entityId: id,
    action: 'create',
    after: toCustomerShape(row),
  })

  return toCustomerShape(row)
}

/** Update a customer's mutable fields. Throws on duplicate code / tax_id. */
export function updateCustomer(
  id: string,
  input: {
    code?: string | undefined
    name?: string
    email?: string | null
    phone?: string | null
    address?: string | null
    defaultCurrency?: string
    taxId?: string | null
    paymentTermsDays?: number | null
    taxIdType?: string | null
    taxCountry?: string | null
    nitku?: string | null
    ppnCollector?: string | null
  }
): Customer {
  const db = getDb()
  const before = db
    .prepare(`SELECT ${CUSTOMER_COLUMNS} FROM customers WHERE id = ? AND deleted_at IS NULL`)
    .get(id) as CustomerRow | undefined
  if (!before) {
    throw new Error(`customer_not_found: ${id}`)
  }

  const now = nowUtc()
  const code = input.code?.trim() ? input.code.trim() : before.code
  const name = input.name ?? before.name
  const email = input.email === undefined ? before.email : input.email
  const phone = input.phone === undefined ? before.phone : input.phone
  const address = input.address === undefined ? before.address : input.address
  const defaultCurrency = input.defaultCurrency ?? before.default_currency
  const taxId = input.taxId === undefined ? before.tax_id : input.taxId
  const paymentTermsDays =
    input.paymentTermsDays === undefined
      ? before.payment_terms_days
      : normalizeTerms(input.paymentTermsDays)
  const tax = normalizeCustomerTax(input)
  const taxIdType = tax.taxIdType === undefined ? before.tax_id_type : tax.taxIdType
  const taxCountry = tax.taxCountry === undefined ? before.tax_country : tax.taxCountry
  const nitku = tax.nitku === undefined ? before.nitku : tax.nitku
  const ppnCollector = tax.ppnCollector === undefined ? before.ppn_collector : tax.ppnCollector

  try {
    db.prepare(
      'UPDATE customers SET code = ?, name = ?, email = ?, phone = ?, address = ?, default_currency = ?, tax_id = ?, payment_terms_days = ?, tax_id_type = ?, tax_country = ?, nitku = ?, ppn_collector = ?, updated_at = ? WHERE id = ?'
    ).run(
      code,
      name,
      email,
      phone,
      address,
      defaultCurrency,
      taxId,
      paymentTermsDays,
      taxIdType,
      taxCountry,
      nitku,
      ppnCollector,
      now,
      id
    )
  } catch (err) {
    if (err instanceof Error) {
      if (/UNIQUE constraint failed/i.test(err.message)) {
        if (/customers\.code/.test(err.message)) {
          throw new Error(`customer_code_exists: ${code}`)
        }
        if (/customers\.tax_id/.test(err.message)) {
          throw new Error(`duplicate_tax_id: ${taxId ?? ''}`)
        }
        throw new Error(`customer already exists: ${code}`)
      }
    }
    throw err
  }

  const after = db
    .prepare(`SELECT ${CUSTOMER_COLUMNS} FROM customers WHERE id = ?`)
    .get(id) as CustomerRow

  audit({
    actorUserId: null,
    entity: 'customer',
    entityId: id,
    action: 'update',
    before: toCustomerShape(before),
    after: toCustomerShape(after),
  })

  return toCustomerShape(after)
}

/** Soft-delete a customer. Throws if already deleted. */
export function softDeleteCustomer(id: string): void {
  const db = getDb()
  const before = db
    .prepare(`SELECT ${CUSTOMER_COLUMNS} FROM customers WHERE id = ? AND deleted_at IS NULL`)
    .get(id) as CustomerRow | undefined
  if (!before) {
    throw new Error(`customer_not_found: ${id}`)
  }

  const now = nowUtc()
  db.prepare('UPDATE customers SET deleted_at = ?, updated_at = ? WHERE id = ?').run(now, now, id)

  audit({
    actorUserId: null,
    entity: 'customer',
    entityId: id,
    action: 'delete',
    before: toCustomerShape(before),
  })
}

/** List customers with optional pagination + soft-delete toggle. */
export function listCustomers(options: {
  limit?: number
  offset?: number
  includeDeleted?: boolean
}): Customer[] {
  const db = getDb()
  const limit = options.limit ?? UNLIMITED_ROWS
  const offset = options.offset ?? 0
  const includeDeleted = options.includeDeleted ?? false

  const where = includeDeleted ? '' : 'WHERE deleted_at IS NULL'
  const rows = db
    .prepare(
      `SELECT ${CUSTOMER_COLUMNS} FROM customers ${where} ORDER BY code ASC LIMIT ? OFFSET ?`
    )
    .all(limit, offset) as CustomerRow[]

  return rows.map(toCustomerShape)
}

/** Look up a single (non-deleted) customer by id, or null. */
export function getCustomer(id: string): Customer | null {
  const db = getDb()
  const row = db
    .prepare(`SELECT ${CUSTOMER_COLUMNS} FROM customers WHERE id = ? AND deleted_at IS NULL`)
    .get(id) as CustomerRow | undefined
  return row ? toCustomerShape(row) : null
}

/** Create a supplier. Throws on duplicate code / non-null tax_id collision. */
export function createSupplier(input: {
  /** Omitted / blank → allocated from the `supplier` sequence. */
  code?: string | undefined
  name: string
  email?: string
  phone?: string
  address?: string
  defaultCurrency?: string
  taxId?: string
  paymentTermsDays?: number | null
  createdByUserId: string | null
}): Supplier {
  const db = getDb()
  const id = nanoid()
  const now = nowUtc()
  const defaultCurrency = input.defaultCurrency ?? baseCurrency(db)
  const requestedCode = input.code?.trim() ?? ''
  let code = requestedCode

  try {
    db.transaction(() => {
      if (code === '') code = allocateSequence('supplier')
      db.prepare(
        'INSERT INTO suppliers (id, code, name, email, phone, address, default_currency, tax_id, payment_terms_days, deleted_at, created_by_user_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)'
      ).run(
        id,
        code,
        input.name,
        input.email ?? null,
        input.phone ?? null,
        input.address ?? null,
        defaultCurrency,
        input.taxId ?? null,
        normalizeTerms(input.paymentTermsDays),
        input.createdByUserId,
        now,
        now
      )
    })()
  } catch (err) {
    if (err instanceof Error) {
      if (/UNIQUE constraint failed/i.test(err.message)) {
        if (/suppliers\.code/.test(err.message)) {
          throw new Error(`supplier_code_exists: ${code}`)
        }
        if (/suppliers\.tax_id/.test(err.message)) {
          throw new Error(`duplicate_tax_id: ${input.taxId ?? ''}`)
        }
        throw new Error(`supplier already exists: ${code}`)
      }
    }
    throw err
  }

  const row = db
    .prepare(`SELECT ${SUPPLIER_COLUMNS} FROM suppliers WHERE id = ?`)
    .get(id) as SupplierRow

  audit({
    actorUserId: input.createdByUserId,
    entity: 'supplier',
    entityId: id,
    action: 'create',
    after: toSupplierShape(row),
  })

  return toSupplierShape(row)
}

/** Update a supplier's mutable fields. */
export function updateSupplier(
  id: string,
  input: {
    code?: string | undefined
    name?: string
    email?: string | null
    phone?: string | null
    address?: string | null
    defaultCurrency?: string
    taxId?: string | null
    paymentTermsDays?: number | null
  }
): Supplier {
  const db = getDb()
  const before = db
    .prepare(`SELECT ${SUPPLIER_COLUMNS} FROM suppliers WHERE id = ? AND deleted_at IS NULL`)
    .get(id) as SupplierRow | undefined
  if (!before) {
    throw new Error(`supplier_not_found: ${id}`)
  }

  const now = nowUtc()
  const code = input.code?.trim() ? input.code.trim() : before.code
  const name = input.name ?? before.name
  const email = input.email === undefined ? before.email : input.email
  const phone = input.phone === undefined ? before.phone : input.phone
  const address = input.address === undefined ? before.address : input.address
  const defaultCurrency = input.defaultCurrency ?? before.default_currency
  const taxId = input.taxId === undefined ? before.tax_id : input.taxId
  const paymentTermsDays =
    input.paymentTermsDays === undefined
      ? before.payment_terms_days
      : normalizeTerms(input.paymentTermsDays)

  try {
    db.prepare(
      'UPDATE suppliers SET code = ?, name = ?, email = ?, phone = ?, address = ?, default_currency = ?, tax_id = ?, payment_terms_days = ?, updated_at = ? WHERE id = ?'
    ).run(code, name, email, phone, address, defaultCurrency, taxId, paymentTermsDays, now, id)
  } catch (err) {
    if (err instanceof Error) {
      if (/UNIQUE constraint failed/i.test(err.message)) {
        if (/suppliers\.code/.test(err.message)) {
          throw new Error(`supplier_code_exists: ${code}`)
        }
        if (/suppliers\.tax_id/.test(err.message)) {
          throw new Error(`duplicate_tax_id: ${taxId ?? ''}`)
        }
        throw new Error(`supplier already exists: ${code}`)
      }
    }
    throw err
  }

  const after = db
    .prepare(`SELECT ${SUPPLIER_COLUMNS} FROM suppliers WHERE id = ?`)
    .get(id) as SupplierRow

  audit({
    actorUserId: null,
    entity: 'supplier',
    entityId: id,
    action: 'update',
    before: toSupplierShape(before),
    after: toSupplierShape(after),
  })

  return toSupplierShape(after)
}

/** Soft-delete a supplier. Throws if already deleted. */
export function softDeleteSupplier(id: string): void {
  const db = getDb()
  const before = db
    .prepare(`SELECT ${SUPPLIER_COLUMNS} FROM suppliers WHERE id = ? AND deleted_at IS NULL`)
    .get(id) as SupplierRow | undefined
  if (!before) {
    throw new Error(`supplier_not_found: ${id}`)
  }

  const now = nowUtc()
  db.prepare('UPDATE suppliers SET deleted_at = ?, updated_at = ? WHERE id = ?').run(now, now, id)

  audit({
    actorUserId: null,
    entity: 'supplier',
    entityId: id,
    action: 'delete',
    before: toSupplierShape(before),
  })
}

/** List suppliers with optional pagination + soft-delete toggle. */
export function listSuppliers(options: {
  limit?: number
  offset?: number
  includeDeleted?: boolean
}): Supplier[] {
  const db = getDb()
  const limit = options.limit ?? UNLIMITED_ROWS
  const offset = options.offset ?? 0
  const includeDeleted = options.includeDeleted ?? false

  const where = includeDeleted ? '' : 'WHERE deleted_at IS NULL'
  const rows = db
    .prepare(
      `SELECT ${SUPPLIER_COLUMNS} FROM suppliers ${where} ORDER BY code ASC LIMIT ? OFFSET ?`
    )
    .all(limit, offset) as SupplierRow[]

  return rows.map(toSupplierShape)
}

/** Look up a single (non-deleted) supplier by id, or null. */
export function getSupplier(id: string): Supplier | null {
  const db = getDb()
  const row = db
    .prepare(`SELECT ${SUPPLIER_COLUMNS} FROM suppliers WHERE id = ? AND deleted_at IS NULL`)
    .get(id) as SupplierRow | undefined
  return row ? toSupplierShape(row) : null
}

/**
 * Guard for document creation: the customer must exist and not be
 * soft-deleted. Returns the row's default currency for callers that
 * want it. Throws `customer_not_found`.
 */
export function requireActiveCustomer(id: string): { id: string; defaultCurrency: string } {
  const row = getDb()
    .prepare('SELECT id, default_currency FROM customers WHERE id = ? AND deleted_at IS NULL')
    .get(id) as { id: string; default_currency: string } | undefined
  if (!row) throw new Error(`customer_not_found: ${id}`)
  return { id: row.id, defaultCurrency: row.default_currency }
}

/** Supplier counterpart of `requireActiveCustomer`. Throws `supplier_not_found`. */
export function requireActiveSupplier(id: string): { id: string; defaultCurrency: string } {
  const row = getDb()
    .prepare('SELECT id, default_currency FROM suppliers WHERE id = ? AND deleted_at IS NULL')
    .get(id) as { id: string; default_currency: string } | undefined
  if (!row) throw new Error(`supplier_not_found: ${id}`)
  return { id: row.id, defaultCurrency: row.default_currency }
}
