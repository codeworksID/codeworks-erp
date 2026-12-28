/**
 * Seller and buyer e-invoice identity (plan e-invoicing, D1 and D4).
 *
 * `einvoice:getConfig` / `setConfig` manage the single seller config row
 * plus its tax-code categories; `einvoice:getPartySettings` /
 * `setPartySettings` manage one customer's buyer identity.
 */
import { checkIdentifier, type EinvoiceFormat } from '../../shared/einvoice'
import { audit } from '../audit/writer'
import { getCurrentActorUserId } from '../auth/actor-context'
import { getDb } from '../db/connection'
import { effectiveRegion } from '../region/service'

type Db = ReturnType<typeof getDb>

export type EinvoiceConfigErrorCode =
  | 'EINVOICE_ENDPOINT_INVALID'
  | 'EINVOICE_NOT_EXPORTABLE'
  | 'NOT_FOUND'

export class EinvoiceConfigError extends Error {
  constructor(
    readonly code: EinvoiceConfigErrorCode,
    message: string
  ) {
    super(message)
    this.name = 'EinvoiceConfigError'
  }
}

export interface TaxCategorySetting {
  taxCodeId: string
  taxCode: string
  category: string
  exemptionReasonCode: string | null
  exemptionReason: string | null
}

export interface EinvoiceConfig {
  endpointScheme: string | null
  endpointId: string | null
  vatId: string | null
  legalId: string | null
  legalIdScheme: string | null
  street: string | null
  city: string | null
  postalCode: string | null
  paymentAccountId: string | null
  paymentAccountName: string | null
  paymentBic: string | null
  defaultFormat: EinvoiceFormat
  taxCategories: TaxCategorySetting[]
  updatedAt: number | null
}

export interface ConfigInput {
  endpointScheme: string | null
  endpointId: string | null
  vatId: string | null
  legalId: string | null
  legalIdScheme: string | null
  street: string | null
  city: string | null
  postalCode: string | null
  paymentAccountId: string | null
  paymentAccountName: string | null
  paymentBic: string | null
  defaultFormat: EinvoiceFormat
  taxCategories: Array<{
    taxCodeId: string
    category: string
    exemptionReasonCode: string | null
    exemptionReason: string | null
  }>
}

export interface PartySettings {
  customerId: string
  endpointScheme: string | null
  endpointId: string | null
  vatId: string | null
  legalId: string | null
  legalIdScheme: string | null
  countryCode: string | null
  street: string | null
  city: string | null
  postalCode: string | null
  buyerReference: string | null
  updatedAt: number | null
}

export interface PartyInput {
  customerId: string
  endpointScheme: string | null
  endpointId: string | null
  vatId: string | null
  legalId: string | null
  legalIdScheme: string | null
  countryCode: string | null
  street: string | null
  city: string | null
  postalCode: string | null
  buyerReference: string | null
}

interface ConfigRow {
  endpoint_scheme: string | null
  endpoint_id: string | null
  vat_id: string | null
  legal_id: string | null
  legal_id_scheme: string | null
  street: string | null
  city: string | null
  postal_code: string | null
  payment_account_id: string | null
  payment_account_name: string | null
  payment_bic: string | null
  default_format: EinvoiceFormat
  updated_at: number
}

interface TaxCategoryRow {
  tax_code_id: string
  tax_code: string
  category: string
  exemption_reason_code: string | null
  exemption_reason: string | null
}

interface PartyRow {
  customer_id: string
  endpoint_scheme: string | null
  endpoint_id: string | null
  vat_id: string | null
  legal_id: string | null
  legal_id_scheme: string | null
  country_code: string | null
  street: string | null
  city: string | null
  postal_code: string | null
  buyer_reference: string | null
  updated_at: number
}

function checkDigits(scheme: string | null, value: string | null): void {
  if (scheme === null || value === null) return
  if (!checkIdentifier(scheme, value)) {
    throw new EinvoiceConfigError(
      'EINVOICE_ENDPOINT_INVALID',
      `einvoice_endpoint_invalid: ${scheme}:${value}`
    )
  }
}

function defaultFormatFor(country: string): EinvoiceFormat {
  if (country === 'SG') return 'pint-sg'
  if (country === 'AU' || country === 'NZ') return 'pint-aunz'
  return 'peppol-bis-3'
}

