/**
 * Shared helpers for the e-invoicing parity files (einvoice.test.ts,
 * mail.test.ts), plan e-invoicing.
 *
 * The German world (`seedDeWorld`): region DE (EUR, half-up), company
 * "Kita GmbH", seller e-invoice identity (VAT endpoint 9930, IBAN), the
 * customer "Muster & Co KG" with a GLN endpoint and buyer reference, a
 * bare customer without e-invoice data, four items and:
 *   - INV/2027/001  posted, EUR, exclusive prices, 3 lines (S 19 %, S 7 %)
 *   - INV/2027/002  posted, tax-inclusive prices, 1 line
 *   - CN/2027/001   posted credit note against INV/2027/001, 1 line
 * Every id is fixed; dates are LOCAL noon, so the IssueDate holds in
 * every zone. Nothing here reads the real clock.
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect } from 'vitest'
import { ADMIN_WINDOW } from './fixtures'
import type { Backend, Envelope } from './harness'

export const GUEST_WINDOW = 3

export const EINVOICE_CHANNELS = [
  'einvoice:getConfig',
  'einvoice:setConfig',
  'einvoice:getPartySettings',
  'einvoice:setPartySettings',
  'einvoice:validate',
  'einvoice:export',
] as const

export const MAIL_CHANNELS = [
  'mail:status',
  'mail:getSettings',
  'mail:setSettings',
  'mail:test',
  'mail:send',
  'mail:listLog',
] as const

export const ADMIN_ONLY = [
  'einvoice:setConfig',
  'mail:getSettings',
  'mail:setSettings',
  'mail:test',
]

export const BIS3_ID = 'urn:cen.eu:en16931:2017#compliant#urn:fdc:peppol.eu:2017:poacc:billing:3.0'
export const BIS3_PROFILE = 'urn:fdc:peppol.eu:2017:poacc:billing:01:1.0'
export const PINT_SG_ID = 'urn:peppol:pint:billing-1@sg-1'
export const PINT_AUNZ_ID = 'urn:peppol:pint:billing-1@aunz-1'
export const PINT_PROFILE = 'urn:peppol:bis:billing'

export const CUST = 'cust-de'
export const BARE = 'cust-bare'
export const ITEM_W = 'it-widget'
export const ITEM_S = 'it-service'
export const ITEM_B = 'it-book'
export const ITEM_Z = 'it-sack'
export const INV1 = 'inv-de-1'
export const INV2 = 'inv-de-2'
export const CN1 = 'cn-de-1'

/** A valid GLN (GS1 check digit 2) and the same number with a wrong check digit. */
export const GLN_OK = '4000001123452'
export const GLN_BAD = '4000001123453'
/** A valid ABN (mod 89) and the same number with the last digit changed. */
export const ABN_OK = '51824753556'
export const ABN_BAD = '51824753557'

/** Valid / invalid identifiers for the other check-digit schemes (D4). */
export const NO_OK = '923609016'
export const NO_BAD = '923609017'
export const BE_OK = '0403123486'
export const BE_BAD = '0403123487'
export const SE_OK = '5560360793'
export const SE_BAD = '5560360794'
export const DK_OK = 'DK12345678'
export const DK_BAD = 'DK1234567X'

/**
 * The PINT SG document UUID (D7): the first 16 bytes of
 * SHA-256("codeworks-erp:<documentType>:<documentId>") with the RFC 9562
 * version nibble set to 8 and the variant bits to 10, lowercase 8-4-4-4-12.
 */
