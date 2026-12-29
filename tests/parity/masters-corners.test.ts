/**
 * Parity — corner cases for customers, suppliers and their balance
 * summaries.
 *
 * Runs against the Rust core.
 *
 * Covered: error codes chosen by case-insensitive substring tests in a
 * fixed order (so text echoed from the input can steer them), which unique
 * index SQLite names first, '' tax ids, update check order, partial unique
 * code index, unknown currency on update, automatic codes ignoring deleted
 * rows and the 100,000-skip limit, payment-terms bounds, country-code and
 * NITKU normalisation edges, updates that change nothing, the audit actor
 * on update and delete, supplier differences, list offsets and integer
 * bounds; summaries: payment/credit base fallbacks, void reversals, paid
 * and posted-without-date documents, deleted documents, due == now,
 * overpayment, foreign-currency sign mismatch, negative zero, last
 * activity sources, 20-significant-digit arithmetic, bill AP value rules.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  DAY,
  insertBill,
  insertCreditNote,
  insertCustomer,
  insertDebitNote,
  insertInvoice,
  insertItem,
  insertPaymentMade,
  insertPaymentReceived,
  insertPurchaseOrder,
  insertStockMovementIn,
  insertSupplier,
  insertWarehouse,
  invokeOutcome,
  STAFF_WINDOW,
  signInBoth,
} from './fixtures'
import { BACKENDS, type Backend, T0 } from './harness'

async function summary(backend: Backend, channel: 'customer' | 'supplier', id: string) {
  const res =
    channel === 'customer'
      ? await backend.invoke('masters:getCustomerSummary', { customerId: id }, STAFF_WINDOW)
      : await backend.invoke('masters:getSupplierSummary', { supplierId: id }, STAFF_WINDOW)
  expect(res.ok, JSON.stringify(res)).toBe(true)
  return res.summary
}

describe.each(BACKENDS)('masters corners ($name backend)', (backend) => {
  let staffId = ''

  beforeEach(async () => {
    await backend.start()
    await backend.setNow(T0)
    ;({ staffId } = await signInBoth(backend))
  })

  afterEach(async () => {
    await backend.stop()
  })

  const saveCustomer = (payload: Record<string, unknown>) =>
    backend.invoke('masters:saveCustomer', payload, STAFF_WINDOW)
  const saveSupplier = (payload: Record<string, unknown>) =>
    backend.invoke('masters:saveSupplier', payload, STAFF_WINDOW)

  describe('error mapping', () => {
    it('picks the code by case-insensitive text match, in a fixed order', async () => {
      expect(await saveCustomer({ id: 'duplicate_tax_id', name: 'X' })).toEqual({
        ok: false,
        code: 'MASTERS_DUPLICATE_TAX_ID',
        message: 'customer_not_found: duplicate_tax_id',
      })
      expect(await saveCustomer({ id: 'Customer_Code_Exists', name: 'X' })).toEqual({
        ok: false,
        code: 'MASTERS_CUSTOMER_CODE_EXISTS',
        message: 'customer_not_found: Customer_Code_Exists',
      })
      expect(await saveCustomer({ name: 'X', nitku: 'duplicate_tax_id' })).toEqual({
        ok: false,
        code: 'MASTERS_DUPLICATE_TAX_ID',
        message: 'invalid_nitku: duplicate_tax_id',
      })
      expect(await saveCustomer({ name: 'X', nitku: 'customer_not_found' })).toEqual({
        ok: false,
        code: 'MASTERS_CUSTOMER_NOT_FOUND',
        message: 'invalid_nitku: customer_not_found',
      })
      await saveCustomer({ code: 'K1', name: 'A', taxId: 'customer_code_exists' })
      expect(await saveCustomer({ code: 'K2', name: 'B', taxId: 'customer_code_exists' })).toEqual({
        ok: false,
        code: 'MASTERS_CUSTOMER_CODE_EXISTS',
        message: 'duplicate_tax_id: customer_code_exists',
      })
      expect(await saveSupplier({ id: 'supplier_code_exists', name: 'X' })).toEqual({
        ok: false,
        code: 'MASTERS_SUPPLIER_CODE_EXISTS',
        message: 'supplier_not_found: supplier_code_exists',
      })
    })

    it('reports the code index when both code and tax id clash, and stores a blank tax id as none', async () => {
      await saveCustomer({ code: 'C1', name: 'a', taxId: 'T1' })
      expect(await saveCustomer({ code: 'C1', name: 'b', taxId: 'T1' })).toEqual({
        ok: false,
        code: 'MASTERS_CUSTOMER_CODE_EXISTS',
        message: 'customer_code_exists: C1',
      })
      const blank = await saveCustomer({ code: 'C2', name: 'b', taxId: '' })
      expect((blank.customer as { taxId: string | null }).taxId).toBeNull()
      expect(await saveCustomer({ code: 'C3', name: 'b', taxId: ' ' })).toMatchObject({ ok: true })
    })

    it('checks not-found before normalising on update, and the country before the NITKU on create', async () => {
      expect(await saveCustomer({ id: 'nope', name: 'X', taxCountry: '1A' })).toEqual({
        ok: false,
        code: 'MASTERS_CUSTOMER_NOT_FOUND',
        message: 'customer_not_found: nope',
      })
      expect(await saveCustomer({ name: 'X', taxCountry: '1A', nitku: 'abc' })).toEqual({
        ok: false,
        code: 'MASTERS_INVALID_INPUT',
        message: 'invalid_tax_country: 1A',
      })
      expect(await backend.sql('SELECT * FROM customers')).toEqual([])
      expect(
        await backend.sql("SELECT * FROM settings WHERE key = 'sequence.config.customer'")
      ).toEqual([])
    })
  })

  describe('updates', () => {
    it('an emptied tax id is removed, for any number of customers and suppliers', async () => {
      for (const [save, key] of [
        [saveCustomer, 'customer'],
        [saveSupplier, 'supplier'],
      ] as const) {
        for (const n of ['1', '2']) {
          const made = (await save({ code: `T${n}`, name: n, taxId: `N${n}` }))[key] as {
            id: string
          }
          expect((await save({ id: made.id, name: n }))[key]).toMatchObject({ taxId: `N${n}` })
          expect((await save({ id: made.id, name: n, taxId: '' }))[key]).toMatchObject({
            taxId: null,
          })
        }
        expect(await save({ code: 'T3', name: '3', taxId: 'N1' })).toMatchObject({ ok: true })
      }
    })

    it('reports clashes on update with the trimmed code and merged tax id, and may reuse a deleted code', async () => {
      const a = await saveCustomer({ code: 'K1', name: 'A', taxId: 'TA' })
      const b = await saveCustomer({ code: 'K3', name: 'B', taxId: 'TB' })
      const bId = (b.customer as { id: string }).id
      expect(await saveCustomer({ id: bId, name: 'B', code: ' K1 ' })).toEqual({
        ok: false,
        code: 'MASTERS_CUSTOMER_CODE_EXISTS',
        message: 'customer_code_exists: K1',
      })
      expect(await saveCustomer({ id: bId, name: 'B', taxId: 'TA' })).toEqual({
        ok: false,
        code: 'MASTERS_DUPLICATE_TAX_ID',
        message: 'duplicate_tax_id: TA',
      })
      const audits = await backend.sql<{ n: number }>(
        "SELECT COUNT(*) AS n FROM audit_log WHERE entity = 'customer'"
      )
      expect(audits[0]?.n).toBe(2)
      await backend.invoke(
        'masters:softDeleteCustomer',
        { id: (a.customer as { id: string }).id },
        STAFF_WINDOW
      )
      const reuse = await saveCustomer({ id: bId, name: 'B', code: 'K1' })
      expect(reuse.customer).toMatchObject({ code: 'K1', taxId: 'TB' })
    })

    it('fails an update with an unknown currency without writing anything', async () => {
      const b = await saveCustomer({ code: 'K1', name: 'B' })
      const id = (b.customer as { id: string }).id
      await backend.setNow(T0 + 9)
      const outcome = await invokeOutcome(
        backend,
        'masters:saveCustomer',
        { id, name: 'B', defaultCurrency: 'EUR' },
        STAFF_WINDOW
      )
      expect(outcome).toEqual({ kind: 'failure', message: 'FOREIGN KEY constraint failed' })
      expect(await backend.sql('SELECT updated_at FROM customers')).toEqual([{ updated_at: T0 }])
      const updates = await backend.sql<{ n: number }>(
        "SELECT COUNT(*) AS n FROM audit_log WHERE entity = 'customer' AND action = 'update'"
      )
      expect(updates[0]?.n).toBe(0)
    })

    it('writes and audits an update that changes nothing, with the session user on every audit row', async () => {
      const c = await saveCustomer({ code: 'C-1', name: 'One' })
      const id = (c.customer as { id: string }).id
      await backend.setNow(T0 + 60)
      const same = await saveCustomer({ id, name: 'One' })
      expect((same.customer as { updatedAt: number }).updatedAt).toBe(T0 + 60)
      await backend.invoke('masters:softDeleteCustomer', { id }, STAFF_WINDOW)
      const rows = await backend.sql<{ action: string; actor_user_id: string }>(
        "SELECT action, actor_user_id FROM audit_log WHERE entity = 'customer' ORDER BY rowid"
      )
      expect(rows).toEqual([
        { action: 'create', actor_user_id: staffId },
        { action: 'update', actor_user_id: staffId },
        { action: 'delete', actor_user_id: staffId },
      ])
    })
  })

  describe('automatic codes', () => {
    it('ignores deleted codes when allocating', async () => {
      await backend.exec(
        "INSERT INTO customers (id, code, name, default_currency, created_at, updated_at, deleted_at) VALUES ('x1', 'CUST-001', 'n', 'IDR', 0, 0, 5)"
      )
      const c = await saveCustomer({ name: 'C' })
      expect((c.customer as { code: string }).code).toBe('CUST-001')
      expect(
        await backend.sql("SELECT value FROM settings WHERE key = 'sequence.config.customer'")
      ).toEqual([{ value: '{"pattern":"CUST-[0-999]","nextNumber":2,"resetPolicy":"never"}' }])
    })

    it('skips up to 100,000 taken codes, and fails one past that without writing', async () => {
      await backend.exec(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 100000) INSERT INTO customers (id, code, name, default_currency, created_at, updated_at) SELECT 'x' || i, printf('CUST-%03d', i), 'n', 'IDR', 0, 0 FROM n"
      )
      const ok = await saveCustomer({ name: 'A' })
      expect((ok.customer as { code: string }).code).toBe('CUST-100001')
      expect(
        await backend.sql("SELECT value FROM settings WHERE key = 'sequence.config.customer'")
      ).toEqual([{ value: '{"pattern":"CUST-[0-999]","nextNumber":100002,"resetPolicy":"never"}' }])
      await backend.exec("DELETE FROM settings WHERE key = 'sequence.config.customer'")
      const before = await backend.sql<{ n: number }>('SELECT COUNT(*) AS n FROM customers')
      const fail = await invokeOutcome(backend, 'masters:saveCustomer', { name: 'B' }, STAFF_WINDOW)
      expect(fail).toEqual({ kind: 'failure', message: 'sequence_exhausted: customer' })
      expect(
        await backend.sql("SELECT * FROM settings WHERE key = 'sequence.config.customer'")
      ).toEqual([])
      expect(await backend.sql<{ n: number }>('SELECT COUNT(*) AS n FROM customers')).toEqual(
        before
      )
    })
  })

  describe('normalisation', () => {
    it('accepts the payment-terms bounds and keeps 0 as 0', async () => {
      expect((await saveCustomer({ name: 'x', paymentTermsDays: 0 })).customer).toMatchObject({
        paymentTermsDays: 0,
      })
      expect((await saveCustomer({ name: 'y', paymentTermsDays: 3650 })).customer).toMatchObject({
        paymentTermsDays: 3650,
      })
    })

    it('normalises country codes and NITKU at the edges', async () => {
      const cases: Array<[Record<string, unknown>, Record<string, unknown>]> = [
        [{ taxCountry: '  ' }, { taxCountry: null }],
        [{ taxCountry: '' }, { taxCountry: null }],
        [{ taxCountry: ' cy' }, { taxCountry: 'CY' }],
        [{ taxCountry: 'ßa' }, { taxCountry: 'SSA' }],
        [{ nitku: '   ' }, { nitku: null }],
      ]
      for (const [patch, expected] of cases) {
        const res = await saveCustomer({ name: 'x', ...patch })
        expect(res.customer, JSON.stringify(patch)).toMatchObject(expected)
      }
      expect(await saveCustomer({ name: 'x', taxCountry: 'é' })).toEqual({
        ok: false,
        code: 'MASTERS_INVALID_INPUT',
        message: 'invalid_tax_country: É',
      })
      const arabic = '١٢٣٤٥٦٧٨٩٠١٢٣٤٥٦٧٨٩٠١٢'
      expect(await saveCustomer({ name: 'x', nitku: arabic })).toEqual({
        ok: false,
        code: 'MASTERS_INVALID_INPUT',
        message: `invalid_nitku: ${arabic}`,
      })
    })
  })

  describe('suppliers and lists', () => {
    it('ignores customer-only fields on a supplier and mirrors the customer rules', async () => {
      const s = await saveSupplier({ name: 'S', taxCountry: '1A', nitku: 'abc', ppnCollector: 'x' })
      expect(s.ok).toBe(true)
      const sup = s.supplier as Record<string, unknown>
      expect(sup.code).toBe('SUP-001')
      expect('taxCountry' in sup).toBe(false)
      const id = sup.id as string
      const blank = await saveSupplier({ id, name: 'S2', code: '  ' })
      expect((blank.supplier as { code: string }).code).toBe('SUP-001')
      expect(await backend.invoke('masters:softDeleteSupplier', { id }, STAFF_WINDOW)).toEqual({
        ok: true,
      })
      expect(await backend.invoke('masters:softDeleteSupplier', { id }, STAFF_WINDOW)).toEqual({
        ok: false,
        code: 'MASTERS_SUPPLIER_NOT_FOUND',
        message: `supplier_not_found: ${id}`,
      })
      expect(await saveSupplier({ id, name: 'S' })).toMatchObject({
        code: 'MASTERS_SUPPLIER_NOT_FOUND',
      })
      const fk = await invokeOutcome(
        backend,
        'masters:saveSupplier',
        { name: 'Z', defaultCurrency: 'EUR' },
        STAFF_WINDOW
      )
      expect(fk).toEqual({ kind: 'failure', message: 'FOREIGN KEY constraint failed' })
      const listed = await backend.invoke(
        'masters:listSuppliers',
        { includeDeleted: true },
        STAFF_WINDOW
      )
      expect((listed.suppliers as unknown[]).length).toBe(1)
      expect(
        await backend.invoke('masters:softDeleteCustomer', { id: 'nope' }, STAFF_WINDOW)
      ).toEqual({
        ok: false,
        code: 'MASTERS_CUSTOMER_NOT_FOUND',
        message: 'customer_not_found: nope',
      })
    })

    it('pages with an offset alone and enforces safe-integer bounds', async () => {
      for (const code of ['A', 'B', 'C']) await saveCustomer({ code, name: code })
      const page = await backend.invoke('masters:listCustomers', { offset: 1 }, STAFF_WINDOW)
      expect((page.customers as Array<{ code: string }>).map((c) => c.code)).toEqual(['B', 'C'])
      expect(
        await backend.invoke('masters:listCustomers', { limit: 9007199254740992 }, STAFF_WINDOW)
      ).toMatchObject({
        code: 'IPC_VALIDATION_FAILED',
      })
      expect(
        (await backend.invoke('masters:listCustomers', { limit: 9007199254740991 }, STAFF_WINDOW))
          .ok
      ).toBe(true)
      expect((await backend.invoke('masters:listCustomers', { limit: 2.0 }, STAFF_WINDOW)).ok).toBe(
        true
      )
    })
  })

  describe('customer summary rules', () => {
    it('applies every inclusion rule together', async () => {
      await insertCustomer(backend, { id: 'cx', code: 'CX', name: 'cx', at: T0 - 90 * DAY })
      await insertInvoice(backend, {
        id: 'A',
        customerId: 'cx',
        number: 'A',
        total: '1000',
        status: 'posted',
        postedAt: T0 - 20 * DAY,
        dueAt: T0,
        createdAt: T0 - 20 * DAY,
      })
      await insertInvoice(backend, {
        id: 'B',
        customerId: 'cx',
        number: 'B',
        total: '500',
        status: 'paid',
        postedAt: T0 - 50 * DAY,
        dueAt: T0 - 40 * DAY,
        createdAt: T0 - 50 * DAY,
      })
      await insertPaymentReceived(backend, {
        id: 'pB',
        customerId: 'cx',
        invoiceId: 'B',
        amount: '500',
        paidAt: T0 - 45 * DAY,
      })
      await insertInvoice(backend, {
        id: 'C',
        customerId: 'cx',
        number: 'C',
        total: '300',
        status: 'posted',
        postedAt: T0 - 20 * DAY,
        createdAt: T0 - 20 * DAY,
      })
      await insertInvoice(backend, {
        id: 'Dd',
        customerId: 'cx',
        number: 'Dd',
        currency: 'USD',
        rate: '16000.333',
        total: '10',
        status: 'posted',
        postedAt: T0 - 30 * DAY,
        dueAt: T0 - 1,
        createdAt: T0 - 30 * DAY,
      })
      await insertPaymentReceived(backend, {
        id: 'pD',
        customerId: 'cx',
        invoiceId: 'Dd',
        currency: 'USD',
        amount: '1.25',
        paidAt: T0 - 25 * DAY,
      })
      await backend.exec(
        `INSERT INTO sales_credit_notes (id, document_number, customer_id, invoice_id, currency_code, fx_rate_locked, subtotal, tax_amount, total, total_base, status, issued_at_utc, posted_at_utc, voided_at_utc, created_at, updated_at)
         VALUES ('cnD', 'cnD', 'cx', 'Dd', 'USD', '16000.333', '2', '0', '2', NULL, 'posted', ?, ?, NULL, ?, ?)`,
        [T0 - 24 * DAY, T0 - 24 * DAY, T0 - 24 * DAY, T0 - 24 * DAY]
      )
      await insertCreditNote(backend, {
        id: 'cnV',
        customerId: 'cx',
        invoiceId: 'Dd',
        number: 'cnV',
        total: '1',
        totalBase: '99999',
        status: 'void',
        postedAt: T0 - 23 * DAY,
        voidedAt: T0 - 22 * DAY,
        createdAt: T0 - 23 * DAY,
      })
      await insertInvoice(backend, {
        id: 'E',
        customerId: 'cx',
        number: 'E',
        total: '70',
        status: 'void',
        postedAt: T0 - 60 * DAY,
        createdAt: T0 - 60 * DAY,
      })
      await insertInvoice(backend, {
        id: 'F',
        customerId: 'cx',
        number: 'F',
        total: '40',
        status: 'posted',
        dueAt: T0 - 5 * DAY,
        createdAt: T0 - 6 * DAY,
      })
      await insertInvoice(backend, {
        id: 'G',
        customerId: 'cx',
        number: 'G',
        total: '9999',
        status: 'posted',
        postedAt: T0 - 70 * DAY,
        dueAt: T0 - 60 * DAY,
        deletedAt: T0 - 65 * DAY,
        createdAt: T0 - 70 * DAY,
        updatedAt: T0 + 500,
      })
      await insertPaymentReceived(backend, {
        id: 'pG',
        customerId: 'cx',
        invoiceId: 'G',
        amount: '25',
        amountBase: '25',
        paidAt: T0 - 66 * DAY,
      })
      expect(await summary(backend, 'customer', 'cx')).toEqual({
        partyId: 'cx',
        baseCurrency: 'IDR',
        outstandingBase: '109347.2477',
        overdueBase: '108042.2477',
        openDocumentCount: 4,
        lastActivityAt: T0 - 6 * DAY,
      })
    })

    it('handles overpayment, a foreign-currency sign mismatch and negative zero', async () => {
      await insertCustomer(backend, { id: 'ov', code: 'OV', name: 'ov', at: T0 - 90 * DAY })
      await insertInvoice(backend, {
        id: 'O1',
        customerId: 'ov',
        number: 'O1',
        total: '100',
        status: 'posted',
        postedAt: T0 - 10 * DAY,
        dueAt: T0 - 5 * DAY,
        createdAt: T0 - 10 * DAY,
      })
      await insertPaymentReceived(backend, {
        id: 'pO',
        customerId: 'ov',
        invoiceId: 'O1',
        amount: '150',
        amountBase: '150',
        paidAt: T0 - 8 * DAY,
      })
      expect(await summary(backend, 'customer', 'ov')).toEqual({
        partyId: 'ov',
        baseCurrency: 'IDR',
        outstandingBase: '-50.0000',
        overdueBase: '0.0000',
        openDocumentCount: 0,
        lastActivityAt: T0 - 8 * DAY,
      })

      await insertCustomer(backend, { id: 'fx', code: 'FX', name: 'fx', at: T0 - 90 * DAY })
      await insertInvoice(backend, {
        id: 'X1',
        customerId: 'fx',
        number: 'X1',
        currency: 'USD',
        rate: '16000',
        total: '10',
        status: 'posted',
        postedAt: T0 - 10 * DAY,
        dueAt: T0 - 1,
        createdAt: T0 - 10 * DAY,
      })
      await insertPaymentReceived(backend, {
        id: 'pX',
        customerId: 'fx',
        invoiceId: 'X1',
        currency: 'USD',
        amount: '5',
        amountBase: '200000',
        paidAt: T0 - 8 * DAY,
      })
      expect(await summary(backend, 'customer', 'fx')).toEqual({
        partyId: 'fx',
        baseCurrency: 'IDR',
        outstandingBase: '-40000.0000',
        overdueBase: '0.0000',
        openDocumentCount: 1,
        lastActivityAt: T0 - 8 * DAY,
      })

      await insertCustomer(backend, { id: 'nz', code: 'NZ', name: 'nz', at: T0 - 90 * DAY })
      await insertInvoice(backend, {
        id: 'N1',
        customerId: 'nz',
        number: 'N1',
        total: '1',
        status: 'posted',
        postedAt: T0 - 10 * DAY,
        deletedAt: T0 - 9 * DAY,
        createdAt: T0 - 10 * DAY,
      })
      await insertPaymentReceived(backend, {
        id: 'pN',
        customerId: 'nz',
        invoiceId: 'N1',
        amount: '0.00004',
        amountBase: '0.00004',
        paidAt: T0 - 8 * DAY,
        voidedAt: T0 - 7 * DAY,
      })
      await insertPaymentReceived(backend, {
        id: 'pN2',
        customerId: 'nz',
        invoiceId: 'N1',
        amount: '0.00004',
        amountBase: '0.00004',
        paidAt: T0 - 6 * DAY,
      })
      expect(await summary(backend, 'customer', 'nz')).toEqual({
        partyId: 'nz',
        baseCurrency: 'IDR',
        outstandingBase: '-0.0000',
        overdueBase: '0.0000',
        openDocumentCount: 0,
        lastActivityAt: T0 - 6 * DAY,
      })
    })

    it('uses quotes, draft credit notes and unlinked credit notes for activity and balance', async () => {
      await insertCustomer(backend, { id: 'la', code: 'LA', name: 'la', at: T0 - 90 * DAY })
      await insertInvoice(backend, {
        id: 'L1',
        customerId: 'la',
        number: null,
        total: '5',
        status: 'draft',
        createdAt: T0 - 10 * DAY,
      })
      await backend.exec(
        "INSERT INTO sales_quotes (id, customer_id, currency_code, total, status, created_at, updated_at, document_number) VALUES ('q1', 'la', 'IDR', '0', 'draft', ?, ?, 'Q-1')",
        [T0 - 3 * DAY, T0 - 2 * DAY]
      )
      expect(await summary(backend, 'customer', 'la')).toMatchObject({
        outstandingBase: '0.0000',
        openDocumentCount: 0,
        lastActivityAt: T0 - 2 * DAY,
      })
      await insertCustomer(backend, { id: 'cn', code: 'CN', name: 'cn', at: T0 - 90 * DAY })
      await insertCreditNote(backend, {
        id: 'cnN',
        customerId: 'cn',
        invoiceId: null,
        number: 'N',
        total: '100',
        status: 'posted',
        postedAt: T0 - DAY,
        createdAt: T0 - DAY,
      })
      await insertCreditNote(backend, {
        id: 'cnDraft',
        customerId: 'cn',
        invoiceId: null,
        number: null,
        total: '7',
        status: 'draft',
        createdAt: T0 - 2 * DAY,
      })
      expect(await summary(backend, 'customer', 'cn')).toEqual({
        partyId: 'cn',
        baseCurrency: 'IDR',
        outstandingBase: '-100.0000',
        overdueBase: '0.0000',
        openDocumentCount: 0,
        lastActivityAt: T0 - DAY,
      })
    })

    it('adds with 20 significant digits like decimal.js', async () => {
      await insertCustomer(backend, { id: 'big', code: 'BIG', name: 'big', at: T0 - 90 * DAY })
      await insertInvoice(backend, {
        id: 'i1',
        customerId: 'big',
        number: 'I1',
        total: '12345678901234567.8912',
        status: 'posted',
        postedAt: T0 - 10 * DAY,
        dueAt: T0 - 1,
        createdAt: T0 - 10 * DAY,
      })
      await insertPaymentReceived(backend, {
        id: 'p1',
        customerId: 'big',
        invoiceId: 'i1',
        amount: '0.0001',
        amountBase: '0.0001',
        paidAt: T0 - 5 * DAY,
      })
      expect(await summary(backend, 'customer', 'big')).toEqual({
        partyId: 'big',
        baseCurrency: 'IDR',
        outstandingBase: '12345678901234567.8910',
        overdueBase: '12345678901234567.8910',
        openDocumentCount: 1,
        lastActivityAt: T0 - 5 * DAY,
      })
    })
  })

  describe('supplier summary rules', () => {
    it('applies the bill AP value and every inclusion rule together', async () => {
      await insertSupplier(backend, { id: 'sx', code: 'SX', name: 'sx', at: T0 - 90 * DAY })
      await insertWarehouse(backend, 'w1')
      await insertItem(backend, { id: 'it1', sku: 'IT1', name: 'Item', at: T0 - 90 * DAY })
      await insertBill(backend, {
        id: 'b1',
        supplierId: 'sx',
        number: 'b1',
        rate: '2',
        total: '110',
        taxAmount: '10',
        status: 'posted',
        postedAt: T0 - 40 * DAY,
        dueAt: T0,
        createdAt: T0 - 40 * DAY,
      })
      const mv = async (id: string, qty: string, cost: string, refType: string, refId: string) =>
        insertStockMovementIn(backend, {
          id,
          itemId: 'it1',
          warehouseId: 'w1',
          qtyIn: qty,
          unitCost: cost,
          refType,
          refId,
          at: T0 - 40 * DAY,
        })
      await mv('m1', '1', '100', 'vendor_bill', 'b1')
      await mv('m2', '1', '0.00004', 'vendor_bill', 'b1')
      await mv('m3', '1', '0.00004', 'vendor_bill', 'b1')
      await mv('m4', '5', '1000', 'vendor_bill_void', 'b1')
      await insertBill(backend, {
        id: 'b2',
        supplierId: 'sx',
        number: 'b2',
        total: '300',
        status: 'paid',
        postedAt: T0 - 30 * DAY,
        dueAt: T0 - 20 * DAY,
        createdAt: T0 - 30 * DAY,
      })
      await insertPaymentMade(backend, {
        id: 'p2',
        supplierId: 'sx',
        billId: 'b2',
        amount: '300',
        paidAt: T0 - 25 * DAY,
      })
      await insertBill(backend, {
        id: 'b3',
        supplierId: 'sx',
        number: 'b3',
        total: '1000',
        status: 'void',
        postedAt: T0 - 35 * DAY,
        voidedAt: T0 - 34 * DAY,
        createdAt: T0 - 35 * DAY,
        updatedAt: T0 - 34 * DAY,
      })
      await mv('m5', '1', '999', 'vendor_bill', 'b3')
      await backend.exec(
        `INSERT INTO purchase_debit_notes (id, document_number, supplier_id, bill_id, currency_code, fx_rate_locked, subtotal, tax_amount, total, total_base, status, issued_at_utc, posted_at_utc, created_at, updated_at)
         VALUES ('d1', 'd1', 'sx', 'b1', 'IDR', '2', '5', '0', '5', NULL, 'posted', ?, ?, ?, ?)`,
        [T0 - 20 * DAY, T0 - 20 * DAY, T0 - 20 * DAY, T0 - 20 * DAY]
      )
      await backend.exec(
        `INSERT INTO purchase_debit_notes (id, document_number, supplier_id, bill_id, currency_code, fx_rate_locked, subtotal, tax_amount, total, total_base, status, issued_at_utc, posted_at_utc, voided_at_utc, created_at, updated_at)
         VALUES ('d2', 'd2', 'sx', 'b1', 'IDR', '1', '3', '0', '3', '3', 'void', ?, ?, ?, ?, ?)`,
        [T0 - 19 * DAY, T0 - 19 * DAY, T0 - 18 * DAY, T0 - 19 * DAY, T0 - 19 * DAY]
      )
      await insertBill(backend, {
        id: 'b4',
        supplierId: 'sx',
        number: 'b4',
        total: '50',
        status: 'posted',
        dueAt: T0 - 1,
        createdAt: T0 - 7 * DAY,
      })
      await insertBill(backend, {
        id: 'b5',
        supplierId: 'sx',
        number: 'b5',
        total: '80',
        status: 'draft',
        createdAt: T0 - 4 * DAY,
        updatedAt: T0 - 3 * DAY,
      })
      expect(await summary(backend, 'supplier', 'sx')).toEqual({
        partyId: 'sx',
        baseCurrency: 'IDR',
        outstandingBase: '110.0001',
        overdueBase: '50.0000',
        openDocumentCount: 2,
        lastActivityAt: T0 - 3 * DAY,
      })
    })

    it('summarises a deleted supplier and ignores deleted bills for activity', async () => {
      await insertSupplier(backend, { id: 'e', code: 'E', name: 'e', at: T0 })
      await backend.exec('UPDATE suppliers SET deleted_at = ? WHERE id = ?', [T0, 'e'])
      expect(await summary(backend, 'supplier', 'e')).toEqual({
        partyId: 'e',
        baseCurrency: 'IDR',
        outstandingBase: '0.0000',
        overdueBase: '0.0000',
        openDocumentCount: 0,
        lastActivityAt: null,
      })
      await insertPurchaseOrder(backend, {
        id: 'po',
        supplierId: 'e',
        number: 'PO',
        status: 'draft',
        createdAt: T0 - DAY,
      })
      await insertBill(backend, {
        id: 'bd',
        supplierId: 'e',
        number: 'BD',
        total: '1',
        status: 'draft',
        createdAt: T0 - 9 * DAY,
        updatedAt: T0 + 9,
      })
      await backend.exec('UPDATE vendor_bills SET deleted_at = 1 WHERE id = ?', ['bd'])
      expect(await summary(backend, 'supplier', 'e')).toMatchObject({ lastActivityAt: T0 - DAY })
      await insertDebitNote(backend, {
        id: 'dd',
        supplierId: 'e',
        billId: null,
        number: null,
        total: '2',
        status: 'draft',
        createdAt: T0 - 2 * DAY,
      })
      expect(await summary(backend, 'supplier', 'e')).toMatchObject({
        outstandingBase: '0.0000',
        lastActivityAt: T0 - DAY,
      })
    })
  })
})