function readConfigRow(db: Db): ConfigRow | undefined {
  return db
    .prepare(
      `SELECT endpoint_scheme, endpoint_id, vat_id, legal_id, legal_id_scheme, street, city,
              postal_code, payment_account_id, payment_account_name, payment_bic, default_format,
              updated_at
       FROM einvoice_config WHERE id = 1`
    )
    .get() as ConfigRow | undefined
}

function readTaxCategories(db: Db): TaxCategorySetting[] {
  const rows = db
    .prepare(
      `SELECT c.tax_code_id, t.code AS tax_code, c.category, c.exemption_reason_code,
              c.exemption_reason
       FROM einvoice_tax_categories c
       JOIN tax_codes t ON t.id = c.tax_code_id
       ORDER BY t.code ASC`
    )
    .all() as TaxCategoryRow[]
  return rows.map((row) => ({
    taxCodeId: row.tax_code_id,
    taxCode: row.tax_code,
    category: row.category,
    exemptionReasonCode: row.exemption_reason_code,
    exemptionReason: row.exemption_reason,
  }))
}

function configFromRow(db: Db, row: ConfigRow): EinvoiceConfig {
  return {
    endpointScheme: row.endpoint_scheme,
    endpointId: row.endpoint_id,
    vatId: row.vat_id,
    legalId: row.legal_id,
    legalIdScheme: row.legal_id_scheme,
    street: row.street,
    city: row.city,
    postalCode: row.postal_code,
    paymentAccountId: row.payment_account_id,
    paymentAccountName: row.payment_account_name,
    paymentBic: row.payment_bic,
    defaultFormat: row.default_format,
    taxCategories: readTaxCategories(db),
    updatedAt: row.updated_at,
  }
}

function partyFromRow(row: PartyRow): PartySettings {
  return {
    customerId: row.customer_id,
    endpointScheme: row.endpoint_scheme,
    endpointId: row.endpoint_id,
    vatId: row.vat_id,
    legalId: row.legal_id,
    legalIdScheme: row.legal_id_scheme,
    countryCode: row.country_code,
    street: row.street,
    city: row.city,
    postalCode: row.postal_code,
    buyerReference: row.buyer_reference,
    updatedAt: row.updated_at,
  }
}

function requireCustomer(customerId: string, db: Db): void {
  const row = db
    .prepare('SELECT id FROM customers WHERE id = ? AND deleted_at IS NULL')
    .get(customerId)
  if (!row) {
    throw new EinvoiceConfigError('NOT_FOUND', `customer_not_found: ${customerId}`)
  }
}

function readPartyRow(customerId: string, db: Db): PartyRow | undefined {
  return db
    .prepare(
      `SELECT customer_id, endpoint_scheme, endpoint_id, vat_id, legal_id, legal_id_scheme,
              country_code, street, city, postal_code, buyer_reference, updated_at
       FROM customer_einvoice WHERE customer_id = ?`
    )
    .get(customerId) as PartyRow | undefined
}

/** D4: seller identity, or the empty defaults (format by region). */
export function getConfig(db: Db = getDb()): EinvoiceConfig {
  const row = readConfigRow(db)
  if (row) return configFromRow(db, row)
  return {
    endpointScheme: null,
    endpointId: null,
    vatId: null,
    legalId: null,
    legalIdScheme: null,
    street: null,
    city: null,
    postalCode: null,
    paymentAccountId: null,
    paymentAccountName: null,
    paymentBic: null,
    defaultFormat: defaultFormatFor(effectiveRegion(db).country),
    taxCategories: [],
    updatedAt: null,
  }
}