export function sgUuid(documentType: string, documentId: string): string {
  const b = createHash('sha256')
    .update(`codeworks-erp:${documentType}:${documentId}`, 'utf8')
    .digest()
  const bytes = Buffer.from(b.subarray(0, 16))
  bytes[6] = ((bytes[6] as number) & 0x0f) | 0x80
  bytes[8] = ((bytes[8] as number) & 0x3f) | 0x80
  const h = bytes.toString('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

/** Unix seconds of LOCAL noon on y-m-d. */
export function localNoon(y: number, m: number, d: number): number {
  return Math.floor(new Date(y, m - 1, d, 12, 0, 0).getTime() / 1000)
}

export const DE_REGION = {
  country: 'DE',
  baseCurrency: 'EUR',
  timezone: 'Europe/Berlin',
  fiscalYearStartMonth: 1,
}
export const SG_REGION = {
  country: 'SG',
  baseCurrency: 'SGD',
  timezone: 'Asia/Singapore',
  fiscalYearStartMonth: 1,
}
export const AU_REGION = {
  country: 'AU',
  baseCurrency: 'AUD',
  timezone: 'Australia/Sydney',
  fiscalYearStartMonth: 7,
}
export const NZ_REGION = {
  country: 'NZ',
  baseCurrency: 'NZD',
  timezone: 'Pacific/Auckland',
  fiscalYearStartMonth: 4,
}

/** The full seller identity of the German world (einvoice:setConfig payload). */
export const DE_CONFIG = {
  endpointScheme: '9930',
  endpointId: 'DE123456789',
  vatId: 'DE123456789',
  legalId: 'HRB12345',
  legalIdScheme: null,
  street: 'Hauptstrasse 1',
  city: 'Berlin',
  postalCode: '10115',
  paymentAccountId: 'DE89370400440532013000',
  paymentAccountName: 'Kita GmbH',
  paymentBic: 'COBADEFFXXX',
  defaultFormat: 'peppol-bis-3',
  taxCategories: [] as Array<{
    taxCodeId: string
    category: string
    exemptionReasonCode: string | null
    exemptionReason: string | null
  }>,
}

/** The buyer identity of "Muster & Co KG" (einvoice:setPartySettings payload). */
export const DE_PARTY = {
  customerId: CUST,
  endpointScheme: '0088',
  endpointId: GLN_OK,
  vatId: 'DE987654321',
  legalId: null as string | null,
  legalIdScheme: null as string | null,
  countryCode: 'DE',
  street: 'Ringstrasse 5',
  city: 'Hamburg',
  postalCode: '20095',
  buyerReference: 'PO-4711',
}

export async function ok(
  backend: Backend,
  channel: string,
  payload: unknown,
  sender: number = ADMIN_WINDOW
): Promise<Envelope> {
  const res = await backend.invoke(channel, payload, sender)
  if (res.ok !== true) throw new Error(`${channel} failed: ${JSON.stringify(res)}`)
  return res
}

export function guard(res: Envelope): { ok: unknown; code: unknown } {
  return { ok: res.ok, code: res.code }
}

/** `region:apply` as the admin; throws unless it succeeds. */
export async function applyRegion(backend: Backend, region: typeof DE_REGION): Promise<void> {
  await ok(backend, 'region:apply', region)
}

/** The id of a seeded tax code (ids are nanoids). */
export async function taxCodeId(backend: Backend, code: string): Promise<string> {
  const rows = await backend.sql<{ id: string }>('SELECT id FROM tax_codes WHERE code = ?', [code])
  const id = rows[0]?.id
  if (id === undefined) throw new Error(`no tax code ${code}`)
  return id
}

export async function insertCustomer(
  backend: Backend,
  c: { id: string; code: string; name: string; email?: string | null; currency?: string }
): Promise<void> {
  await backend.exec(
    `INSERT INTO customers (id, code, name, email, default_currency, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 1, 1)`,
    [c.id, c.code, c.name, c.email ?? null, c.currency ?? 'EUR']
  )
}

export async function insertItem(
  backend: Backend,
  i: { id: string; sku: string; name: string; uom: string }
): Promise<void> {
  await backend.exec(
    `INSERT INTO items (id, sku, name, uom, default_cost, is_active, item_type, created_at, updated_at)
     VALUES (?, ?, ?, ?, '0', 1, 'stock', 1, 1)`,
    [i.id, i.sku, i.name, i.uom]
  )
}

export interface LineFixture {
  item: string
  qty: string
  price: string
  rate: string
  taxCode?: string | null
}

export interface InvoiceFixture {
  id: string
  number: string | null
  customer: string
  status: 'draft' | 'posted' | 'paid' | 'void'
  currency?: string
  rate?: string
  inclusive?: boolean
  subtotal: string
  tax: string
  total: string
  issuedAt: number
  dueAt?: number | null
  deletedAt?: number | null
  lines: LineFixture[]
}

/** A sales invoice and its lines, inserted in line order (rowid order). */
export async function insertInvoice(backend: Backend, f: InvoiceFixture): Promise<void> {
  await backend.exec(
    `INSERT INTO sales_invoices (id, customer_id, currency_code, fx_rate_locked, prices_include_tax, subtotal,
       tax_amount, total, status, issued_at_utc, posted_at_utc, due_at_utc, deleted_at, document_number,
       created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      f.id,
      f.customer,
      f.currency ?? 'EUR',
      f.rate ?? '1',
      f.inclusive === true ? 1 : 0,
      f.subtotal,
      f.tax,
      f.total,
      f.status,
      f.issuedAt,
      f.status === 'draft' ? null : f.issuedAt,
      f.dueAt ?? null,
      f.deletedAt ?? null,
      f.number,
      f.issuedAt,
      f.issuedAt,
    ]
  )
  let n = 0
  for (const l of f.lines) {
    n += 1
    await backend.exec(
      `INSERT INTO sales_invoice_lines (id, sales_invoice_id, item_id, qty, unit_price, line_total, tax_rate,
         tax_code_id, currency_code)
       VALUES (?, ?, ?, ?, ?, '0', ?, ?, ?)`,
      [
        `${f.id}-l${n}`,
        f.id,
        l.item,
        l.qty,
        l.price,
        l.rate,
        l.taxCode ?? null,
        f.currency ?? 'EUR',
      ]
    )
  }
}

export interface CreditLineFixture {
  item: string | null
  description: string
  qty: string
  price: string
  rate: string
  subtotal: string
  tax: string
  taxCode?: string | null
}

export async function insertCreditNote(
  backend: Backend,
  f: {
    id: string
    number: string | null
    customer: string
    invoiceId: string | null
    status: 'draft' | 'posted' | 'void'
    currency?: string
    reason?: string | null
    subtotal: string
    tax: string
    total: string
    issuedAt: number
    lines: CreditLineFixture[]
  }
): Promise<void> {
  await backend.exec(
    `INSERT INTO sales_credit_notes (id, document_number, customer_id, invoice_id, currency_code, fx_rate_locked,
       subtotal, tax_amount, total, status, reason, issued_at_utc, posted_at_utc, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, '1', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      f.id,
      f.number,
      f.customer,
      f.invoiceId,
      f.currency ?? 'EUR',
      f.subtotal,
      f.tax,
      f.total,
      f.status,
      f.reason ?? null,
      f.issuedAt,
      f.status === 'draft' ? null : f.issuedAt,
      f.issuedAt,
      f.issuedAt,
    ]
  )
  let n = 0
  for (const l of f.lines) {
    n += 1
    await backend.exec(
      `INSERT INTO sales_credit_note_lines (id, credit_note_id, item_id, description, qty, unit_price, tax_rate,
         tax_code_id, line_subtotal, line_tax, restock)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
      [
        `${f.id}-l${n}`,
        f.id,
        l.item,
        l.description,
        l.qty,
        l.price,
        l.rate,
        l.taxCode ?? null,
        l.subtotal,
        l.tax,
      ]
    )
  }
}

/** The three-line invoice INV/2027/001 (19 %: 145.00 → 27.55; 7 %: 29.97 → 2.10). */
export const INV1_FIXTURE: InvoiceFixture = {
  id: INV1,
  number: 'INV/2027/001',
  customer: CUST,
  status: 'posted',
  subtotal: '174.97',
  tax: '29.65',
  total: '204.62',
  issuedAt: localNoon(2027, 1, 10),
  dueAt: localNoon(2027, 2, 9),
  lines: [
    { item: ITEM_W, qty: '2', price: '12.50', rate: '19' },
    { item: ITEM_S, qty: '1.5', price: '80.00', rate: '19' },
    { item: ITEM_B, qty: '3', price: '9.99', rate: '7' },
  ],
}

/**
 * The German world. Applies region DE first (documents lock the region),
 * then the company profile, the seller identity, the customers, items
 * and the three documents in the file header.
 */
export async function seedDeWorld(backend: Backend): Promise<void> {
  await applyRegion(backend, DE_REGION)
  await ok(backend, 'company:update', {
    name: 'Kita GmbH',
    address: 'Hauptstrasse 1, 10115 Berlin',
    phone: '+49 30 1234567',
    email: 'billing@kita.example',
    npwp: '',
  })
  await insertCustomer(backend, {
    id: CUST,
    code: 'C-100',
    name: 'Muster & Co KG',
    email: 'ap@muster.example',
  })
  await insertCustomer(backend, { id: BARE, code: 'C-200', name: 'Ohne Daten AG' })
  await insertItem(backend, { id: ITEM_W, sku: 'W-1', name: 'Widget', uom: 'pcs' })
  await insertItem(backend, { id: ITEM_S, sku: 'S-1', name: 'Service hour', uom: 'hour' })
  await insertItem(backend, { id: ITEM_B, sku: 'B-1', name: 'Book', uom: 'unit' })
  await insertItem(backend, { id: ITEM_Z, sku: 'Z-1', name: 'Cement', uom: 'zak' })
  await ok(backend, 'einvoice:setConfig', DE_CONFIG)
  await ok(backend, 'einvoice:setPartySettings', DE_PARTY)
  await insertInvoice(backend, INV1_FIXTURE)
  // 3 × 9.99 gross at 19 % inclusive: tax 29.97 × 19/119 = 4.785… → 4.79, net 25.18.
  await insertInvoice(backend, {
    id: INV2,
    number: 'INV/2027/002',
    customer: CUST,
    status: 'paid',
    inclusive: true,
    subtotal: '25.18',
    tax: '4.79',
    total: '29.97',
    issuedAt: localNoon(2027, 1, 11),
    dueAt: localNoon(2027, 2, 10),
    lines: [{ item: ITEM_W, qty: '3', price: '9.99', rate: '19' }],
  })
  await insertCreditNote(backend, {
    id: CN1,
    number: 'CN/2027/001',
    customer: CUST,
    invoiceId: INV1,
    status: 'posted',
    subtotal: '12.50',
    tax: '2.38',
    total: '14.88',
    issuedAt: localNoon(2027, 1, 12),
    lines: [
      {
        item: ITEM_W,
        description: 'Widget returned',
        qty: '1',
        price: '12.50',
        rate: '19',
        subtotal: '12.50',
        tax: '2.38',
      },
    ],
  })
}

/** `<dataDir>/exports/<file>` read as UTF-8. */
export function readExport(dataDir: string, file: string): string {
  return readFileSync(join(dataDir, 'exports', file), 'utf8')
}

/** Every audit row of one entity, parsed. */
export async function auditOf(
  backend: Backend,
  entity: string
): Promise<Array<{ entityId: string; action: string; before: unknown; after: unknown }>> {
  const rows = await backend.sql<{
    entity_id: string
    action: string
    before_json: string | null
    after_json: string | null
  }>(
    'SELECT entity_id, action, before_json, after_json FROM audit_log WHERE entity = ? ORDER BY rowid',
    [entity]
  )
  return rows.map((r) => ({
    entityId: r.entity_id,
    action: r.action,
    before: r.before_json === null ? null : JSON.parse(r.before_json),
    after: r.after_json === null ? null : JSON.parse(r.after_json),
  }))
}

export async function count(backend: Backend, table: string): Promise<number> {
  const rows = await backend.sql<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)
  return rows[0]?.n ?? -1
}

/** Asserts every payload answers IPC_VALIDATION_FAILED. */
export async function expectInvalid(
  backend: Backend,
  channel: string,
  payloads: unknown[],
  sender: number = ADMIN_WINDOW
): Promise<void> {
  for (const p of payloads) {
    expect(guard(await backend.invoke(channel, p, sender)), JSON.stringify(p)).toEqual({
      ok: false,
      code: 'IPC_VALIDATION_FAILED',
    })
  }
}

/** One XML document from its lines, with the trailing newline the exporter writes. */
export function xml(lines: string[]): string {
  return `${lines.join('\n')}\n`
}

/** Indent every line of a block by `n` spaces. */
export function indent(n: number, lines: string[]): string[] {
  const pad = ' '.repeat(n)
  return lines.map((l) => `${pad}${l}`)
}