/** D4: check digits, tax codes, then replace config + categories and audit. */
export function setConfig(input: ConfigInput, db: Db = getDb()): EinvoiceConfig {
  checkDigits(input.endpointScheme, input.endpointId)
  checkDigits(input.legalIdScheme, input.legalId)

  for (const category of input.taxCategories) {
    const found = db.prepare('SELECT id FROM tax_codes WHERE id = ?').get(category.taxCodeId)
    if (!found) {
      throw new EinvoiceConfigError('NOT_FOUND', `tax_code_not_found: ${category.taxCodeId}`)
    }
  }

  const previous = readConfigRow(db)
  const before = previous ? configFromRow(db, previous) : null
  const now = Math.floor(Date.now() / 1000)
  const actor = getCurrentActorUserId()

  const tx = db.transaction(() => {
    db.prepare(
      `INSERT INTO einvoice_config (
         id, endpoint_scheme, endpoint_id, vat_id, legal_id, legal_id_scheme, street, city,
         postal_code, payment_account_id, payment_account_name, payment_bic, default_format,
         updated_at, updated_by_user_id
       ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         endpoint_scheme = excluded.endpoint_scheme,
         endpoint_id = excluded.endpoint_id,
         vat_id = excluded.vat_id,
         legal_id = excluded.legal_id,
         legal_id_scheme = excluded.legal_id_scheme,
         street = excluded.street,
         city = excluded.city,
         postal_code = excluded.postal_code,
         payment_account_id = excluded.payment_account_id,
         payment_account_name = excluded.payment_account_name,
         payment_bic = excluded.payment_bic,
         default_format = excluded.default_format,
         updated_at = excluded.updated_at,
         updated_by_user_id = excluded.updated_by_user_id`
    ).run(
      input.endpointScheme,
      input.endpointId,
      input.vatId,
      input.legalId,
      input.legalIdScheme,
      input.street,
      input.city,
      input.postalCode,
      input.paymentAccountId,
      input.paymentAccountName,
      input.paymentBic,
      input.defaultFormat,
      now,
      actor
    )
    db.prepare('DELETE FROM einvoice_tax_categories').run()
    const insert = db.prepare(
      `INSERT INTO einvoice_tax_categories (
         tax_code_id, category, exemption_reason_code, exemption_reason, updated_at
       ) VALUES (?, ?, ?, ?, ?)`
    )
    for (const category of input.taxCategories) {
      insert.run(
        category.taxCodeId,
        category.category,
        category.exemptionReasonCode,
        category.exemptionReason,
        now
      )
    }
    const after = getConfig(db)
    audit({
      entity: 'einvoice_config',
      entityId: '1',
      action: 'save',
      before,
      after,
    })
    return after
  })
  return tx()
}

/** D4: buyer identity for a live customer, or empty defaults. */
export function getPartySettings(
  customerId: string,
  db: Db = getDb(),
  options: { includeDeleted?: boolean } = {}
): PartySettings {
  // A posted document keeps its buyer after the customer moves to the trash.
  if (!options.includeDeleted) requireCustomer(customerId, db)
  const row = readPartyRow(customerId, db)
  if (row) return partyFromRow(row)
  return {
    customerId,
    endpointScheme: null,
    endpointId: null,
    vatId: null,
    legalId: null,
    legalIdScheme: null,
    countryCode: null,
    street: null,
    city: null,
    postalCode: null,
    buyerReference: null,
    updatedAt: null,
  }
}

/** D4: check digits, live customer, then upsert the buyer identity and audit. */
export function setPartySettings(input: PartyInput, db: Db = getDb()): PartySettings {
  checkDigits(input.endpointScheme, input.endpointId)
  checkDigits(input.legalIdScheme, input.legalId)
  requireCustomer(input.customerId, db)

  const previous = readPartyRow(input.customerId, db)
  const before = previous ? partyFromRow(previous) : null
  const now = Math.floor(Date.now() / 1000)

  const tx = db.transaction(() => {
    db.prepare(
      `INSERT INTO customer_einvoice (
         customer_id, endpoint_scheme, endpoint_id, vat_id, legal_id, legal_id_scheme,
         country_code, street, city, postal_code, buyer_reference, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(customer_id) DO UPDATE SET
         endpoint_scheme = excluded.endpoint_scheme,
         endpoint_id = excluded.endpoint_id,
         vat_id = excluded.vat_id,
         legal_id = excluded.legal_id,
         legal_id_scheme = excluded.legal_id_scheme,
         country_code = excluded.country_code,
         street = excluded.street,
         city = excluded.city,
         postal_code = excluded.postal_code,
         buyer_reference = excluded.buyer_reference,
         updated_at = excluded.updated_at`
    ).run(
      input.customerId,
      input.endpointScheme,
      input.endpointId,
      input.vatId,
      input.legalId,
      input.legalIdScheme,
      input.countryCode,
      input.street,
      input.city,
      input.postalCode,
      input.buyerReference,
      now
    )
    const after = getPartySettings(input.customerId, db)
    audit({
      entity: 'customer_einvoice',
      entityId: input.customerId,
      action: 'save',
      before,
      after,
    })
    return after
  })
  return tx()
}
